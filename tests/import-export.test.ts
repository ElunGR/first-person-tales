/** Portable game save: JSON v2, Markdown, backup and import validation. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGameExport, gameExportMarkdown } from '../src/lib/server/gameArchive';
import { newMessage } from '../src/lib/server/models';
import { backupsDir, imagesDir } from '../src/lib/server/paths';
import { getPlayerCharacterDescription, getWorldDescription } from '../src/lib/server/prompts';
import { Session, setSession } from '../src/lib/server/session';
import { useTempDataDir, useTempPromptRoot } from './helpers';

useTempDataDir();
useTempPromptRoot();

beforeEach(() => {
	setSession(new Session());
});

afterEach(() => {
	vi.restoreAllMocks();
});

function sampleSession(): Session {
	return new Session({
		messages: [
			newMessage({ role: 'user', content: 'I wake.' }),
			newMessage({ role: 'assistant', content: 'You see a fire.' })
		]
	});
}

describe('game export', () => {
	it('contains history, descriptions and no media or settings', () => {
		const session = sampleSession();
		const payload = createGameExport(session);

		expect(payload.version).toBe(2);
		expect(payload.messages).toHaveLength(2);
		expect(payload.player_character_description).toBe('CHARACTER_SENTINEL');
		expect(payload.world_description).toBe('WORLD_SENTINEL');
		expect(JSON.stringify(payload)).not.toContain('api_key');
		expect(JSON.stringify(payload)).not.toContain('image_model');
		expect('media' in payload).toBe(false);
	});

	it('renders a readable Markdown transcript with descriptions', () => {
		const payload = createGameExport(sampleSession());
		const markdown = gameExportMarkdown(payload);

		expect(markdown).toContain('# First Person Tales game');
		expect(markdown).toContain('## Player character');
		expect(markdown).toContain('CHARACTER_SENTINEL');
		expect(markdown).toContain('### You');
		expect(markdown).toContain('### Narrator');
		expect(markdown).toContain('I wake.');
	});
});

describe('game import', () => {
	async function postImport(payload: unknown, confirm = true) {
		const { POST } = await import('../src/routes/import/+server');
		return POST({
			request: new Request('http://localhost/import', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ confirm, data: payload })
			})
		} as never);
	}

	function exported(): Record<string, unknown> {
		const session = sampleSession();
		setSession(session);
		return createGameExport(session) as unknown as Record<string, unknown>;
	}

	it('restores history and descriptions in one step', async () => {
		const payload = exported();
		payload.player_character_description = 'Imported explorer';
		payload.world_description = 'Imported world';
		const old = new Session({ messages: [newMessage({ role: 'user', content: 'old' })] });
		setSession(old);

		const response = await postImport(payload);

		expect(response.status).toBe(200);
		expect((await response.json()).messages).toHaveLength(2);
		expect(getPlayerCharacterDescription()).toBe('Imported explorer');
		expect(getWorldDescription()).toBe('Imported world');
	});

	it('keeps an explicit empty world', async () => {
		const payload = exported();
		payload.world_description = '';
		await postImport(payload);
		expect(getWorldDescription()).toBe('');
	});

	it('writes an importable pre-import backup and deletes old images only after the text commit', async () => {
		const old = sampleSession();
		const oldMessage = old.messages[0];
		old.addMedia({ messageId: oldMessage.id, kind: 'image', file: 'old.png' });
		fs.writeFileSync(path.join(imagesDir(), 'old.png'), Buffer.from('x'));
		setSession(old);
		const payload = exported();

		const response = await postImport(payload);

		expect(response.status).toBe(200);
		const backups = fs.readdirSync(backupsDir()).filter((name) => name.startsWith('game.pre-import-'));
		expect(backups).toHaveLength(1);
		const backup = JSON.parse(fs.readFileSync(path.join(backupsDir(), backups[0]), 'utf-8'));
		expect(backup.version).toBe(2);
		expect(fs.existsSync(path.join(imagesDir(), 'old.png'))).toBe(false);
	});

	it('rejects a wrong version or missing confirmation before changing anything', async () => {
		const old = new Session({ messages: [newMessage({ role: 'user', content: 'old' })] });
		setSession(old);
		const before = old.toDict();

		expect((await postImport({ ...(exported() as object), version: 1 })).status).toBe(400);
		expect((await postImport(exported() as object, false)).status).toBe(400);
		expect(old.toDict()).toEqual(before);
	});

	it('backs up a current game larger than the import limit and keeps five pre-import backups', async () => {
		const payload = createGameExport(sampleSession()) as unknown as Record<string, unknown>;
		const large = new Session({
			messages: Array.from({ length: 90 }, () => newMessage({ role: 'user', content: 'x'.repeat(50_000) }))
		});
		setSession(large);
		fs.mkdirSync(backupsDir(), { recursive: true });
		for (let index = 0; index < 6; index += 1) {
			fs.writeFileSync(
				path.join(backupsDir(), `game.pre-import-2026010${index}T000000000000Z-old.json`),
				'{}'
			);
		}

		const response = await postImport(payload);

		expect(response.status).toBe(200);
		const backups = fs.readdirSync(backupsDir()).filter((name) => name.startsWith('game.pre-import-'));
		expect(backups).toHaveLength(5);
		const sizes = backups.map((name) => fs.statSync(path.join(backupsDir(), name)).size);
		expect(Math.max(...sizes)).toBeGreaterThan(4 * 1024 * 1024);
	});
});
