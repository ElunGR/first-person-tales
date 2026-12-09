/** Atomic same-directory file replacement shared by session, settings, prompts, and media. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface AtomicWriteOptions {
	/** File mode for a newly created file. The default follows the umask. */
	mode?: number;
	/** Optional temporary-name factory, kept where an existing caller relies on its shape. */
	tempName?: (directory: string, base: string) => string;
	/** Replace operation; tests inject a failing one, production uses fs.renameSync. */
	rename?: (from: string, to: string) => void;
}

// Antivirus scanners and the search indexer briefly hold a freshly written file
// on Windows, which makes rename fail with EPERM/EBUSY/EACCES. Without a retry
// a completed narrator turn would be lost at the last step (docs/desktop-v2.md, 19).
const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRY_DELAYS_MS = [20, 50, 100, 200];

/** Synchronous sleep: the atomic writers are synchronous by contract. */
function sleepSync(milliseconds: number): void {
	if (milliseconds <= 0) return;
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function replaceWithRetry(
	from: string,
	to: string,
	replace: (from: string, to: string) => void
): void {
	let attempt = 0;
	for (;;) {
		try {
			replace(from, to);
			return;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (!code || !RETRYABLE_CODES.has(code) || attempt >= RETRY_DELAYS_MS.length) {
				throw err;
			}
			sleepSync(RETRY_DELAYS_MS[attempt]);
			attempt += 1;
		}
	}
}

/** Complete a descriptor write even when the filesystem accepts only a prefix. */
function writeAllBytes(fd: number, raw: Buffer): void {
	let offset = 0;
	while (offset < raw.length) {
		const written = fs.writeSync(fd, raw, offset, raw.length - offset, null);
		if (!Number.isInteger(written) || written <= 0 || written > raw.length - offset) {
			throw new Error('Could not write the complete file');
		}
		offset += written;
	}
}

/** Write a complete file through a same-directory temp file and atomic replace. */
export function writeFileAtomic(
	target: string,
	data: Buffer | string,
	options: AtomicWriteOptions = {}
): void {
	const directory = path.dirname(target);
	const base = path.basename(target);
	fs.mkdirSync(directory, { recursive: true });
	const temporary = options.tempName
		? options.tempName(directory, base)
		: path.join(directory, `.${base}.${crypto.randomBytes(8).toString('hex')}.tmp`);
	try {
		const fd = options.mode === undefined
			? fs.openSync(temporary, 'w')
			: fs.openSync(temporary, 'wx', options.mode);
		try {
			writeAllBytes(fd, typeof data === 'string' ? Buffer.from(data, 'utf-8') : data);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		replaceWithRetry(temporary, target, options.rename ?? fs.renameSync);
	} catch (err) {
		try {
			fs.unlinkSync(temporary);
		} catch {
			// Already renamed or never created.
		}
		throw err;
	}
}
