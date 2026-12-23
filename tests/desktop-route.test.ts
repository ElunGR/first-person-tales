/** Desktop-only data actions; the bridge is absent in a browser build. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getSession, setSession, Session } from '../src/lib/server/session';
import { newMessage } from '../src/lib/server/models';
import { backupsDir, dataDir, imagesDir, localPromptsPath, sessionPath } from '../src/lib/server/paths';
import { loadSettings, saveSettings, defaultSettings, settingsPath } from '../src/lib/server/settings';
import { useTempDataDir, useTempPromptRoot } from './helpers';

useTempDataDir();
useTempPromptRoot();

afterEach(() => {
	delete (globalThis as { __RPG_DESKTOP__?: unknown }).__RPG_DESKTOP__;
});

function desktopEvent(body?: unknown) {
	return {
		request: new Request('http://localhost/desktop', {
			method: body === undefined ? 'GET' : 'POST',
			headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body)
		})
	} as never;
}

describe('desktop route', () => {
	it('reports the browser build without the desktop bridge', async () => {
		const { GET } = await import('../src/routes/desktop/+server');
		const response = await GET(desktopEvent());
		const payload = await response.json();
		expect(response.status).toBe(200);
		expect(payload.desktop).toBe(false);
		expect(payload.version).toMatch(/^\d+\.\d+\.\d+/);
		expect(payload.data_dir).toBe(dataDir());
	});

	it('reports the desktop build and opens the game folder through the bridge', async () => {
		let opened = 0;
		(globalThis as { __RPG_DESKTOP__?: unknown }).__RPG_DESKTOP__ = {
			isDesktop: true,
			version: '2.0.0',
			openDataFolder: async () => {
				opened += 1;
			}
		};
		const { GET, POST } = await import('../src/routes/desktop/+server');
		const status = await (await GET(desktopEvent())).json();
		expect(status.desktop).toBe(true);
		const response = await POST(desktopEvent({ action: 'open-data-folder' }));
		expect(response.status).toBe(200);
		expect(opened).toBe(1);
	});

	it('refuses to open the folder in a browser build', async () => {
		const { POST } = await import('../src/routes/desktop/+server');
		const response = await POST(desktopEvent({ action: 'open-data-folder' }));
		expect(response.status).toBe(501);
	});

	it('clears service files and leaves the game alone', async () => {
		const session = new Session({ messages: [newMessage({ role: 'user', content: 'kept' })] });
		setSession(session);
		session.save();
		fs.mkdirSync(backupsDir(), { recursive: true });
		fs.writeFileSync(path.join(backupsDir(), 'old.json'), '{}');
		fs.mkdirSync(path.join(dataDir(), 'logs'), { recursive: true });
		fs.writeFileSync(path.join(dataDir(), 'logs', 'app.log'), 'log');
		fs.writeFileSync(path.join(dataDir(), 'diagnostics.log'), 'diag');
		fs.writeFileSync(path.join(dataDir(), 'session.json.bak'), 'not service');
		fs.mkdirSync(path.join(dataDir(), '.p', 'Cache'), { recursive: true });
		fs.writeFileSync(path.join(dataDir(), '.p', 'Cache', 'data_0'), 'cache');
		fs.writeFileSync(path.join(dataDir(), '.hidden.tmp'), 'temp');
		fs.writeFileSync(path.join(dataDir(), 'session.deadbeef.tmp'), 'temp');
		fs.writeFileSync(path.join(dataDir(), 'key.bin.deadbeefcafe.tmp'), 'temp');
		fs.writeFileSync(path.join(dataDir(), 'key.bin'), 'encrypted-key');
		fs.writeFileSync(path.join(dataDir(), 'window.json.4242.tmp'), 'temp');
		fs.writeFileSync(path.join(dataDir(), 'window.json'), '{"width":1000,"height":700}');

		const { POST } = await import('../src/routes/desktop/+server');
		const response = await POST(desktopEvent({ action: 'clear-data', mode: 'service' }));
		const payload = await response.json();
		expect(response.status).toBe(200);
		expect(payload.mode).toBe('service');
		expect(payload.removed.length).toBeGreaterThan(0);
		expect(fs.existsSync(backupsDir())).toBe(false);
		expect(fs.existsSync(path.join(dataDir(), 'logs'))).toBe(false);
		expect(fs.existsSync(path.join(dataDir(), 'diagnostics.log'))).toBe(false);
		expect(fs.existsSync(path.join(dataDir(), '.p', 'Cache'))).toBe(false);
		expect(fs.existsSync(path.join(dataDir(), '.hidden.tmp'))).toBe(false);
		expect(fs.existsSync(path.join(dataDir(), 'session.deadbeef.tmp'))).toBe(false);
		expect(fs.existsSync(path.join(dataDir(), 'key.bin.deadbeefcafe.tmp'))).toBe(false);
		expect(fs.existsSync(path.join(dataDir(), 'window.json.4242.tmp'))).toBe(false);
		expect(fs.existsSync(path.join(dataDir(), 'key.bin'))).toBe(true);
		expect(fs.existsSync(path.join(dataDir(), 'window.json'))).toBe(true);
		expect(fs.existsSync(sessionPath())).toBe(true);
		expect(getSession().messages).toHaveLength(1);
	});

	it('waits for an active session mutation before clearing data', async () => {
		const { sessionLock } = await import('../src/lib/server/mutex');
		let release!: () => void;
		const hold = sessionLock.runExclusive(
			() => new Promise<void>((resolve) => { release = resolve; })
		);
		await Promise.resolve();
		const { POST } = await import('../src/routes/desktop/+server');
		let finished = false;
		const clearing = Promise.resolve(POST(desktopEvent({ action: 'clear-data', mode: 'service' })))
			.then((response) => { finished = true; return response; });

		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(finished).toBe(false);

		release();
		await hold;
		expect((await clearing).status).toBe(200);
	});

	it('clears the game, settings and images but keeps the key and player prompts', async () => {
		const message = newMessage({ role: 'assistant', content: 'gone' });
		const session = new Session({ messages: [message] });
		setSession(session);
		session.save();
		fs.writeFileSync(path.join(imagesDir(), 'gone.png'), 'image');
		fs.writeFileSync(settingsPath(), JSON.stringify(defaultSettings()));
		fs.writeFileSync(path.join(dataDir(), 'window.json'), '{"width":1000,"height":700}');
		fs.writeFileSync(path.join(dataDir(), 'key.bin'), Buffer.from('encrypted-key'));
		fs.writeFileSync(localPromptsPath(), 'player_character: kept');

		const { POST } = await import('../src/routes/desktop/+server');
		const response = await POST(desktopEvent({ action: 'clear-data', mode: 'game' }));
		const payload = await response.json();
		expect(response.status).toBe(200);
		expect(payload.mode).toBe('game');
		expect(payload.failed).toEqual([]);
		expect(fs.existsSync(sessionPath())).toBe(true);
		expect(fs.readdirSync(imagesDir())).toEqual([]);
		expect(fs.existsSync(settingsPath())).toBe(false);
		expect(loadSettings()).toEqual(defaultSettings());
		expect(fs.existsSync(path.join(dataDir(), 'window.json'))).toBe(false);
		expect(fs.existsSync(path.join(dataDir(), 'key.bin'))).toBe(true);
		expect(fs.readFileSync(localPromptsPath(), 'utf-8')).toBe('player_character: kept');
		expect(getSession().messages).toEqual([]);
	});
});
