/** Settings persistence, recovery, keyring status, and route policy. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	deleteApiKey,
	getApiKey,
	getApiKeyStatus,
	setApiKey,
	setCredentialStoreForTests
} from '../src/lib/server/keyring';
import { dataDir } from '../src/lib/server/paths';
import {
	loadSettings,
	publicSettings,
	resetSettingsState,
	saveSettings,
	settingsPath
} from '../src/lib/server/settings';
import { MemoryCredentialStore, useTempDataDir } from './helpers';

useTempDataDir();

beforeEach(() => {
	vi.stubEnv('VENICE_API_KEY', '');
});

afterEach(() => {
	vi.restoreAllMocks();
	setCredentialStoreForTests(undefined);
	resetSettingsState();
	vi.unstubAllEnvs();
});

function settingsRequest(fields: Record<string, unknown>): Request {
	return new Request('http://localhost/settings', {
		method: 'PUT',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(fields)
	});
}

describe('settings recovery', () => {
	it('missing settings file returns defaults', () => {
		const settings = loadSettings();
		expect(settings.narrator_parameters).toEqual({
			temperature: 1,
			top_p: 0.95,
			max_completion_tokens: 8000,
			reasoning_effort: 'high'
		});
		expect(settings.translation_language).toBe('Russian');
		expect(settings.image_style).toBe('none');
		expect(settings.text_model).toBe('glm-5-3-flash-uncensored');
		expect(settings.image_model).toBe('krea-2-turbo');
	});

	it('invalid JSON settings are quarantined', () => {
		fs.mkdirSync(dataDir(), { recursive: true });
		fs.writeFileSync(settingsPath(), '{not json', 'utf-8');

		const settings = loadSettings();
		expect(settings.text_model).toBe('glm-5-3-flash-uncensored');
		const quarantined = fs
			.readdirSync(dataDir())
			.filter((name) => name.startsWith('settings.invalid-'));
		expect(quarantined.length).toBe(1);
		expect(fs.existsSync(settingsPath())).toBe(false);
	});

	it('does not quarantine settings when reading the file fails transiently', () => {
		fs.mkdirSync(dataDir(), { recursive: true });
		fs.writeFileSync(settingsPath(), JSON.stringify({
			image_style: 'anime',
			narrator_parameters: { reasoning_effort: 'low' },
			narrator_parameters_version: 2
		}));
		const original = fs.readFileSync;
		const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((
			target: Parameters<typeof fs.readFileSync>[0],
			options?: Parameters<typeof fs.readFileSync>[1]
		) => {
			if (String(target) === settingsPath()) {
				const error = new Error('resource busy') as NodeJS.ErrnoException;
				error.code = 'EBUSY';
				throw error;
			}
			return original.call(fs, target, options as never);
		}) as typeof fs.readFileSync);

		try {
			const loaded = loadSettings();
			expect(loaded.image_style).toBe('none');
			expect(loaded.narrator_parameters.reasoning_effort).toBe('high');
			expect(fs.existsSync(settingsPath())).toBe(true);
			expect(fs.readdirSync(dataDir()).filter((name) => name.startsWith('settings.invalid-'))).toEqual([]);
		} finally {
			spy.mockRestore();
		}
		expect(loadSettings()).toMatchObject({
			image_style: 'anime',
			narrator_parameters: { reasoning_effort: 'low' }
		});
	});

	it('still reports a configured environment key after settings recovery', async () => {
		fs.mkdirSync(dataDir(), { recursive: true });
		fs.writeFileSync(settingsPath(), '{not json', 'utf-8');
		vi.stubEnv('VENICE_API_KEY', 'environment-secret');
		loadSettings();

		const published = await publicSettings();
		expect(published['key_source']).toBe('environment');
		expect(published['key_configured']).toBe(true);
	});

	it('settings with wrong types fall back to defaults', () => {
		fs.mkdirSync(dataDir(), { recursive: true });
		fs.writeFileSync(
			settingsPath(),
			JSON.stringify({ narrator_parameters: 'nope', text_model: 42, image_model: [] }),
			'utf-8'
		);

		const settings = loadSettings();
		expect(settings.narrator_parameters['temperature']).toBeCloseTo(1);
		expect(settings.text_model).toBe('glm-5-3-flash-uncensored');
		expect(settings.image_model).toBe('krea-2-turbo');
	});

	it('reads the older providers.venice layout and writes the flat one', () => {
		fs.mkdirSync(dataDir(), { recursive: true });
		fs.writeFileSync(
			settingsPath(),
			JSON.stringify({
				active_provider: 'venice',
				providers: { venice: { text_model: 'legacy-model', image_model: 'legacy-image' } },
				image_style: 'anime'
			}),
			'utf-8'
		);

		const settings = loadSettings();
		expect(settings.text_model).toBe('legacy-model');
		expect(settings.image_model).toBe('legacy-image');
		expect(settings.image_style).toBe('anime');

		saveSettings(settings);
		const written = JSON.parse(fs.readFileSync(settingsPath(), 'utf-8')) as Record<string, unknown>;
		expect(written['text_model']).toBe('legacy-model');
		expect(written['image_model']).toBe('legacy-image');
		expect(written['providers']).toBeUndefined();
		expect(written['active_provider']).toBeUndefined();
	});

	it('save and load roundtrip persists model selection', () => {
		const settings = loadSettings();
		settings.text_model = 'llama';
		settings.image_model = 'flux';
		settings.narrator_parameters = {
			temperature: 1.1,
			max_completion_tokens: 8000,
			top_k: 40,
			reasoning_effort: 'low'
		};
		settings.translation_language = 'Korean';
		settings.image_style = 'anime';
		saveSettings(settings);
		resetSettingsState();

		const reloaded = loadSettings();
		expect(reloaded.text_model).toBe('llama');
		expect(reloaded.image_model).toBe('flux');
		expect(reloaded.narrator_parameters).toEqual({
			temperature: 1.1,
			max_completion_tokens: 8000,
			top_k: 40,
			reasoning_effort: 'low'
		});
		expect(reloaded.translation_language).toBe('Korean');
		expect(reloaded.image_style).toBe('anime');
	});

	it('removes the temporary settings file when atomic replace fails', () => {
		const settings = loadSettings();
		const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
			throw new Error('EPERM: rename failed');
		});

		expect(() => saveSettings(settings)).toThrow('rename failed');
		renameSpy.mockRestore();
		expect(fs.readdirSync(dataDir()).filter((name) => name.includes('.settings.json.') && name.endsWith('.tmp')))
			.toEqual([]);
	});
});

describe('image style settings', () => {
	it.each([{}, { image_style: 'unknown' }, { image_style: 42 }])(
		'loads old or unsupported style settings without losing model selection: %j', (fields) => {
			fs.mkdirSync(dataDir(), { recursive: true });
			fs.writeFileSync(settingsPath(), JSON.stringify({
				...fields,
				image_model: 'saved-image-model'
			}), 'utf-8');

			const settings = loadSettings();
			expect(settings.image_style).toBe('none');
			expect(settings.image_model).toBe('saved-image-model');
			expect(fs.existsSync(settingsPath())).toBe(true);
		}
	);

	it('saves and exposes the style through the settings API', async () => {
		const { PUT, GET } = await import('../src/routes/settings/+server');
		const result = await PUT({ request: settingsRequest({ image_style: 'watercolor' }) } as never);

		expect(result.status).toBe(200);
		expect((await result.json()).image_style).toBe('watercolor');
		resetSettingsState();
		expect(loadSettings().image_style).toBe('watercolor');
		const fetched = await GET({} as never);
		expect((await fetched.json()).image_style).toBe('watercolor');
	});

	it('keeps the saved style for an older client that omits it and can explicitly disable it', async () => {
		const settings = loadSettings();
		settings.image_style = 'anime';
		saveSettings(settings);
		const { PUT } = await import('../src/routes/settings/+server');
		for (const [fields, expected] of [[{}, 'anime'], [{ image_style: 'none' }, 'none']] as const) {
			const result = await PUT({ request: settingsRequest(fields) } as never);
			expect(result.status).toBe(200);
			expect((await result.json()).image_style).toBe(expected);
			expect(loadSettings().image_style).toBe(expected);
		}
	});

	it('rejects an unsupported API style without changing saved settings', async () => {
		const settings = loadSettings();
		settings.image_style = 'anime';
		saveSettings(settings);
		const { PUT } = await import('../src/routes/settings/+server');
		const result = await PUT({ request: settingsRequest({ image_style: 'unknown' }) } as never);

		expect(result.status).toBe(422);
		expect(loadSettings().image_style).toBe('anime');
	});

	it('keeps the saved translation language for an older client that omits it', async () => {
		const settings = loadSettings();
		settings.translation_language = 'Korean';
		saveSettings(settings);
		const { PUT } = await import('../src/routes/settings/+server');

		const result = await PUT({ request: settingsRequest({}) } as never);

		expect(result.status).toBe(200);
		expect((await result.json()).translation_language).toBe('Korean');
		expect(loadSettings().translation_language).toBe('Korean');
	});
});

describe('reasoning effort as a narrator parameter', () => {
	it('is a default editable row that can be changed and deleted like any other parameter', async () => {
		const { PUT, GET } = await import('../src/routes/settings/+server');
		expect(loadSettings().narrator_parameters.reasoning_effort).toBe('high');
		const changed = await PUT({
			request: settingsRequest({
				narrator_parameters: { ...loadSettings().narrator_parameters, reasoning_effort: 'low' }
			})
		} as never);
		expect(changed.status).toBe(200);
		expect((await changed.json()).narrator_parameters.reasoning_effort).toBe('low');
		expect((await (await GET({} as never)).json()).narrator_parameters.reasoning_effort).toBe('low');

		const without = { ...loadSettings().narrator_parameters } as Record<string, unknown>;
		delete without.reasoning_effort;
		const removed = await PUT({ request: settingsRequest({ narrator_parameters: without }) } as never);
		expect(removed.status).toBe(200);
		expect((await removed.json()).narrator_parameters).not.toHaveProperty('reasoning_effort');
		resetSettingsState();
		expect(loadSettings().narrator_parameters).not.toHaveProperty('reasoning_effort');
		expect(loadSettings().narrator_parameters.temperature).toBe(1);
	});

	it('seeds new defaults into an older settings file once and keeps a later deletion deleted', () => {
		fs.mkdirSync(dataDir(), { recursive: true });
		fs.writeFileSync(settingsPath(), JSON.stringify({
			text_model: 'kept-model',
			narrator_parameters: { temperature: 1, top_p: 0.95, max_completion_tokens: 8000 }
		}));

		const migrated = loadSettings();
		expect(migrated.text_model).toBe('kept-model');
		expect(migrated.narrator_parameters.reasoning_effort).toBe('high');
		migrated.narrator_parameters = { temperature: 1, top_p: 0.95, max_completion_tokens: 8000 };
		saveSettings(migrated);
		resetSettingsState();
		expect(loadSettings().narrator_parameters).not.toHaveProperty('reasoning_effort');
	});
});

describe('keyring status handling', () => {
	it('reports keychain when a key is stored', async () => {
		setCredentialStoreForTests(new MemoryCredentialStore());
		await setApiKey('secret-key');

		expect(await getApiKeyStatus()).toBe('keychain');
		const published = await publicSettings();
		expect(published['key_configured']).toBe(true);
		expect(published['key_source']).toBe('keychain');
		expect(JSON.stringify(published)).not.toContain('secret-key');
	});

	it('reports absent when no key is stored', async () => {
		setCredentialStoreForTests(new MemoryCredentialStore());
		expect(await getApiKeyStatus()).toBe('absent');
		const published = await publicSettings();
		expect(published['key_configured']).toBe(false);
	});

	it('reports storage_unavailable when the store cannot be reached', async () => {
		setCredentialStoreForTests({
			getPassword: () => Promise.reject(new Error('credential store unavailable')),
			setPassword: () => Promise.reject(new Error('credential store unavailable')),
			deletePassword: () => Promise.reject(new Error('credential store unavailable'))
		});

		expect(await getApiKeyStatus()).toBe('storage_unavailable');
		const published = await publicSettings();
		expect(published['key_source']).toBe('storage_unavailable');
		await expect(setApiKey('k')).rejects.toThrow('Could not store the API key');
		await expect(deleteApiKey()).rejects.toThrow('Could not delete the API key');
	});

	it('delete removes a stored key', async () => {
		setCredentialStoreForTests(new MemoryCredentialStore());
		await setApiKey('secret-key');
		expect(await deleteApiKey()).toBe(true);
		expect(await getApiKeyStatus()).toBe('absent');
		expect(await deleteApiKey()).toBe(false);
	});

	it('blank key is not stored', async () => {
		setCredentialStoreForTests(new MemoryCredentialStore());
		expect(await setApiKey('   ')).toBe(false);
		expect(await getApiKeyStatus()).toBe('absent');
	});

	it('gives the read-only environment key highest priority', async () => {
		setCredentialStoreForTests(new MemoryCredentialStore());
		await setApiKey('stored-secret');
		vi.stubEnv('VENICE_API_KEY', ' environment-secret ');

		expect(await getApiKey()).toBe('environment-secret');
		expect(await getApiKeyStatus()).toBe('environment');
		await expect(setApiKey('replacement')).rejects.toThrow('cannot be changed in Settings');
		await expect(deleteApiKey()).rejects.toThrow('cannot be changed in Settings');
	});
});

describe('settings route concurrency', () => {
	it('serializes a delayed credential save with later style updates and reads', async () => {
		const credentials = new MemoryCredentialStore();
		let releaseKey!: () => void;
		let keyStarted!: () => void;
		const started = new Promise<void>((resolve) => { keyStarted = resolve; });
		const gate = new Promise<void>((resolve) => { releaseKey = resolve; });
		setCredentialStoreForTests({
			getPassword: (account) => credentials.getPassword(account),
			deletePassword: (account) => credentials.deletePassword(account),
			setPassword: async (account, password) => {
				keyStarted();
				await gate;
				await credentials.setPassword(account, password);
			}
		});
		const { PUT, GET } = await import('../src/routes/settings/+server');
		const first = PUT({ request: settingsRequest({
			text_model: 'first-narrator', image_style: 'anime', api_key: 'fixture-key'
		}) } as never);
		await started;
		let laterCompleted = false;
		const secondRequest = settingsRequest({ image_model: 'later-image', image_style: 'watercolor' });
		const parsed = vi.spyOn(secondRequest, 'text');
		const second = Promise.resolve(PUT({ request: secondRequest } as never))
			.then((result) => { laterCompleted = true; return result; });
		try {
			await vi.waitFor(() => expect(parsed).toHaveBeenCalled());
			expect(laterCompleted).toBe(false);
			expect(loadSettings().image_style).toBe('none');
		} finally {
			releaseKey();
		}
		const [firstResponse, secondResponse] = await Promise.all([first, second]);
		const readResponse = await GET({} as never);
		expect(firstResponse.status).toBe(200);
		expect(secondResponse.status).toBe(200);
		expect((await firstResponse.json()).image_style).toBe('anime');
		expect((await secondResponse.json()).image_style).toBe('watercolor');
		expect((await readResponse.json()).image_style).toBe('watercolor');
		const settings = loadSettings();
		expect(settings.image_style).toBe('watercolor');
		expect(settings.text_model).toBe('first-narrator');
		expect(settings.image_model).toBe('later-image');
	});

	it('releases the settings lock after a credential write failure', async () => {
		setCredentialStoreForTests({
			getPassword: async () => null,
			deletePassword: async () => false,
			setPassword: async () => { throw new Error('fixture credential storage unavailable'); }
		});
		const { PUT } = await import('../src/routes/settings/+server');
		expect((await PUT({ request: settingsRequest({ api_key: 'fixture-key', image_style: 'anime' }) } as never)).status).toBe(503);
		const retry = await PUT({ request: settingsRequest({ image_style: 'watercolor' }) } as never);
		expect(retry.status).toBe(200);
		expect(loadSettings().image_style).toBe('watercolor');
	});
});

describe('settings route credential policy', () => {
	it('returns 409 when a request tries to replace an environment key', async () => {
		vi.stubEnv('VENICE_API_KEY', 'environment-secret');
		const { PUT } = await import('../src/routes/settings/+server');
		const response = await PUT({ request: settingsRequest({ api_key: 'replacement' }) } as never);

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({
			detail: 'The API key is provided by VENICE_API_KEY and cannot be changed in Settings'
		});
	});

	it('still saves non-secret settings while an environment key is active', async () => {
		vi.stubEnv('VENICE_API_KEY', 'environment-secret');
		const { PUT } = await import('../src/routes/settings/+server');
		const response = await PUT({ request: settingsRequest({
			text_model: 'new-model',
			narrator_parameters: { temperature: 1.2, top_k: 40 }
		}) } as never);

		expect(response.status).toBe(200);
		const published = (await response.json()) as Record<string, unknown>;
		expect(published['narrator_parameters']).toMatchObject({ temperature: 1.2, top_k: 40 });
		resetSettingsState();
		expect(loadSettings().narrator_parameters).toEqual({
			temperature: 1.2,
			top_k: 40
		});
		expect(published['key_source']).toBe('environment');
		expect(published['key_configured']).toBe(true);
	});
});

describe('narrator parameter route policy', () => {
	async function putNarratorParameters(fields: Record<string, unknown>) {
		const { PUT } = await import('../src/routes/settings/+server');
		return PUT({ request: settingsRequest(fields) } as never);
	}

	it('normalizes names and keeps the saved dictionary for an older client', async () => {
		const saved = await putNarratorParameters({
			narrator_parameters: { Temperature: 0.9, top_k: 40, Stop: ['###'] }
		});
		expect(saved.status).toBe(200);
		expect((await saved.json()).narrator_parameters).toMatchObject({
			temperature: 0.9,
			top_k: 40,
			stop: ['###']
		});
		resetSettingsState();
		expect(loadSettings().narrator_parameters).toEqual({
			temperature: 0.9,
			top_k: 40,
			stop: ['###']
		});

		const older = await putNarratorParameters({ image_style: 'anime' });
		expect(older.status).toBe(200);
		expect((await older.json()).narrator_parameters).toMatchObject({
			temperature: 0.9,
			top_k: 40,
			stop: ['###']
		});
	});

	it('keeps an explicitly cleared dictionary empty, so deleted defaults stay deleted', async () => {
		await putNarratorParameters({ narrator_parameters: { temperature: 1.4 } });
		const cleared = await putNarratorParameters({ narrator_parameters: {} });
		expect(cleared.status).toBe(200);
		expect((await cleared.json()).narrator_parameters).toEqual({});
		resetSettingsState();
		expect(loadSettings().narrator_parameters).toEqual({});
	});

	it.each([
		['a reserved name', { model: 'someone-else' }],
		['an invalid name', { 'bad name': 1 }],
		['an unsupported value', { top_k: { nested: 1 } }],
		['a null value', { top_k: null }]
	])('rejects %s before anything is saved', async (_label, parameters) => {
		const response = await putNarratorParameters({ narrator_parameters: parameters });
		expect(response.status).toBe(422);
		resetSettingsState();
		expect(loadSettings().narrator_parameters).toEqual({
			temperature: 1,
			top_p: 0.95,
			max_completion_tokens: 8000,
			reasoning_effort: 'high'
		});
	});

	it('rejects more parameters than the supported maximum', async () => {
		const tooMany: Record<string, number> = {};
		for (let index = 0; index <= 32; index += 1) tooMany[`param_${index}`] = index;
		const response = await putNarratorParameters({ narrator_parameters: tooMany });
		expect(response.status).toBe(422);
	});
});
