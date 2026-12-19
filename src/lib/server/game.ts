/**
 * Game orchestration: narrator chat, branch summary, and explicit utilities.
 * Port of backend/game.py. LLM clients are always injected so routes and
 * tests control the exact client instance.
 */
import crypto from 'node:crypto';
import {
	CREATIVE_UTILITY_TEMPERATURE,
	MAX_TEXT_INPUT_CHARS,
	UTILITY_TEMPERATURE,
	WORLD_EXPANSION_MAX_TOKENS
} from './config';
import { AppError } from './errors';
import type { CompletionProvider } from './llm';
import { newMessage, type MediaKind, type Message } from './models';
import { composeRoleplayContext, formatPrompt, getPrompt } from './prompts';
import { cleanupUnreferencedMediaFiles, type Session } from './session';
import { loadSettings, type AppSettings } from './settings';
import { utcNowIso } from './time';

function systemWithContext(promptName: string): string {
	return `${getPrompt(promptName)}\n\n${composeRoleplayContext()}`.trim();
}

/**
 * Provider prose is stored as a message. The strict session schema rejects
 * longer content on the next load, so never let an oversized reply reach disk.
 */
function assertStorableMessageContent(content: string, what: string): void {
	if (content.length <= MAX_TEXT_INPUT_CHARS) return;
	throw new AppError(
		502,
		`${what} is too long to save (${content.length} characters; limit ${MAX_TEXT_INPUT_CHARS}). Nothing was saved.`
	);
}

/** Active compact branch, preserving chat roles for provider requests. */
function activeBranchMessages(session: Session, endIndex?: number | null): Array<Record<string, string>> {
	const messages: Array<Record<string, string>> = [];
	const start = Math.max(0, Math.min(session.narratorStart, session.messages.length));
	const end = endIndex === undefined || endIndex === null
		? session.messages.length
		: Math.max(start, Math.min(session.messages.length, endIndex + 1));
	for (const m of session.messages.slice(start, end)) {
		if (m.kind === 'branch') {
			const content = (m.content || '').trim();
			if (content) {
				messages.push({ role: 'user', content: formatPrompt('branch_user_wrap', { content }) });
			}
			continue;
		}
		const role = m.role === 'user' || m.role === 'assistant' ? m.role : 'user';
		messages.push({ role, content: m.content });
	}
	return messages;
}

/** Narrator rules + the single player character + the active branch. */
export function buildNarratorMessages(session: Session): Array<Record<string, string>> {
	return [
		{ role: 'system', content: systemWithContext('narrator') },
		...activeBranchMessages(session)
	];
}

/** Summary rules + the single player character + the active branch. */
export function buildSummaryMessages(session: Session): Array<Record<string, string>> {
	return [
		{ role: 'system', content: systemWithContext('summary_request') },
		...activeBranchMessages(session),
		{ role: 'user', content: getPrompt('summary_user_request') }
	];
}

