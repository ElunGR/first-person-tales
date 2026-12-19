/**
 * Single-game session with atomic autosave to data/session.json.
 * Port of backend/session.py.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
	type MediaKind,
	type MediaRecord,
	type Message,
	type SummaryCheckpoint
} from './models';
import { imagesDir, sessionPath } from './paths';
import {
	backupInvalidSave,
	cleanupInvalidSaveBackups,
	cleanupUnreferencedMediaFilesOnDisk,
	ensureSessionDirectories,
	recreateSessionDirectories,
	writeSessionFileAtomic
} from './sessionStorage';
import {
	SessionFormatError,
	validateSessionPayload
} from './sessionValidation';
import { utcNowIso } from './time';
import { assertNoPendingGameImport, recoverPendingGameImport } from './gameImportTransaction';
import { clearPromptCache } from './prompts';
import { AppError } from './errors';

export { cleanupInvalidSaveBackups, SessionFormatError };

let recoveryMessageValue: string | null = null;

/** Return a startup recovery warning until the owner explicitly resets. */
export function recoveryMessage(): string | null {
	return recoveryMessageValue;
}

export function clearRecoveryMessage(): void {
	recoveryMessageValue = null;
}

export interface TranscriptSnapshot {
	messages: Message[];
	media: MediaRecord[];
	narratorStart: number;
	summaryCheckpoints: SummaryCheckpoint[];
	lastNarratorPromptTokens: number | null;
}

/** In-memory game state. Mutating helpers call save() automatically. */
export class Session {
	messages: Message[];
	media: MediaRecord[];
	/** Index into messages where narrator context starts (after last summary). */
	narratorStart: number;
	summaryCheckpoints: SummaryCheckpoint[];
	/** Exact prompt_tokens from the latest successful narrator story request. */
	lastNarratorPromptTokens: number | null;

	constructor(init?: {
		messages?: Message[];
		media?: MediaRecord[];
		narratorStart?: number;
		summaryCheckpoints?: SummaryCheckpoint[];
		lastNarratorPromptTokens?: number | null;
	}) {
		this.messages = init?.messages ?? [];
		this.media = init?.media ?? [];
		this.narratorStart = init?.narratorStart ?? 0;
		this.summaryCheckpoints = init?.summaryCheckpoints ?? [];
		this.lastNarratorPromptTokens = init?.lastNarratorPromptTokens ?? null;
	}

	toDict(): Record<string, unknown> {
		return {
			messages: this.messages.map((m) => ({
				id: m.id,
				role: m.role,
				content: m.content,
				translation_ru: m.translation_ru,
				kind: m.kind
			})),
			media: this.media.map((item) => ({
				id: item.id,
				message_id: item.message_id,
				kind: item.kind,
				file: item.file,
				source_text: item.source_text,
				...(item.prompt ? { prompt: item.prompt } : {}),
				created_at: item.created_at
			})),
			narrator_start: this.narratorStart,
			summary_checkpoints: this.summaryCheckpoints.map((c) => ({
				id: c.id,
				created_at: c.created_at,
				previous_narrator_start: c.previous_narrator_start,
				branch_message_id: c.branch_message_id
			})),
			last_narrator_prompt_tokens: this.lastNarratorPromptTokens
		};
	}

	get canUndoSummary(): boolean {
		return this.summaryCheckpoints.length > 0;
	}

	messageIndexById(messageId: string | null | undefined): number | null {
		if (!messageId) return null;
		const index = this.messages.findIndex((message) => message.id === messageId);
		return index >= 0 ? index : null;
	}

	/** Drop stale checkpoints and derive narrator_start from the latest branch. */
	reconcileNarratorStart(): void {
		const kept: SummaryCheckpoint[] = [];
		for (const checkpoint of this.summaryCheckpoints) {
			if (checkpoint.previous_narrator_start < 0) continue;
			const branchIndex = this.messageIndexById(checkpoint.branch_message_id);
			if (branchIndex === null) continue;
			if (this.messages[branchIndex].kind !== 'branch') continue;
			if (checkpoint.previous_narrator_start > branchIndex) continue;
			kept.push(checkpoint);
		}
		this.summaryCheckpoints = kept;

		if (this.summaryCheckpoints.length === 0) {
			this.narratorStart = 0;
			return;
		}
		const lastIndex = this.messageIndexById(
			this.summaryCheckpoints[this.summaryCheckpoints.length - 1].branch_message_id
		);
		this.narratorStart = lastIndex ?? 0;
	}

	/** Copy transcript + summary cursor for rollback after failed LLM calls. */
	snapshotTranscript(): TranscriptSnapshot {
		return {
			messages: [...this.messages],
			media: [...this.media],
			narratorStart: this.narratorStart,
			summaryCheckpoints: [...this.summaryCheckpoints],
			lastNarratorPromptTokens: this.lastNarratorPromptTokens
		};
	}

