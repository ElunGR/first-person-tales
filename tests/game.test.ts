/** Game flow: prompt assembly, narrator turns, summary, utilities, rollback. */
import { beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { MAX_TEXT_INPUT_CHARS } from '../src/lib/server/config';
import { LLMError, type CompletionOptions, type TokenUsage } from '../src/lib/server/llm';
import { newMessage } from '../src/lib/server/models';
import {
	buildImageRewriteMessages,
	buildNarratorMessages,
	buildSummaryMessages,
	chat,
	expandWorldDescription,
	improveText,
	prepareMediaText,
	regenerate,
	resend,
	resummary,
	translateText,
	undoResummary
} from '../src/lib/server/game';
import { loadSettings, saveSettings } from '../src/lib/server/settings';
import { localPromptsPath, sessionPath } from '../src/lib/server/paths';
import {
	getPlayerCharacterDescription,
	getWorldDescription,
	savePlayerCharacterDescription,
	saveWorldDescription
} from '../src/lib/server/prompts';
import { Session, setSession } from '../src/lib/server/session';
import { useTempDataDir, useTempPromptRoot } from './helpers';
import { MAX_IMAGE_PROMPT_CHARS } from '../src/lib/limits';

class FakeLLM {
	replies: string[];
	calls: Array<Array<Record<string, string>>> = [];
	seen: Array<CompletionOptions | undefined> = [];
	lastUsage: TokenUsage | null = { prompt_tokens: 42, completion_tokens: 1, total_tokens: 43 };
	failNext = false;

	constructor(replies: string[]) {
		this.replies = [...replies];
	}

	async complete(
		messages: Array<Record<string, string>>,
		options?: CompletionOptions
	): Promise<string> {
		this.calls.push(messages);
		this.seen.push(options);
		if (this.failNext) {
			this.failNext = false;
			throw new LLMError('provider exploded');
		}
		const reply = this.replies.shift();
		if (reply === undefined) throw new Error('no scripted reply left');
		return reply;
	}
}

useTempDataDir();
useTempPromptRoot();

beforeEach(() => {
	setSession(new Session());
});

describe('prompt assembly', () => {
	it('puts the narrator rules, character and world before the active branch', () => {
		const session = new Session({
			messages: [
				newMessage({ role: 'user', content: 'old turn' }),
				newMessage({ role: 'user', kind: 'branch', content: 'digest' }),
				newMessage({ role: 'assistant', content: 'current scene' })
			],
			narratorStart: 1
		});
		const messages = buildNarratorMessages(session);

		expect(messages[0].role).toBe('system');
		expect(messages[0].content).toContain('NARRATOR_SYSTEM_SENTINEL');
		expect(messages[0].content).toContain('# PC (Player character)\nCHARACTER_SENTINEL');
		expect(messages[0].content).toContain('# World Description\nWORLD_SENTINEL');
		expect(messages.some((message) => message.content.includes('old turn'))).toBe(false);
		expect(messages.some((message) => message.content.includes('# Story Summary'))).toBe(true);
		expect(messages.some((message) => message.content.includes('current scene'))).toBe(true);
	});

	it('uses the summary prompt and the active branch only', () => {
		const session = new Session({
			messages: [
				newMessage({ role: 'user', content: 'old turn' }),
				newMessage({ role: 'user', kind: 'branch', content: 'earlier digest' }),
				newMessage({ role: 'assistant', content: 'current scene' })
			],
			narratorStart: 1
		});
		const messages = buildSummaryMessages(session);

		expect(messages[0].content).toContain('SUMMARY_SYSTEM_SENTINEL');
		expect(messages[0].content).not.toContain('NARRATOR_SYSTEM_SENTINEL');
		expect(messages.some((message) => message.content.includes('old turn'))).toBe(false);
		expect(messages.at(-1)).toEqual({ role: 'user', content: 'SUMMARY_USER_SENTINEL' });
	});

	it('builds image rewrite from the scene branch, not the whole history', () => {
		const session = new Session({
			messages: [
				newMessage({ role: 'assistant', content: 'old visual' }),
				newMessage({ role: 'user', kind: 'branch', content: 'current digest' }),
				newMessage({ role: 'assistant', content: 'a stone bridge' })
			],
			narratorStart: 1
		});
		const messages = buildImageRewriteMessages(session, 2, 'the bridge');
		const text = JSON.stringify(messages);

		expect(text).toContain('IMAGE_SYSTEM_SENTINEL');
		expect(text).toContain('the bridge');
		expect(text).toContain('current digest');
		expect(text).toContain('a stone bridge');
		expect(text).not.toContain('old visual');
	});
});

describe('narrator turns', () => {
	it('appends the player turn and the reply, saves once and records usage', () => {
		const provider = new FakeLLM(['The reply.']);
		const session = new Session();

		return chat(session, 'I look around.', provider).then((message) => {
			expect(session.messages.map((item) => item.content)).toEqual(['I look around.', 'The reply.']);
			expect(message.role).toBe('assistant');
			expect(session.lastNarratorPromptTokens).toBe(42);
			expect(session.snapshotTranscript().messages).toHaveLength(2);
		});
	});

	it('rolls the player turn back when the LLM fails', async () => {
		const provider = new FakeLLM([]);
		provider.failNext = true;
		const session = new Session();

		await expect(chat(session, 'I look around.', provider)).rejects.toThrow('provider exploded');
		expect(session.messages).toEqual([]);
	});

	it('refuses to store an oversized narrator reply and leaves nothing on disk', async () => {
		const session = new Session();
		const before = session.toDict();
		const reply = 'x'.repeat(MAX_TEXT_INPUT_CHARS + 1);

		await expect(chat(session, 'I look around.', new FakeLLM([reply]))).rejects.toMatchObject({
			status: 502,
			message: expect.stringMatching(/too long to save/)
		});
		expect(session.toDict()).toEqual(before);
		expect(fs.existsSync(sessionPath())).toBe(false);
	});

	it('leaves disk unchanged when the final chat save fails', async () => {
		const session = new Session();
		const before = session.toDict();
		const save = (session as unknown as { save: () => void }).save;
		(session as unknown as { save: () => void }).save = () => {
			throw new Error('save failed');
		};
		await expect(chat(session, 'hello', new FakeLLM(['reply']))).rejects.toThrow('save failed');
		expect(session.toDict()).toEqual(before);
		(session as unknown as { save: () => void }).save = save;
	});

	it('regenerate replaces the tail and rolls back on LLM failure', async () => {
		const provider = new FakeLLM(['fresh']);
		const first = new Session({
			messages: [
				newMessage({ role: 'user', content: 'move' }),
				newMessage({ role: 'assistant', content: 'old reply' }),
				newMessage({ role: 'assistant', content: 'old tail' })
			]
		});
		await regenerate(first, 1, provider);
		expect(first.messages.map((item) => item.content)).toEqual(['move', 'fresh']);

		provider.failNext = true;
		await expect(regenerate(first, 1, provider)).rejects.toThrow('provider exploded');
		expect(first.messages.map((item) => item.content)).toEqual(['move', 'fresh']);
	});

	it('resend rewrites a user turn and rejects branch or assistant targets', async () => {
		const session = new Session({
			messages: [
				newMessage({ role: 'user', content: 'old' }),
				newMessage({ role: 'assistant', content: 'reply' })
			]
		});
		await resend(session, 0, 'new', new FakeLLM(['fresh']));
		expect(session.messages.map((item) => item.content)).toEqual(['new', 'fresh']);

		const branch = new Session({ messages: [newMessage({ role: 'user', kind: 'branch', content: 'digest' })] });
		await expect(resend(branch, 0, 'x', new FakeLLM(['y']))).rejects.toThrow('branch messages');
		const assistant = new Session({ messages: [newMessage({ role: 'assistant', content: 'a' })] });
		await expect(resend(assistant, 0, 'x', new FakeLLM(['y']))).rejects.toThrow('only user messages');
	});

	it('resend restores the original turn when the LLM fails', async () => {
		const session = new Session({
			messages: [
				newMessage({ role: 'user', content: 'old' }),
				newMessage({ role: 'assistant', content: 'reply' })
			]
		});
		const provider = new FakeLLM([]);
		provider.failNext = true;
		await expect(resend(session, 0, 'new', provider)).rejects.toThrow('provider exploded');
		expect(session.messages.map((item) => item.content)).toEqual(['old', 'reply']);
	});
});

describe('summary and undo', () => {
	it('appends a branch, moves the narrator cursor and undoes it', async () => {
		const session = new Session({
			messages: [
				newMessage({ role: 'user', content: 'one' }),
				newMessage({ role: 'assistant', content: 'two' })
			]
		});
		const branch = await resummary(session, new FakeLLM(['digest']));

		expect(branch.kind).toBe('branch');
		expect(session.narratorStart).toBe(2);
		expect(session.summaryCheckpoints).toHaveLength(1);

		const restored = undoResummary(session);
		expect(restored.id).toBe(branch.id);
		expect(session.messages.map((item) => item.content)).toEqual(['one', 'two']);
		expect(session.narratorStart).toBe(0);
	});

	it('rolls memory back when the summary save fails', async () => {
		const session = new Session({ messages: [newMessage({ role: 'user', content: 'one' })] });
		const before = session.toDict();
		(session as unknown as { save: () => void }).save = () => {
			throw new Error('save failed');
		};

		await expect(resummary(session, new FakeLLM(['digest']))).rejects.toThrow('save failed');
		expect(session.toDict()).toEqual(before);
	});

	it('rejects summary on empty history and undo without checkpoints', async () => {
		const empty = new Session();
		await expect(resummary(empty, new FakeLLM([]))).rejects.toThrow('History is empty');
		const session = new Session({ messages: [newMessage({ role: 'user', content: 'one' })] });
		expect(() => undoResummary(session)).toThrow('Nothing to undo');
	});

	it('drops a stale summary checkpoint and saves the cleaned session', () => {
		const branch = newMessage({ role: 'user', kind: 'branch', content: 'digest' });
		const session = new Session({
			messages: [newMessage({ role: 'user', content: 'one' }), branch],
			narratorStart: 1,
			summaryCheckpoints: [{
				id: 'checkpoint',
				created_at: '2026-12-19T00:00:00Z',
				previous_narrator_start: 0,
				branch_message_id: branch.id
			}]
		});
		setSession(session);
		session.save();
		session.summaryCheckpoints[0].branch_message_id = 'missing-branch';

		expect(() => undoResummary(session)).toThrow('stale');
		expect(session.canUndoSummary).toBe(false);
		expect(Session.load()!.canUndoSummary).toBe(false);
	});

	it('refuses an oversized summary digest instead of saving an unreadable session', async () => {
		const session = new Session({ messages: [newMessage({ role: 'user', content: 'one' })] });
		const before = session.toDict();

		await expect(
			resummary(session, new FakeLLM(['x'.repeat(MAX_TEXT_INPUT_CHARS + 1)]))
		).rejects.toMatchObject({
			status: 502,
			message: expect.stringMatching(/too long to save/)
		});
		expect(session.toDict()).toEqual(before);
		expect(fs.existsSync(sessionPath())).toBe(false);
	});
});

describe('editable descriptions', () => {
	it('saves character and world verbatim and reads them back', () => {
		expect(savePlayerCharacterDescription('Hero\n# Skills')).toBe('Hero\n# Skills');
		expect(saveWorldDescription('Kingdom\n# Rules')).toBe('Kingdom\n# Rules');
		expect(getPlayerCharacterDescription()).toBe('Hero\n# Skills');
		expect(getWorldDescription()).toBe('Kingdom\n# Rules');

		saveWorldDescription('   ');
		expect(getWorldDescription()).toBe('');
		expect(getPlayerCharacterDescription()).toBe('Hero\n# Skills');
	});

	it('rejects the old local schema and unknown override keys without rewriting the file', () => {
		fs.writeFileSync(localPromptsPath(), 'player_character: old hero\n');
		expect(() => getPlayerCharacterDescription()).toThrow('old player_character format');

		fs.writeFileSync(localPromptsPath(), 'narrator: changed\n');
		expect(() => getPlayerCharacterDescription()).toThrow('may only override');
		expect(fs.readFileSync(localPromptsPath(), 'utf-8')).toBe('narrator: changed\n');
	});
});

describe('utilities and media prompt', () => {
	it('translate and improve trim the provider text', async () => {
		expect(await translateText('Hello', new FakeLLM(['  Привет  ']))).toBe('Привет');
		expect(await improveText('draft', new FakeLLM(['  better  ']))).toBe('better');
	});

	it('expand sends one request and trims the world description', async () => {
		const provider = new FakeLLM(['## Premise\nA town.']);
		await expect(expandWorldDescription('a town', provider)).resolves.toBe('## Premise\nA town.');
		expect(provider.calls).toHaveLength(1);
		expect(provider.calls[0][1]).toEqual({ role: 'user', content: 'a town' });
	});

	it('prepareMediaText rejects non-narrator targets and trims the prompt', async () => {
		const session = new Session({
			messages: [
				newMessage({ role: 'user', content: 'move' }),
				newMessage({ role: 'assistant', content: 'scene' })
			]
		});
		await expect(
			prepareMediaText(session, 0, 'image', { instruction: 'bridge', llm: new FakeLLM(['x']) })
		).rejects.toThrow('narrator messages');
		await expect(
			prepareMediaText(session, 1, 'image', {
				instruction: 'bridge',
				llm: new FakeLLM(['  "A bridge."  '])
			})
		).resolves.toBe('A bridge.');
	});

	it('keeps a prepared prompt up to the image prompt limit instead of cutting it at 1800', async () => {
		const session = new Session({ messages: [newMessage({ role: 'assistant', content: 'scene' })] });
		const long = 'x'.repeat(MAX_IMAGE_PROMPT_CHARS - 500);
		await expect(
			prepareMediaText(session, 0, 'image', { instruction: 'bridge', llm: new FakeLLM([long]) })
		).resolves.toHaveLength(long.length);
		const tooLong = 'y'.repeat(MAX_IMAGE_PROMPT_CHARS + 500);
		await expect(
			prepareMediaText(session, 0, 'image', { instruction: 'bridge', llm: new FakeLLM([tooLong]) })
		).resolves.toHaveLength(MAX_IMAGE_PROMPT_CHARS);
	});

	it('sends the saved narrator dictionary including reasoning_effort, and keeps it out of utilities', async () => {
		const settings = loadSettings();
		expect(settings.narrator_parameters.reasoning_effort).toBe('high');
		settings.narrator_parameters = { ...settings.narrator_parameters, temperature: 0.5, top_k: 40 };
		saveSettings(settings);
		const provider = new FakeLLM(['reply']);
		await chat(new Session(), 'move', provider);
		expect(provider.seen[0]?.parameters).toEqual({
			temperature: 0.5,
			top_p: 0.95,
			max_completion_tokens: 8000,
			reasoning_effort: 'high',
			top_k: 40
		});

		delete settings.narrator_parameters.reasoning_effort;
		saveSettings(settings);
		const withoutReasoning = new FakeLLM(['reply again']);
		await chat(new Session(), 'move again', withoutReasoning);
		expect(withoutReasoning.seen[0]?.parameters).not.toHaveProperty('reasoning_effort');
		expect(withoutReasoning.seen[0]?.parameters).toMatchObject({ temperature: 0.5, top_k: 40 });

		const utility = new FakeLLM(['translated']);
		await translateText('Hello', utility);
		expect(utility.seen[0]?.parameters).toEqual({ temperature: 0.3 });
	});
});
