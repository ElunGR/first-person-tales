import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeFileAtomic } from '../src/lib/server/fsAtomic';

const directories: string[] = [];

function useTempDirectory(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpg-fs-atomic-'));
	directories.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of directories.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function codedError(code: string): NodeJS.ErrnoException {
	const error = new Error(`simulated ${code}`) as NodeJS.ErrnoException;
	error.code = code;
	return error;
}

describe('writeFileAtomic', () => {
	it('retries a rename held by an antivirus scan and keeps the new content', () => {
		const dir = useTempDirectory();
		const target = path.join(dir, 'session.json');
		let attempts = 0;
		writeFileAtomic(target, '{"messages":[]}', {
			rename(from, to) {
				attempts += 1;
				if (attempts <= 2) throw codedError(attempts === 1 ? 'EPERM' : 'EBUSY');
				fs.renameSync(from, to);
			}
		});
		expect(attempts).toBe(3);
		expect(fs.readFileSync(target, 'utf-8')).toBe('{"messages":[]}');
		expect(fs.readdirSync(dir)).toEqual(['session.json']);
	});

	it('does not retry a permanent filesystem error', () => {
		const dir = useTempDirectory();
		const target = path.join(dir, 'settings.json');
		let attempts = 0;
		expect(() =>
			writeFileAtomic(target, '{}', {
				rename() {
					attempts += 1;
					throw codedError('ENOENT');
				}
			})
		).toThrow(/simulated ENOENT/);
		expect(attempts).toBe(1);
		expect(fs.existsSync(target)).toBe(false);
		expect(fs.readdirSync(dir)).toEqual([]);
	});

	it('gives up after five attempts and removes the temporary file', () => {
		const dir = useTempDirectory();
		const target = path.join(dir, 'session.json');
		let attempts = 0;
		expect(() =>
			writeFileAtomic(target, '{}', {
				rename() {
					attempts += 1;
					throw codedError('EPERM');
				}
			})
		).toThrow(/simulated EPERM/);
		expect(attempts).toBe(5);
		expect(fs.existsSync(target)).toBe(false);
		expect(fs.readdirSync(dir)).toEqual([]);
	});

	it('replaces an existing file', () => {
		const dir = useTempDirectory();
		const target = path.join(dir, 'session.json');
		fs.writeFileSync(target, 'old');
		writeFileAtomic(target, 'new');
		expect(fs.readFileSync(target, 'utf-8')).toBe('new');
		expect(fs.readdirSync(dir)).toEqual(['session.json']);
	});
});
