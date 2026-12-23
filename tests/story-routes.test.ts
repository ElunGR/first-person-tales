/**
 * Regression test: story routes must await the async game operation before
 * embedding `state` into the response. Returning the promise inside an
 * object leaked it un-awaited: the handler answered instantly with
 * `message: {}` and a torn state while generation kept running without the
 * session lock.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_CHARACTER_DESCRIPTION_CHARS, MAX_WORLD_DESCRIPTION_CHARS } from '../src/lib/descriptions';
import { newMessage } from '../src/lib/server/models';
import { localPromptsPath, resetDataDir, setDataDir } from '../src/lib/server/paths';
import { clearPromptCache } from '../src/lib/server/prompts';
import { Session, setSession } from '../src/lib/server/session';
import { useTempPromptRoot } from './helpers';

vi.mock('$lib/server/llmFactory', () => ({
	makeLlmClient: async () => ({
		lastUsage: null,
		complete: async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
			return 'fresh reply';
		}
	})
}));

let dir = '';
const promptRoot = useTempPromptRoot();
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpg-route-test-'));
	setDataDir(dir);
	setSession(
		new Session({
			messages: [
				newMessage({ role: 'user', content: 'move one' }),
				newMessage({ role: 'assistant', content: 'old reply' })
			]
		})
	);
});
afterEach(() => {
	resetDataDir();
	fs.rmSync(dir, { recursive: true, force: true });
});

function jsonResponse(response: Response): Promise<Record<string, any>> {
	return response.json() as Promise<Record<string, any>>;
}

describe('story route responses', () => {
	it('resend awaits the LLM and embeds the complete state', async () => {
		const { POST } = await import('../src/routes/messages/[index]/resend/+server');
		const request = new Request('http://localhost/messages/0/resend', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ content: 'edited move', message_id: null })
		});
		const response = await POST({ params: { index: '0' }, request } as never);
		expect(response.status).toBe(200);
		const data = await jsonResponse(response);
		// The awaited reply, not a serialized promise ({})
		expect(data.message.content).toBe('fresh reply');
		expect(data.state.messages.length).toBe(2);
		expect(data.state.messages[0].content).toBe('edited move');
		expect(data.state.messages[1].content).toBe('fresh reply');
	});

	it('regenerate awaits the LLM and embeds the complete state', async () => {
		const { POST } = await import('../src/routes/messages/[index]/regenerate/+server');
		const request = new Request('http://localhost/messages/1/regenerate', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ message_id: null })
		});
		const response = await POST({ params: { index: '1' }, request } as never);
		expect(response.status).toBe(200);
		const data = await jsonResponse(response);
		expect(data.message.content).toBe('fresh reply');
		expect(data.state.messages.length).toBe(2);
		expect(data.state.messages[1].content).toBe('fresh reply');
	});
});

describe('character route validation', () => {
	it('rejects an empty character', async () => {
		const { PUT } = await import('../src/routes/character/+server');
		const request = new Request('http://localhost/character', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ content: '   ' })
		});

		const response = await PUT({ request } as never);
		expect(response.status).toBe(422);
	});

	it('rejects a character longer than its limit and accepts the limit itself', async () => {
		const { PUT } = await import('../src/routes/character/+server');
		const put = (content: string) => PUT({ request: new Request('http://localhost/character', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ content })
		}) } as never);

		expect((await put('x'.repeat(MAX_CHARACTER_DESCRIPTION_CHARS))).status).toBe(200);
		expect((await put('x'.repeat(MAX_CHARACTER_DESCRIPTION_CHARS + 1))).status).toBe(422);
	});

	it('accepts and persists a valid character', async () => {
		const { PUT } = await import('../src/routes/character/+server');
		const request = new Request('http://localhost/character', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ content: 'A careful explorer.\n# Skills' })
		});

		const response = await PUT({ request } as never);
		expect(response.status).toBe(200);
		expect(await jsonResponse(response)).toMatchObject({ content: 'A careful explorer.\n# Skills', game_revision: expect.any(String) });
		expect(fs.readFileSync(path.join(promptRoot.dir(), 'prompts.local.yaml'), 'utf8')).toContain(
			'player_character_description'
		);
	});

	it('rejects a stale editor revision after another game is loaded', async () => {
		const { GET, PUT } = await import('../src/routes/character/+server');
		const revision = (await jsonResponse(await GET({} as never))).game_revision as string;
		setSession(new Session());

		const response = await PUT({ request: new Request('http://localhost/character', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ content: 'Stale edit', game_revision: revision })
		}) } as never);

		expect(response.status).toBe(409);
	});

	it('reports a broken local prompts file as a readable server error', async () => {
		fs.writeFileSync(localPromptsPath(), 'narrator: changed\n');
		clearPromptCache();
		const { GET } = await import('../src/routes/character/+server');

		const response = await GET({} as never);

		expect(response.status).toBe(500);
		expect((await response.json()).detail).toContain('may only override');
	});
});

describe('world route validation', () => {
	it('rejects a world longer than its limit and accepts the limit itself', async () => {
		const { PUT } = await import('../src/routes/world/+server');
		const put = (content: string) => PUT({ request: new Request('http://localhost/world', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ content })
		}) } as never);

		expect((await put('x'.repeat(MAX_WORLD_DESCRIPTION_CHARS))).status).toBe(200);
		expect((await put('x'.repeat(MAX_WORLD_DESCRIPTION_CHARS + 1))).status).toBe(422);
	});

	it('normalizes and persists a world without losing the character', async () => {
		const { PUT: putCharacter } = await import('../src/routes/character/+server');
		await putCharacter({
			request: new Request('http://localhost/character', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ content: 'A careful explorer.' })
			})
		} as never);
		const { PUT } = await import('../src/routes/world/+server');
		const response = await PUT({
			request: new Request('http://localhost/world', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ content: 'A kingdom.\n# Rules' })
			})
		} as never);

		expect(response.status).toBe(200);
		expect(await jsonResponse(response)).toMatchObject({ content: 'A kingdom.\n# Rules', game_revision: expect.any(String) });
		const saved = fs.readFileSync(path.join(promptRoot.dir(), 'prompts.local.yaml'), 'utf8');
		expect(saved).toContain('player_character_description');
		expect(saved).toContain('world_description');
	});

	it('accepts a blank world and saves an explicit empty description', async () => {
		const { PUT } = await import('../src/routes/world/+server');
		await PUT({
			request: new Request('http://localhost/world', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ content: 'Temporary world' })
			})
		} as never);
		const response = await PUT({
			request: new Request('http://localhost/world', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ content: '   ' })
			})
		} as never);

		expect(response.status).toBe(200);
		expect(await jsonResponse(response)).toMatchObject({ content: '', game_revision: expect.any(String) });
		expect(fs.readFileSync(path.join(promptRoot.dir(), 'prompts.local.yaml'), 'utf8'))
			.toContain('world_description: ""');
	});
});