/** Persist exact prompt usage for a successful story completion, if any. */
function recordNarratorPromptTokens(session: Session, llm: CompletionProvider): void {
	const value = llm.lastUsage?.prompt_tokens ?? null;
	session.lastNarratorPromptTokens =
		typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * Sampling options for a narrator completion from persisted settings.
 *
 * The dictionary is sent as written, including the defaults the app ships.
 */
function narratorCompletionOptions() {
	const settings: AppSettings = loadSettings();
	return { parameters: { ...settings.narrator_parameters } };
}

export interface StoryOperationOptions {
	signal?: AbortSignal;
}

interface NarratorTurnOptions extends StoryOperationOptions {
	/** Truncating turns can orphan images, so the caller opts into cleanup. */
	cleanupMedia?: boolean;
}

/**
 * Prepare the branch, run one narrator request, and commit the assistant reply.
 * The transcript snapshot makes an LLM failure leave no partial turn on disk.
 */
async function narratorTurn(
	session: Session,
	llm: CompletionProvider,
	prepare: (session: Session) => void,
	options: NarratorTurnOptions = {}
): Promise<Message> {
	const snapshot = session.snapshotTranscript();
	try {
		prepare(session);
		const reply = await llm.complete(buildNarratorMessages(session), {
			...narratorCompletionOptions(),
			signal: options.signal
		});
		const content = reply.trim();
		assertStorableMessageContent(content, 'The narrator reply');
		recordNarratorPromptTokens(session, llm);
		const assistant = newMessage({ role: 'assistant', content });
		session.appendMessage(assistant, { persist: false });
		session.save();
		if (options.cleanupMedia) cleanupUnreferencedMediaFiles(session);
		return assistant;
	} catch (err) {
		session.restoreTranscript(snapshot, { persist: false });
		throw err;
	}
}

/**
 * Append player message, run narrator, append assistant reply.
 * Single LLM call per turn - no hidden memory update.
 * History is committed once after a successful reply so a failed request
 * never leaves a player-only turn on disk.
 */
export async function chat(
	session: Session,
	content: string,
	llm: CompletionProvider,
	options: StoryOperationOptions = {}
): Promise<Message> {
	return narratorTurn(
		session,
		llm,
		(s) => s.appendMessage(newMessage({ role: 'user', content }), { persist: false }),
		{ signal: options.signal }
	);
}

/**
 * Re-run the narrator from just before message `index`.
 *
 * Rewinds history to the turn that produced message `index` and asks the
 * narrator for a fresh reply. The LLM failure path keeps history unchanged.
 */
export async function regenerate(
	session: Session,
	index: number,
	llm: CompletionProvider,
	options: StoryOperationOptions = {}
): Promise<Message> {
	if (index < 0 || index >= session.messages.length) {
		throw new AppError(404, 'message not found');
	}
	return narratorTurn(
		session,
		llm,
		(s) => s.truncateFrom(index, false, { persist: false }),
		{ signal: options.signal, cleanupMedia: true }
	);
}

/**
 * Edit a user message, drop everything after it, and request a new reply.
 *
 * Used when the player rewrites their own turn and wants a fresh narrator
 * answer from that point. Branch messages and non-user roles are rejected.
 */
export async function resend(
	session: Session,
	index: number,
	content: string,
	llm: CompletionProvider,
	options: StoryOperationOptions = {}
): Promise<Message> {
	const text = (content || '').trim();
	if (!text) {
		throw new AppError(400, 'content is required');
	}
	if (index < 0 || index >= session.messages.length) {
		throw new AppError(404, 'message not found');
	}
	const target = session.messages[index];
	if (target.kind === 'branch') {
		throw new AppError(400, 'branch messages cannot be resent');
	}
	if (target.role !== 'user') {
		throw new AppError(400, 'only user messages can be resent');
	}
	return narratorTurn(
		session,
		llm,
		(s) => {
			s.messages[index] = { ...target, content: text, translation_ru: null };
			s.messages = s.messages.slice(0, index + 1);
			const remainingIds = new Set(s.messages.map((message) => message.id));
			s.media = s.media.filter((item) => remainingIds.has(item.message_id));
			s.reconcileNarratorStart();
		},
		{ signal: options.signal, cleanupMedia: true }
	);
}

/**
 * Append a branch digest and switch narrator context to the compact window.
 *
 * Visible chat history is kept. Summary uses its own system prompt plus the
 * player character and active branch; narrator instructions are not sent.
 * On success, appends role="user", kind="branch" with the digest, pushes an
 * undo checkpoint, and sets narrator_start to that branch. Images are left
 * untouched.
 */
export async function resummary(
	session: Session,
	llm: CompletionProvider,
	options: { signal?: AbortSignal } = {}
): Promise<Message> {
	if (session.messages.length === 0) {
		throw new AppError(400, 'History is empty; there is nothing to summarize');
	}
	const raw = await llm.complete(buildSummaryMessages(session), {
		parameters: { temperature: UTILITY_TEMPERATURE },
		signal: options.signal
	});
	const digest = raw.trim();
	if (!digest) {
		throw new AppError(400, 'The narrator returned an empty summary');
	}
	assertStorableMessageContent(digest, 'The summary');

	const previousStart = session.narratorStart;
	const snapshot = session.snapshotTranscript();
	try {
		// Mutate in memory first, then commit once: a failed save leaves no
		// partial branch/checkpoint mix on disk and rolls the memory back.
		const branch = newMessage({ role: 'user', kind: 'branch', content: digest });
		session.appendMessage(branch, { persist: false });
		session.summaryCheckpoints.push({
			id: crypto.randomUUID(),
			created_at: utcNowIso(),
			previous_narrator_start: previousStart,
			branch_message_id: branch.id
		});
		session.narratorStart = session.messages.length - 1;
		session.save();
		return branch;
	} catch (err) {
		session.restoreTranscript(snapshot, { persist: false });
		throw err;
	}
}

/**
 * Undo the latest summarization checkpoint.
 *
 * Removes the branch card and every message after it, restores the previous
 * narrator compact window, and deletes media attached to the removed tail.
 */
export function undoResummary(session: Session): Message {
	if (session.summaryCheckpoints.length === 0) {
		throw new AppError(400, 'Nothing to undo; there are no summaries');
	}

	const checkpoint = session.summaryCheckpoints[session.summaryCheckpoints.length - 1];
	const branchIdx = session.messageIndexById(checkpoint.branch_message_id);
	if (branchIdx === null || session.messages[branchIdx].kind !== 'branch') {
		// Stale checkpoint; drop and report nothing left / inconsistent.
		session.summaryCheckpoints.pop();
		session.reconcileNarratorStart();
		session.save();
		throw new AppError(400, 'The summary checkpoint is stale');
	}

	const branch = session.messages[branchIdx];
	const snapshot = session.snapshotTranscript();
	try {
		session.truncateFrom(branchIdx, false, { persist: false });
		session.narratorStart = checkpoint.previous_narrator_start;
		session.reconcileNarratorStart();
		session.save();
		cleanupUnreferencedMediaFiles(session);
		return branch;
	} catch (err) {
		session.restoreTranscript(snapshot, { persist: false });
		throw err;
	}
}

export async function translateText(text: string, llm: CompletionProvider, signal?: AbortSignal): Promise<string> {
	const translationLanguage = loadSettings().translation_language;
	const raw = await llm.complete(
		[
			{
				role: 'system',
				content: formatPrompt('translate', { translation_language: translationLanguage })
			},
			{ role: 'user', content: text }
		],
		{ parameters: { temperature: UTILITY_TEMPERATURE }, signal }
	);
	return raw.trim();
}

export async function improveText(text: string, llm: CompletionProvider, signal?: AbortSignal): Promise<string> {
	const raw = await llm.complete(
		[
			{ role: 'system', content: getPrompt('improve') },
			{ role: 'user', content: text }
		],
		{ parameters: { temperature: UTILITY_TEMPERATURE }, signal }
	);
	return raw.trim();
}

/**
 * Turn a short world idea into a full description. Explicit and one-shot like
 * the other utilities: the result is returned to the editor for review and is
 * never written to prompts.local.yaml here.
 */
export async function expandWorldDescription(
	idea: string,
	llm: CompletionProvider,
	signal?: AbortSignal
): Promise<string> {
	const raw = await llm.complete(
		[
			{ role: 'system', content: getPrompt('expand_world') },
			{ role: 'user', content: idea }
		],
		{
			// A full setting is long and reasoning tokens share this budget, so
			// the cap carries generous headroom: a truncated response spends the
			// paid request and returns nothing usable.
			parameters: {
				temperature: CREATIVE_UTILITY_TEMPERATURE,
				max_completion_tokens: WORLD_EXPANSION_MAX_TOKENS
			},
			signal
		}
	);
	return raw.trim();
}

/** Active compact branch as plain text for image-prompt preparation. */
export function activeStoryTranscript(session: Session, endIndex?: number | null): string {
	return activeBranchMessages(session, endIndex)
		.map((message) => `${message.role.toUpperCase()}: ${message.content}`)
		.join('\n\n');
}

/** Image rules + the single player character + subject and active branch. */
export function buildImageRewriteMessages(
	session: Session,
	index: number,
	subject: string
): Array<Record<string, string>> {
	return [
		{ role: 'system', content: systemWithContext('image_prompt_rewrite') },
		{
			role: 'user',
			content: formatPrompt('image_rewrite_user', {
				subject,
				transcript: activeStoryTranscript(session, index)
			})
		}
	];
}

/** Prepare a visible, editable image prompt through one scene. */
export async function prepareMediaText(
	session: Session,
	index: number,
	kind: MediaKind,
	options: { instruction?: string; llm: CompletionProvider; signal?: AbortSignal }
): Promise<string> {
	if (index < 0 || index >= session.messages.length) {
		throw new AppError(404, 'message not found');
	}
	const target = session.messages[index];
	if (target.role !== 'assistant' || target.kind === 'branch') {
		throw new AppError(400, 'media can be prepared only for narrator messages');
	}
	if (kind !== 'image') {
		throw new AppError(400, `invalid media kind: ${kind}`);
	}
	const requested = (options.instruction || '').trim();
	if (!requested) {
		throw new AppError(400, 'describe the specific subject or moment to show before preparing media');
	}
	const raw = await options.llm.complete(
		buildImageRewriteMessages(session, index, requested),
		{ parameters: { temperature: UTILITY_TEMPERATURE }, signal: options.signal }
	);
	return raw.trim().replace(/^"+/, '').replace(/"+$/, '').slice(0, 1800);
}

