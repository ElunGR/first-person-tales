/** Frontend behavior: controller lifecycle, API errors, rendering, model notes. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GamePageController } from '../src/lib/frontend/gamePage.svelte';
import { api, ApiError } from '../src/lib/frontend/api';
import { escapeHtml, formatChatHtml } from '../src/lib/frontend/format';
import { mergeReused, sameMessage } from '../src/lib/frontend/state';
import { modelInfoFromRow, narratorModelNote } from '../src/lib/modelInfo';
import type { SettingsPayload, StatePayload } from '../src/lib/frontend/types';

const EMPTY_STATE: StatePayload = {
	messages: [],
	media: [],
	can_undo_summary: false,
	last_narrator_prompt_tokens: null,
	recovery_message: null
};

const SETTINGS: SettingsPayload = {
	narrator_parameters: { temperature: 0.75, max_completion_tokens: 8000, reasoning_effort: 'high' },
	translation_language: 'Russian',
	image_style: 'none',
	text_model: 'narrator',
	image_model: 'image',
	key_configured: true,
	key_source: 'keychain'
};

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('frontend formatting', () => {
	it('formats supported markup and escapes injected HTML', () => {
		expect(formatChatHtml('**bold** *italic* [note] <script>x</script>')).toBe(
			'<strong>bold</strong> <em>italic</em> <span class="msg-note">[note]</span> &lt;script&gt;x&lt;/script&gt;'
		);
		expect(escapeHtml(`"stop" & it's <br>`)).toBe('&quot;stop&quot; &amp; it&#39;s &lt;br&gt;');
	});

	it('reuses unchanged records during state merge', () => {
		const previous = [{ id: '1', role: 'user' as const, content: 'same' }];
		const incoming = [{ id: '1', role: 'user' as const, content: 'same' }];
		expect(mergeReused(previous, incoming, sameMessage)[0]).toBe(previous[0]);
	});
});

describe('frontend api', () => {
	it('reports status, detail and request id for a definite HTTP failure', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => new Response(
			JSON.stringify({ detail: 'import rolled back' }),
			{ status: 500, headers: { 'Content-Type': 'application/json', 'X-Request-ID': 'req-1' } }
		)));
		const error = await api('/import').catch((err: unknown) => err);
		expect(error).toBeInstanceOf(ApiError);
		expect((error as ApiError).status).toBe(500);
		expect((error as Error).message).toBe('import rolled back [ID: req-1]');
	});
});

describe('model catalog notes', () => {
	it('shows price, privacy and flags from the catalog row', () => {
		const info = modelInfoFromRow({
			id: 'm',
			name: 'Model M',
			price_input: 0.45,
			price_output: 3.2,
			privacy: 'private',
			uncensored: true,
			context_tokens: 262144
		});
		expect(narratorModelNote(info)).toBe(
			'in $0.45 / out $3.20 per 1M tokens · Private (private) · uncensored'
		);
	});
});

describe('game page controller', () => {
	it('loads state and settings together and releases busy', async () => {
		vi.stubGlobal('fetch', vi.fn(async (url: string) => {
			if (url === '/state') return json(EMPTY_STATE);
			if (url === '/settings') return json(SETTINGS);
			throw new Error(`unexpected ${url}`);
		}));
		const controller = new GamePageController();
		await controller.initialize();

		expect(controller.busy).toBe(false);
		expect(controller.settings).toEqual(SETTINGS);
		expect(controller.messages).toEqual([]);
	});

	it('exposes a compact last-request value and keeps the warning state for the status rail', () => {
		const controller = new GamePageController();
		expect(controller.contextLabel).toMatchObject({ value: '—', warning: false });

		controller.lastTokens = 12480;
		expect(controller.contextLabel).toMatchObject({ value: '12,480 tokens', warning: false });
		expect(controller.contextLabel.text).toBe('Last request context: 12,480 tokens');

		controller.lastTokens = 36520;
		expect(controller.contextLabel).toMatchObject({ value: '36,520 tokens', warning: true });
		expect(controller.contextLabel.text).toContain('summarization recommended');
		expect(controller.contextLabel.title).toContain('35,000-token threshold');

		controller.messages = [{ id: 'branch', role: 'user', kind: 'branch', content: 'digest' }];
		expect(controller.contextLabel.warning).toBe(false);
		controller.lastTokens = null;
		expect(controller.contextLabel.value).toBe('—');
	});

	it('keeps the composer draft when chat fails and reconciles state', async () => {
		const fetchMock = vi.fn(async (url: string) => {
			if (url === '/chat') return json({ detail: 'provider failed' }, 502);
			if (url === '/state') return json(EMPTY_STATE);
			throw new Error(`unexpected ${url}`);
		});
		vi.stubGlobal('fetch', fetchMock);
		const controller = new GamePageController();
		controller.inputDraft = 'I look around.';

		await controller.sendCurrent();

		expect(controller.inputDraft).toBe('I look around.');
		expect(controller.busy).toBe(false);
		expect(fetchMock.mock.calls.map(([url]) => url)).toContain('/state');
	});

	it('clears the draft and applies embedded state after a successful chat', async () => {
		const state = { ...EMPTY_STATE, messages: [{ id: 'a', role: 'user' as const, content: 'I look.' }] };
		vi.stubGlobal('fetch', vi.fn(async (url: string) => {
			if (url === '/chat') return json({ message: { id: 'b', role: 'assistant', content: 'Reply' }, state });
			throw new Error(`unexpected ${url}`);
		}));
		const controller = new GamePageController();
		controller.inputDraft = 'I look.';

		await controller.sendCurrent();

		expect(controller.inputDraft).toBe('');
		expect(controller.messages).toEqual(state.messages);
	});

	it('stop sends the cancellation request and aborts the active operation', async () => {
		const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
		vi.stubGlobal('fetch', fetchMock);
		const controller = new GamePageController();
		controller.inputDraft = 'I wait.';
		const pending = controller.sendCurrent();
		const id = controller.operationId;
		expect(controller.showStop).toBe(true);

		controller.stopGeneration();

		expect(fetchMock).toHaveBeenCalledWith(`/operations/${id}`, { method: 'DELETE' });
		expect(controller.abortController?.signal.aborted).toBe(true);
		void pending;
	});

	it('regenerates an attached image through the media route and applies the returned state', async () => {
		const before = {
			id: 'media-1',
			message_id: 'msg-1',
			kind: 'image' as const,
			file: 'old.png',
			source_text: 'A scene\n\nStyle: anime',
			prompt: 'A scene'
		};
		const after = {
			...before,
			file: 'new.png',
			source_text: 'A scene\n\nStyle: watercolor',
			created_at: '2026-12-18T00:00:00Z'
		};
		const state = { ...EMPTY_STATE, media: [after] };
		const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
			if (url === '/media/media-1/regenerate') return json(state);
			throw new Error(`unexpected ${url}`);
		});
		vi.stubGlobal('fetch', fetchMock);
		const controller = new GamePageController();
		controller.applyState({ ...EMPTY_STATE, media: [before] });

		await controller.regenerateMedia('media-1');

		expect(controller.media).toEqual([after]);
		expect(controller.busy).toBe(false);
		expect(controller.statusText).toBe('Ready');
		const [url, init] = fetchMock.mock.calls[0]!;
		expect(url).toBe('/media/media-1/regenerate');
		expect(init?.method).toBe('POST');
		expect(JSON.parse(String(init?.body))).toEqual({ message_id: 'msg-1' });
		expect((init?.headers as Record<string, string>)['X-Operation-ID']).toBeTruthy();
	});

	it('reconciles state and unlocks when image regeneration fails', async () => {
		const media = {
			id: 'media-1',
			message_id: 'msg-1',
			kind: 'image' as const,
			file: 'old.png',
			source_text: 'A scene'
		};
		const fetchMock = vi.fn(async (url: string) => {
			if (url === '/media/media-1/regenerate') return json({ detail: 'provider failed' }, 502);
			if (url === '/state') return json({ ...EMPTY_STATE, media: [media] });
			throw new Error(`unexpected ${url}`);
		});
		vi.stubGlobal('fetch', fetchMock);
		const controller = new GamePageController();
		controller.applyState({ ...EMPTY_STATE, media: [media] });

		await controller.regenerateMedia('media-1');

		expect(controller.busy).toBe(false);
		expect(controller.media).toEqual([media]);
		expect(fetchMock.mock.calls.map(([url]) => url)).toContain('/state');
	});

	it('shows the server explanation when an export fails', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => json(
			{ detail: 'Could not export the game. Check that the character and world descriptions are valid.' },
			500
		)));
		const controller = new GamePageController();

		await expect(controller.downloadHistory('json')).rejects.toThrow(
			'Check that the character and world descriptions are valid'
		);
		expect(controller.busy).toBe(false);
	});

	it('reconciles state after a failed summary undo so a dropped checkpoint disappears', async () => {
		const fetchMock = vi.fn(async (url: string) => {
			if (url === '/resummary/undo') return json({ detail: 'The summary checkpoint is stale' }, 400);
			if (url === '/state') return json({ ...EMPTY_STATE, can_undo_summary: false });
			throw new Error(`unexpected ${url}`);
		});
		vi.stubGlobal('fetch', fetchMock);
		const controller = new GamePageController();
		controller.applyState({ ...EMPTY_STATE, can_undo_summary: true });

		await controller.undoSummary();

		expect(controller.canUndoSummary).toBe(false);
		expect(controller.busy).toBe(false);
		expect(fetchMock.mock.calls.map(([url]) => url)).toContain('/state');
	});

	it('keeps reasoning_effort among the narrator parameter rows and sends the edited dictionary', async () => {
		const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
			if (url === '/settings' && init?.method !== 'PUT') return json(SETTINGS);
			if (url === '/settings' && init?.method === 'PUT') {
				const body = JSON.parse(String(init.body));
				return json({ ...SETTINGS, narrator_parameters: body.narrator_parameters });
			}
			throw new Error(`unexpected ${url}`);
		});
		vi.stubGlobal('fetch', fetchMock);
		const controller = new GamePageController();

		await controller.openSettings();
		expect(controller.settingsDraft?.narrator_parameters.reasoning_effort).toBe('high');
		expect(controller.settingsOpen).toBe(true);
		await controller.saveSettings({
			...controller.settingsDraft!,
			narrator_parameters: { temperature: 0.75, reasoning_effort: 'low' }
		});

		const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
		expect(JSON.parse(String(put?.[1]?.body)).narrator_parameters).toEqual({
			temperature: 0.75,
			reasoning_effort: 'low'
		});
		expect(controller.settings?.narrator_parameters.reasoning_effort).toBe('low');
		expect(controller.busy).toBe(false);
	});

	it('blocks actions after an import whose outcome is unknown and keeps drafts', async () => {
		const fetchMock = vi.fn(async (url: string) => {
			if (url === '/import') return json({ detail: 'commit unknown' }, 500);
			throw new Error(`unexpected ${url}`);
		});
		vi.stubGlobal('fetch', fetchMock);
		const controller = new GamePageController();
		controller.applyState({
			...EMPTY_STATE,
			messages: [{ id: 'old', role: 'user' as const, content: 'old' }]
		});
		controller.inputDraft = 'draft';
		const file = { text: async () => JSON.stringify({ version: 2 }) } as unknown as File;
		vi.stubGlobal('confirm', () => true);

		await expect(controller.importHistory(file)).rejects.toThrow('Reload the page');

		expect(controller.requiresReload).toBe(true);
		expect(controller.inputDraft).toBe('draft');
		expect(controller.messages).toHaveLength(1);
	});
});
