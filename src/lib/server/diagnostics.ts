/** Small local failure and warning journal that never retains story text or keys. */
import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from './paths';

const MAX_BYTES = 256 * 1024;

export interface FailureRecord {
	requestId: string;
	method: string;
	path: string;
	status: number;
	category?: string;
	source?: string;
	provider?: string | null;
	providerStatus?: number | null;
}

function appendLine(record: Record<string, unknown>): void {
	const logPath = path.join(dataDir(), 'diagnostics.log');
	const line = JSON.stringify({ timestamp: new Date().toISOString(), ...record }) + '\n';
	try {
		fs.mkdirSync(path.dirname(logPath), { recursive: true });
		if (fs.existsSync(logPath) && fs.statSync(logPath).size >= MAX_BYTES) {
			fs.renameSync(logPath, path.join(path.dirname(logPath), 'diagnostics.previous.log'));
		}
		fs.appendFileSync(logPath, line, 'utf-8');
	} catch {
		// Diagnostics must never interfere with the game itself.
	}
}

/** Keep a bounded, metadata-only log of failed server operations. */
export function recordFailure(record: FailureRecord): void {
	appendLine({
		request_id: record.requestId,
		category: record.category ?? 'http_error',
		source: record.source ?? 'server',
		status: record.status,
		method: record.method,
		path: record.path,
		provider: record.provider ?? null,
		provider_status: record.providerStatus ?? null
	});
}

/**
 * Persist a server warning (file access, quarantine, cleanup). The built
 * desktop app has no console, so without this the message would be lost.
 * Callers pass only fixed text, paths and error categories, never story text.
 */
export function recordWarning(message: string): void {
	appendLine({ level: 'warning', category: 'warning', message });
}
