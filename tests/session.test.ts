/** Session persistence: autosave, rollback, validation, recovery, media cleanup. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_TEXT_INPUT_CHARS } from '../src/lib/server/config';
import { newMessage } from '../src/lib/server/models';
import { backupsDir, imagesDir, sessionPath } from '../src/lib/server/paths';
import {
	cleanupUnreferencedMediaFiles,
	clearRecoveryMessage,
	loadOrCreate,
	recoveryMessage,
	Session,
	setSession,
	validateSessionIntegrity
} from '../src/lib/server/session';
import { useTempDataDir } from './helpers';

const tmp = useTempDataDir();

beforeEach(() => {
	setSession(new Session());
	clearRecoveryMessage();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('session persistence', () => {
	it('save creates session.json and load roundtrips translation, tokens and media', () => {
		const message = newMessage({ role: 'assistant', content: 'A bridge.' });
		const session = new Session({ messages: [message] });
		session.addMedia({ messageId: message.id, kind: 'image', file: 'scene.png' });
		session.setTranslation(0, 'Мост.');
		session.lastNarratorPromptTokens = 321;
		session.save();

		const loaded = Session.load()!;
		expect(loaded.messages[0].translation_ru).toBe('Мост.');
		expect(loaded.media[0].file).toBe('scene.png');
		expect(loaded.lastNarratorPromptTokens).toBe(321);
	});

	it('rolls append back when the final rename fails and can retry', () => {
		const session = new Session();
		setSession(session);
		const rename = fs.renameSync;
		vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
			throw new Error('rename failed');
		});
		expect(() => session.appendMessage(newMessage({ role: 'user', content: 'hello' }))).toThrow(
			'rename failed'
		);
		expect(session.messages).toEqual([]);
		expect(fs.readdirSync(path.dirname(sessionPath())).some((name) => name.endsWith('.tmp'))).toBe(false);

		vi.restoreAllMocks();
		session.appendMessage(newMessage({ role: 'user', content: 'hello' }));
		expect(Session.load()!.messages).toHaveLength(1);
		expect(rename).toBeTypeOf('function');
	});

	it('keeps memory and disk unchanged when an ordinary mutation cannot be saved', () => {
		const message = newMessage({ role: 'user', content: 'before' });
		const session = new Session({ messages: [message] });
		setSession(session);
		session.save();
		const before = fs.readFileSync(sessionPath(), 'utf-8');
		vi.spyOn(fs, 'renameSync').mockImplementation(() => {
			throw new Error('disk full');
		});

		expect(() => session.updateMessage(0, 'after')).toThrow('disk full');
		expect(session.messages[0].content).toBe('before');
		expect(fs.readFileSync(sessionPath(), 'utf-8')).toBe(before);
	});

	it('refuses to write a session that the loader would reject', () => {
		const session = new Session({
			messages: [newMessage({ role: 'assistant', content: 'x'.repeat(MAX_TEXT_INPUT_CHARS + 1) })]
		});

		expect(() => session.save()).toThrow('The game state is invalid and was not saved');
		expect(fs.existsSync(sessionPath())).toBe(false);
	});

	it('truncate removes the tail, attached media and stale checkpoints', () => {
		const first = newMessage({ role: 'user', content: 'one' });
		const second = newMessage({ role: 'assistant', content: 'two' });
		const session = new Session({ messages: [first, second] });
		setSession(session);
		session.addMedia({ messageId: second.id, kind: 'image', file: 'tail.png' });
		fs.writeFileSync(path.join(imagesDir(), 'tail.png'), Buffer.from('x'));

		session.truncateFrom(1);

		expect(session.messages.map((m) => m.content)).toEqual(['one']);
		expect(session.media).toEqual([]);
		expect(session.summaryCheckpoints).toEqual([]);
		expect(fs.existsSync(path.join(imagesDir(), 'tail.png'))).toBe(false);
	});

	it('reset wipes the story and generated images but keeps the images directory', () => {
		const message = newMessage({ role: 'user', content: 'one' });
		const session = new Session({ messages: [message] });
		setSession(session);
		session.addMedia({ messageId: message.id, kind: 'image', file: 'old.png' });
		fs.writeFileSync(path.join(imagesDir(), 'old.png'), Buffer.from('x'));

		session.reset();

		expect(session.messages).toEqual([]);
		expect(session.media).toEqual([]);
		expect(fs.existsSync(path.join(imagesDir(), 'old.png'))).toBe(false);
		expect(fs.existsSync(imagesDir())).toBe(true);
	});

	it('invalid JSON is backed up and blocks mutations until an explicit reset', () => {
		fs.mkdirSync(path.dirname(sessionPath()), { recursive: true });
		fs.writeFileSync(sessionPath(), '{not valid json');
		const loaded = loadOrCreate();

		expect(loaded.messages).toEqual([]);
		expect(recoveryMessage()).not.toBeNull();
		expect(fs.readFileSync(sessionPath(), 'utf-8')).toBe('{not valid json');
		const backups = fs.readdirSync(backupsDir()).filter((name) => name.startsWith('session.corrupt-'));
		expect(backups).toHaveLength(1);
	});

	it('rejects an incompatible top-level shape and backs it up as incompatible', () => {
		fs.mkdirSync(path.dirname(sessionPath()), { recursive: true });
		fs.writeFileSync(sessionPath(), JSON.stringify({ messages: [] }));
		const loaded = loadOrCreate();

		expect(loaded.messages).toEqual([]);
		expect(recoveryMessage()).not.toBeNull();
		expect(
			fs.readdirSync(backupsDir()).some((name) => name.startsWith('session.incompatible-'))
		).toBe(true);
	});

	it('keeps only the newest five invalid backups', () => {
		fs.mkdirSync(backupsDir(), { recursive: true });
		for (let index = 0; index < 8; index += 1) {
			fs.writeFileSync(path.join(backupsDir(), `session.corrupt-2026010${index}T000000000000Z.json`), '{}');
		}
		fs.mkdirSync(path.dirname(sessionPath()), { recursive: true });
		fs.writeFileSync(sessionPath(), '{bad');
		loadOrCreate();

		expect(fs.readdirSync(backupsDir()).filter((name) => name.startsWith('session.corrupt-'))).toHaveLength(5);
	});

	it('loadOrCreate cleans media that the session does not reference', () => {
		const message = newMessage({ role: 'assistant', content: 'scene' });
		const session = new Session({ messages: [message] });
		setSession(session);
		session.addMedia({ messageId: message.id, kind: 'image', file: 'kept.png' });
		fs.writeFileSync(path.join(imagesDir(), 'kept.png'), Buffer.from('kept'));
		fs.writeFileSync(path.join(imagesDir(), 'orphan.png'), Buffer.from('orphan'));

		const loaded = loadOrCreate();

		expect(fs.existsSync(path.join(imagesDir(), 'kept.png'))).toBe(true);
		expect(fs.existsSync(path.join(imagesDir(), 'orphan.png'))).toBe(false);
		expect(cleanupUnreferencedMediaFiles(loaded)).toEqual([]);
	});

	it('validates a current payload and rejects stale checkpoint cursors', () => {
		const message = newMessage({ role: 'user', content: 'one' });
		const branch = newMessage({ role: 'user', kind: 'branch', content: 'digest' });
		const payload = new Session({
			messages: [message, branch],
			narratorStart: 1,
			summaryCheckpoints: [
				{ id: 'cp', created_at: '', previous_narrator_start: 0, branch_message_id: branch.id }
			]
		}).toDict();

		expect(validateSessionIntegrity(payload).messages).toHaveLength(2);
		const broken = { ...payload, summary_checkpoints: [{ ...(payload.summary_checkpoints as object[])[0], previous_narrator_start: 1 }] };
		expect(() => validateSessionIntegrity(broken)).toThrow();
	});

	it('load keeps a valid file untouched', () => {
		const message = newMessage({ role: 'assistant', content: 'kept' });
		const session = new Session({ messages: [message] });
		setSession(session);
		session.save();
		const before = fs.readFileSync(sessionPath(), 'utf-8');

		const loaded = loadOrCreate();

		expect(loaded.messages[0].content).toBe('kept');
		expect(fs.readFileSync(sessionPath(), 'utf-8')).toBe(before);
		expect(fs.readdirSync(backupsDir())).toEqual([]);
	});
});