	/** Restore a prior snapshotTranscript() result. Persist unless disk was never changed. */
	restoreTranscript(snapshot: TranscriptSnapshot, options: { persist?: boolean } = {}): void {
		this.messages = [...snapshot.messages];
		this.media = [...snapshot.media];
		this.narratorStart = snapshot.narratorStart;
		this.summaryCheckpoints = [...snapshot.summaryCheckpoints];
		this.lastNarratorPromptTokens = snapshot.lastNarratorPromptTokens;
		this.reconcileNarratorStart();
		if (options.persist !== false) {
			this.save();
		}
	}

	/** Atomically write session state to data/session.json. */
	save(): void {
		const target = sessionPath();
		ensureSessionDirectories();
		const data = this.toDict();
		try {
			// The loader is strict; never write a state it would reject later.
			validateSessionPayload(data);
		} catch (err) {
			console.warn(`Refusing to save an invalid session: ${(err as Error)?.message ?? err}`);
			throw new AppError(500, 'The game state is invalid and was not saved');
		}
		const payload = JSON.stringify(data, null, 2);
		try {
			writeSessionFileAtomic(target, payload);
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
				// A directory vanished externally; recreate once and retry.
				recreateSessionDirectories();
				writeSessionFileAtomic(target, payload);
				return;
			}
			throw err;
		}
	}

	/** Load session from disk, or null if missing/invalid/incompatible. */
	static load(filePath?: string): Session | null {
		const target = filePath ?? sessionPath();
		if (!fs.existsSync(target)) return null;
		let raw: unknown;
		try {
			const text = fs.readFileSync(target, 'utf-8');
			raw = JSON.parse(text);
		} catch (exc) {
			backupInvalidSave(target, 'corrupt', `${(exc as Error)?.name ?? 'Error'}: ${exc}`);
			return null;
		}
		try {
			return validateSessionIntegrity(raw);
		} catch (exc) {
			if (exc instanceof SessionFormatError) {
				backupInvalidSave(target, 'incompatible', exc.message);
			} else {
				backupInvalidSave(target, 'corrupt', `${(exc as Error)?.name ?? 'Error'}: ${exc}`);
			}
			return null;
		}
	}

	appendMessage(message: Message, options: { persist?: boolean } = {}): Message {
		const snapshot = options.persist === false ? null : this.snapshotTranscript();
		this.messages.push(message);
		if (options.persist !== false) {
			try {
				this.save();
			} catch (err) {
				this.restoreTranscript(snapshot!, { persist: false });
				throw err;
			}
		}
		return message;
	}

	updateMessage(index: number, content: string): Message {
		if (index < 0 || index >= this.messages.length) {
			throw new AppError(404, 'message not found');
		}
		const snapshot = this.snapshotTranscript();
		const msg = this.messages[index];
		const updated: Message = { ...msg, content };
		if (content !== msg.content) {
			updated.translation_ru = null;
		}
		this.messages[index] = updated;
		try {
			this.save();
		} catch (err) {
			this.restoreTranscript(snapshot, { persist: false });
			throw err;
		}
		return this.messages[index];
	}

	/** Delete the message at `index` and everything after it. */
	truncateFrom(index: number, cleanupFiles = true, options: { persist?: boolean } = {}): void {
		if (index < 0 || index >= this.messages.length) {
			throw new AppError(404, 'message not found');
		}
		const snapshot = this.snapshotTranscript();
		const removedIds = new Set(this.messages.slice(index).map((message) => message.id));
		const removedMedia = this.media.filter((item) => removedIds.has(item.message_id));
		this.messages = this.messages.slice(0, index);
		this.media = this.media.filter((item) => !removedIds.has(item.message_id));
		this.reconcileNarratorStart();
		if (options.persist !== false) {
			try {
				this.save();
			} catch (err) {
				this.restoreTranscript(snapshot, { persist: false });
				throw err;
			}
		}
		if (cleanupFiles) {
			this.deleteMediaFiles(removedMedia);
		}
	}

	setTranslation(index: number, translation: string): Message {
		if (index < 0 || index >= this.messages.length) {
			throw new AppError(404, 'message not found');
		}
		const snapshot = this.snapshotTranscript();
		const msg = this.messages[index];
		this.messages[index] = { ...msg, translation_ru: translation };
		try {
			this.save();
		} catch (err) {
			this.restoreTranscript(snapshot, { persist: false });
			throw err;
		}
		return this.messages[index];
	}

	deleteMediaFiles(records: MediaRecord[]): void {
		for (const record of records) {
			const filePath = path.join(imagesDir(), path.basename(record.file));
			try {
				fs.unlinkSync(filePath);
			} catch (exc) {
				if ((exc as NodeJS.ErrnoException)?.code !== 'ENOENT') {
					console.warn(`Could not remove media file ${filePath}: ${exc}`);
				}
			}
		}
	}

	addMedia(input: {
		messageId: string;
		kind: MediaKind;
		file: string;
		sourceText?: string;
		prompt?: string;
	}): MediaRecord {
		if (this.messageIndexById(input.messageId) === null) {
			throw new AppError(409, 'message changed during generation');
		}
		const record: MediaRecord = {
			id: crypto.randomUUID(),
			message_id: input.messageId,
			kind: input.kind,
			file: path.basename(input.file),
			source_text: input.sourceText ?? '',
			...(input.prompt ? { prompt: input.prompt } : {}),
			created_at: utcNowIso()
		};
		const snapshot = this.snapshotTranscript();
		this.media.push(record);
		try {
			this.save();
		} catch (err) {
			this.restoreTranscript(snapshot, { persist: false });
			throw err;
		}
		return record;
	}

	/**
	 * Replace an existing attachment's file and prompt in place. The record
	 * keeps its id and message, so the image slot in the story stays the same.
	 * A failed save restores the previous record and keeps its file; after a
	 * successful save the superseded file is removed.
	 */
	replaceMedia(
		mediaId: string,
		input: { file: string; sourceText: string; prompt?: string }
	): MediaRecord {
		const index = this.media.findIndex((item) => item.id === mediaId);
		if (index < 0) {
			throw new AppError(404, 'media not found');
		}
		const previous = this.media[index];
		const updated: MediaRecord = {
			...previous,
			file: path.basename(input.file),
			source_text: input.sourceText,
			...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
			created_at: utcNowIso()
		};
		const snapshot = this.snapshotTranscript();
		this.media[index] = updated;
		try {
			this.save();
		} catch (err) {
			this.restoreTranscript(snapshot, { persist: false });
			throw err;
		}
		if (previous.file !== updated.file) {
			this.deleteMediaFiles([previous]);
		}
		return updated;
	}

	deleteMedia(mediaId: string): void {
		const existing = this.media.find((item) => item.id === mediaId);
		if (!existing) {
			throw new AppError(404, 'media not found');
		}
		const snapshot = this.snapshotTranscript();
		this.media = this.media.filter((item) => item.id !== mediaId);
		try {
			this.save();
		} catch (err) {
			this.restoreTranscript(snapshot, { persist: false });
			throw err;
		}
		this.deleteMediaFiles([existing]);
	}

	/** New game: wipe the story and all generated media. */
	reset(): void {
		const snapshot = this.snapshotTranscript();
		this.messages = [];
		this.media = [];
		this.narratorStart = 0;
		this.summaryCheckpoints = [];
		this.lastNarratorPromptTokens = null;
		try {
			// The empty session is the durable commit. Only clean old media after
			// that succeeds so a failed save cannot destroy the previous game.
			this.save();
		} catch (err) {
			this.restoreTranscript(snapshot, { persist: false });
			throw err;
		}
		try {
			cleanupUnreferencedMediaFiles(this);
			fs.mkdirSync(imagesDir(), { recursive: true });
		} catch (err) {
			// Reset already committed; leave cleanup for a later safe retry.
			console.warn(`Could not clean old media after reset: ${err}`);
		}
		cleanupInvalidSaveBackups();
	}

}

