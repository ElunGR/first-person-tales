/** Shared helpers for API route handlers. */
import { type RequestHandler } from '@sveltejs/kit';
import type { z } from 'zod';
import { AppError } from './errors';
import { HttpError, jsonError } from './http';
import type { StateResponse } from './models';
import { getSession, recoveryMessage, type Session } from './session';

/**
 * Wrap an endpoint so HttpError instances become JSON { detail } responses.
 * SvelteKit converts uncaught endpoint errors into generic 500 pages before
 * the handle hook sees them, so mapping must happen inside the handler.
 */
export function apiHandler<
	Params extends Partial<Record<string, string>> = Partial<Record<string, string>>
>(fn: RequestHandler<Params>): RequestHandler<Params> {
	return async (event) => {
		try {
			return await fn(event);
		} catch (exc) {
			if (exc instanceof HttpError) {
				return jsonError(exc.status, exc.detail);
			}
			if (exc instanceof AppError) {
				return jsonError(exc.status, exc.message);
			}
			throw exc;
		}
	};
}

/** Turn zod issues into one readable line instead of a JSON array in a toast. */
function formatValidationIssues(issues: z.ZodIssue[]): string {
	return issues
		.map((issue) => {
			const path = issue.path.length > 0 ? issue.path.join('.') : 'body';
			return `${path}: ${issue.message}`;
		})
		.join('; ');
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new HttpError(422, 'There was an error parsing the body');
	}
}

function validateJson<T extends z.ZodTypeAny>(raw: unknown, schema: T): z.infer<T> {
	const result = schema.safeParse(raw);
	if (!result.success) {
		throw new HttpError(422, formatValidationIssues(result.error.issues));
	}
	return result.data;
}

/** Parse and validate a JSON body. */
export async function parseBody<T extends z.ZodTypeAny>(request: Request, schema: T): Promise<z.infer<T>> {
	return validateJson(parseJson(await request.text()), schema);
}

/** Parse an optional JSON body; an empty body or `null` means no body. */
export async function parseOptionalBody<T extends z.ZodTypeAny>(
	request: Request,
	schema: T
): Promise<z.infer<T> | null> {
	const text = await request.text();
	if (!text.trim()) return null;
	const raw = parseJson(text);
	if (raw === null) return null;
	return validateJson(raw, schema);
}

export function stateResponse(): StateResponse {
	const s = getSession();
	return {
		messages: [...s.messages],
		media: [...s.media],
		can_undo_summary: s.canUndoSummary,
		last_narrator_prompt_tokens: s.lastNarratorPromptTokens,
		recovery_message: recoveryMessage()
	};
}

/** Keep legacy index URLs safe when a browser has stale state. */
export function validateMessageTarget(
	session: Session,
	index: number,
	messageId: string | null | undefined
): void {
	if (index < 0 || index >= session.messages.length) {
		throw new HttpError(404, 'message not found');
	}
	if (messageId != null && session.messages[index].id !== messageId) {
		throw new HttpError(409, 'message changed; refresh state and retry');
	}
}

/** Parse a {index} path parameter as a signed decimal integer. */
export function parseIndex(raw: string | undefined): number {
	if (raw === undefined || !/^[+-]?\d+$/.test(raw)) {
		throw new HttpError(422, [
			{ type: 'int_parsing', loc: ['path', 'index'], msg: 'Input should be a valid integer' }
		]);
	}
	return parseInt(raw, 10);
}
