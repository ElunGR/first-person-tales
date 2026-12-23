/** Provider boundary: LLM client, catalog, retries, image generation. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateToFile, ImageGenError } from '../src/lib/server/imageGen';
import { imagePromptWithStyle, imagePromptWithoutStyle } from '../src/lib/imageStyles';
import { LLMClient, LLMError, parseUsage } from '../src/lib/server/llm';
import { imagesDir } from '../src/lib/server/paths';
import {
	cachedModelCapabilities,
	clearModelCapabilitiesForTests,
	modelRows,
	refreshModels,
	veniceRequest
} from '../src/lib/server/providerApi';
import { defaultSettings, resetSettingsState, saveSettings } from '../src/lib/server/settings';
import { deleteApiKey, setApiKey } from '../src/lib/server/keyring';
import { useTempDataDir } from './helpers';

const PNG_BYTES = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	Buffer.from('fake-png-body')
]);
const PNG_B64 = PNG_BYTES.toString('base64');

useTempDataDir();

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function completion(content: string): unknown {
	return {
		choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
		usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
	};
}

function configureImageModel(model = 'flux-dev'): void {
	const settings = defaultSettings();
	settings.image_model = model;
	saveSettings(settings);
}

function catalogResponse(id: string): unknown {
	return {
		data: [{
			id,
			model_spec: {
				constraints: {
					resolutions: ['720x1280'],
					aspectRatios: ['16:9'],
					defaultResolution: '720x1280',
					defaultAspectRatio: '16:9'
				}
			}
		}]
	};
}

beforeEach(async () => {
	await setApiKey('test-key');
	clearModelCapabilitiesForTests();
	resetSettingsState();
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('LLM client', () => {
	it('requires a model and an API key', async () => {
		await expect(new LLMClient({ model: '' }).complete([])).rejects.toThrow('text model is not configured');
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		await expect(new LLMClient({ model: 'm', apiKey: ' ' }).complete([])).rejects.toThrow(
			'Text API key is not configured'
		);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('returns content, records usage and sends the request payload', async () => {
		const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(completion('Привет')));
		vi.stubGlobal('fetch', fetchMock);
		const client = new LLMClient({ apiKey: 'k', model: 'm' });
		await expect(client.complete([{ role: 'user', content: 'hi' }])).resolves.toBe('Привет');
		expect(client.lastUsage?.prompt_tokens).toBe(10);

		const init = fetchMock.mock.calls[0]![1] as RequestInit;
		const payload = JSON.parse(init.body as string);
		expect(payload).toMatchObject({ model: 'm', stream: false });
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer k');
	});

	it('sends sampling fields as written but never lets them replace the request', async () => {
		const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(completion('ok')));
		vi.stubGlobal('fetch', fetchMock);
		const client = new LLMClient({ apiKey: 'k', model: 'm' });
		await client.complete([], {
			parameters: { temperature: 0.75, top_k: 40, model: 'hijack', messages: 'x', stream: true }
		});
		const payload = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string);
		expect(payload.temperature).toBe(0.75);
		expect(payload.top_k).toBe(40);
		expect(payload.model).toBe('m');
		expect(payload.stream).toBe(false);
	});

	it('maps provider HTTP errors, connection failures and timeouts without retry', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 401 })));
		await expect(new LLMClient({ apiKey: 'k', model: 'm' }).complete([])).rejects.toThrow(
			'text provider rejected the request (HTTP 401)'
		);

		const offline = vi.fn(async () => { throw new Error('ECONNRESET'); });
		vi.stubGlobal('fetch', offline);
		await expect(new LLMClient({ apiKey: 'k', model: 'm' }).complete([])).rejects.toThrow(
			'LLM connection failed; status is unknown and was not retried'
		);
		expect(offline).toHaveBeenCalledTimes(1);
	});

	it('rejects a reply stopped at the completion budget and names the limit', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
			choices: [{ finish_reason: 'length', message: { content: 'cut' } }]
		})));
		await expect(
			new LLMClient({ apiKey: 'k', model: 'm' }).complete([], { parameters: { max_completion_tokens: 10 } })
		).rejects.toThrow('max_completion_tokens');
	});

	it('falls back to reasoning content from the provider message', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
			choices: [{ finish_reason: 'stop', message: { reasoning_content: 'thought' } }]
		})));
		const client = new LLMClient({ apiKey: 'k', model: 'm' });
		await expect(client.complete([])).resolves.toBe('thought');
	});

	it('sends reasoning_effort as written and adds no hidden reasoning object', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(completion('ok'))));
		await new LLMClient({ apiKey: 'k', model: 'm' }).complete([], {
			parameters: { reasoning_effort: 'low' }
		});
		const payload = JSON.parse((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body as string);
		expect(payload.reasoning_effort).toBe('low');
		expect('reasoning' in payload).toBe(false);
	});

	it('propagates a caller abort as AbortError', async () => {
		const controller = new AbortController();
		controller.abort();
		vi.stubGlobal('fetch', vi.fn(async () => {
			throw new DOMException('stopped', 'AbortError');
		}));
		await expect(
			new LLMClient({ apiKey: 'k', model: 'm' }).complete([], { signal: controller.signal })
		).rejects.toMatchObject({ name: 'AbortError' });
	});

	it('parses usage defensively', () => {
		expect(parseUsage({ prompt_tokens: '10', completion_tokens: true, total_tokens: -1 })).toEqual({
			prompt_tokens: 10,
			completion_tokens: null,
			total_tokens: null
		});
		expect(parseUsage({})).toBeNull();
	});
});

describe('Venice requests and catalog', () => {
	it('retries 429 up to three attempts but never retries a paid POST 500', async () => {
		const rateLimited = vi.fn(async () => new Response('', { status: 429, headers: { 'Retry-After': '0' } }));
		vi.stubGlobal('fetch', rateLimited);
		const response = await veniceRequest('POST', 'https://example.invalid', { json: {} });
		expect(response.status).toBe(429);
		expect(rateLimited).toHaveBeenCalledTimes(3);

		const failed = vi.fn(async () => new Response('', { status: 500 }));
		vi.stubGlobal('fetch', failed);
		await veniceRequest('POST', 'https://example.invalid', { json: {} });
		expect(failed).toHaveBeenCalledTimes(1);
	});

	it('retries 503 for a safe GET read', async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(new Response('', { status: 503 }))
			.mockResolvedValueOnce(jsonResponse({ data: [] }));
		vi.stubGlobal('fetch', fetchMock);
		const response = await veniceRequest('GET', 'https://example.invalid', {});
		expect(response.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('cancels a retry backoff immediately when the operation is stopped', async () => {
		const controller = new AbortController();
		const fetchMock = vi.fn(async () => {
			controller.abort();
			return new Response('', { status: 429, headers: { 'Retry-After': '30' } });
		});
		vi.stubGlobal('fetch', fetchMock);

		await expect(
			veniceRequest('POST', 'https://example.invalid', { json: {}, signal: controller.signal })
		).rejects.toMatchObject({ name: 'AbortError' });
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('reads x-ratelimit-reset-requests as a millisecond timestamp, not seconds', async () => {
		vi.useFakeTimers();
		const now = 1_800_000_000_000;
		vi.setSystemTime(now);
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response('', {
				status: 429,
				headers: { 'x-ratelimit-reset-requests': String(now + 2500) }
			}))
			.mockResolvedValueOnce(new Response('', { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);

		const pending = veniceRequest('POST', 'https://example.invalid', { json: {} });
		await vi.advanceTimersByTimeAsync(2499);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(2);
		const response = await pending;

		expect(response.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('normalizes catalog metadata and caches it for the narrator client', async () => {
		const payload = {
			data: [{
				id: 'qwen-3-8-27b',
				name: 'Qwen 3.8 27B',
				model_spec: {
					pricing: { input: { usd: 0.45 }, output: { usd: 3.2 } },
					privacy: 'private',
					uncensored: true,
					availableContextTokens: 262144,
					maxCompletionTokens: 65536,
					capabilities: { supportsReasoningEffort: true, reasoningEffortOptions: ['low', 'high'] }
				}
			}]
		};
		const rows = modelRows(payload, 'text');
		expect(rows[0]).toMatchObject({
			id: 'qwen-3-8-27b',
			price_input: 0.45,
			privacy: 'private',
			uncensored: true,
			supports_reasoning_effort: true
		});

		vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(payload)));
		const refreshed = await refreshModels();
		expect(refreshed.errors).toEqual({});
		const settings = defaultSettings();
		settings.text_model = 'qwen-3-8-27b';
		expect(cachedModelCapabilities(settings, 'text')['privacy']).toBe('private');
	});
});

describe('image generation', () => {
	it('generates and saves a PNG using catalog geometry', async () => {
		configureImageModel();
		const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
			if (String(url).includes('/models')) return new Response(JSON.stringify(catalogResponse('flux-dev')));
			return new Response(JSON.stringify({ images: [PNG_B64] }));
		});
		vi.stubGlobal('fetch', fetchMock);

		const name = await generateToFile('a cat');

		expect(fs.readFileSync(path.join(imagesDir(), name)).equals(PNG_BYTES)).toBe(true);
		const generateCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/image/generate'));
		const body = JSON.parse(generateCall![1]!.body as string);
		expect(body).toMatchObject({ model: 'flux-dev', format: 'png', resolution: '720x1280', aspect_ratio: '16:9' });
	});

	it('reuses catalog capabilities after the first lookup', async () => {
		configureImageModel();
		const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
			if (String(url).includes('/models')) return new Response(JSON.stringify(catalogResponse('flux-dev')));
			return new Response(JSON.stringify({ images: [PNG_B64] }));
		});
		vi.stubGlobal('fetch', fetchMock);

		await generateToFile('a cat');
		await generateToFile('a cat');

		expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/models'))).toHaveLength(1);
	});

	it('checks the prompt limit before the paid request', async () => {
		configureImageModel();
		vi.stubGlobal('fetch', vi.fn(async (url: string) => {
			if (String(url).includes('/models')) {
				return new Response(JSON.stringify({ data: [{ id: 'flux-dev', model_spec: { constraints: { promptCharacterLimit: 5 } } }] }));
			}
			return new Response(JSON.stringify({ images: [PNG_B64] }));
		}));

		await expect(generateToFile('six!!!')).rejects.toThrow('exceeds the selected model limit');
		expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/image/generate'))).toBe(false);
	});

	it('rejects invalid base64 and requires a configured key', async () => {
		configureImageModel();
		vi.stubGlobal('fetch', vi.fn(async (url: string) => {
			if (String(url).includes('/models')) return new Response(JSON.stringify(catalogResponse('flux-dev')));
			return new Response(JSON.stringify({ images: ['not-base64!!!'] }));
		}));
		await expect(generateToFile('a cat')).rejects.toThrow(ImageGenError);

		vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
		await deleteApiKey();
		await expect(generateToFile('a cat')).rejects.toThrow(/API key|not configured/i);
	});

	it('appends the selected style once and leaves none unchanged', () => {
		expect(imagePromptWithStyle('A bridge.', 'none')).toBe('A bridge.');
		expect(imagePromptWithStyle('A bridge.', 'anime')).toBe('A bridge.\n\nStyle: anime');
	});

	it('recovers only the style suffix the generator appended', () => {
		expect(imagePromptWithoutStyle(imagePromptWithStyle('A bridge.', 'cinematic'))).toBe('A bridge.');
		expect(imagePromptWithoutStyle('A bridge.\n\nStyle: none')).toBe('A bridge.\n\nStyle: none');
		expect(imagePromptWithoutStyle('A bridge.\n\nStyle: unknown')).toBe('A bridge.\n\nStyle: unknown');
		expect(imagePromptWithoutStyle('A bridge.\n\nStyle: anime\n\nStyle: manga')).toBe('A bridge.\n\nStyle: anime');
		expect(imagePromptWithoutStyle('Use a Style: anime look')).toBe('Use a Style: anime look');
		expect(imagePromptWithoutStyle('')).toBe('');
	});
});