/** Parse and strictly validate one current-format session payload. */
export function validateSessionIntegrity(data: unknown): Session {
	return new Session(validateSessionPayload(data));
}
let currentSession: Session = new Session();
let currentGameRevision = crypto.randomUUID();

/** Opaque runtime token: stale description editors cannot overwrite a loaded game. */
export function getGameRevision(): string {
	assertNoPendingGameImport();
	return currentGameRevision;
}

export function getSession(): Session {
	assertNoPendingGameImport();
	return currentSession;
}

export function setSession(newSession: Session): Session {
	currentSession = newSession;
	currentGameRevision = crypto.randomUUID();
	return currentSession;
}

/** Load data/session.json if present, else start empty (and ensure dirs). */
export function loadOrCreate(): Session {
	// Recover BOTH game files before reading either or deleting old media.
	if (recoverPendingGameImport()) clearPromptCache();
	recoveryMessageValue = null;
	const hadSave = fs.existsSync(sessionPath());
	const loaded = Session.load();
	if (loaded !== null) {
		setSession(loaded);
		cleanupUnreferencedMediaFiles(loaded);
		cleanupInvalidSaveBackups();
		return loaded;
	}
	const fresh = new Session();
	ensureSessionDirectories();
	if (hadSave) {
		// Keep the invalid original untouched. A mutation must never silently
		// turn a recoverable save into a fresh game.
		recoveryMessageValue =
			'Could not open the saved game. The original file was saved in ' +
			'data/backups/; choose “New game” only if you are ready to start over.';
	} else {
		fresh.save();
	}
	cleanupInvalidSaveBackups();
	setSession(fresh);
	return fresh;
}

/** Remove generated images that are not referenced by the current session. */
export function cleanupUnreferencedMediaFiles(current?: Session): string[] {
	const sessionState = current ?? getSession();
	return cleanupUnreferencedMediaFilesOnDisk(sessionState.media.map((item) => item.file));
}
