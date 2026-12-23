/**
 * "Clear data" actions for the desktop build.
 *
 * Service mode removes backups, logs and browser caches; game mode also starts
 * a new empty game and drops settings. The API key (data/key.bin), the
 * character/world file (prompts.local.yaml) and window geometry are never
 * touched here: the key has its own "Forget key" action, and prose written by
 * the player is not something a cleanup button should silently delete.
 */
import fs from 'node:fs';
import path from 'node:path';
import { backupsDir, dataDir, imagesDir } from './paths';
import { clearRecoveryMessage, getSession } from './session';
import { INVALID_SETTINGS_BACKUP_PATTERN, resetSettingsState, settingsPath } from './settings';

export interface DataClearFailure {
	path: string;
	error: string;
}

export interface DataClearResult {
	removed: string[];
	failed: DataClearFailure[];
}

/** Chromium profile caches. They may be open, so a failure is reported, not fatal. */
const PROFILE_CACHE_ENTRIES = [
	'Cache',
	'Code Cache',
	'GPUCache',
	'GrShaderCache',
	'ShaderCache',
	'DawnGraphiteCache',
	'DawnWebGPUCache',
	'GPUPersistentCache',
	'Shared Dictionary',
	'Service Worker',
	'Crashpad'
];

const TEMP_LEFTOVER_RES = [
	/^\..+\.tmp$/,
	/^session\.[0-9a-f]+\.tmp$/,
	/^\.game-import-[0-9a-f-]+\.tmp$/,
	/^key\.bin\.[0-9a-f]+\.tmp$/,
	/^window\.json\.\d+\.tmp$/
];

function removePath(target: string, result: DataClearResult): void {
	if (!fs.existsSync(target)) return;
	try {
		fs.rmSync(target, { recursive: true, force: true });
		result.removed.push(target);
	} catch (error) {
		result.failed.push({ path: target, error: String((error as Error)?.message ?? error) });
	}
}

function removeMatching(
	directory: string,
	matches: (name: string) => boolean,
	result: DataClearResult
): void {
	let names: string[];
	try {
		names = fs.readdirSync(directory);
	} catch {
		return;
	}
	for (const name of names) {
		if (matches(name)) removePath(path.join(directory, name), result);
	}
}

function emptyResult(): DataClearResult {
	return { removed: [], failed: [] };
}

/** Backups, logs, import leftovers and browser caches. */
export function clearServiceData(): DataClearResult {
	const result = emptyResult();
	removePath(backupsDir(), result);
	removePath(path.join(dataDir(), 'logs'), result);
	removePath(path.join(dataDir(), 'diagnostics.log'), result);
	removePath(path.join(dataDir(), 'diagnostics.previous.log'), result);
	removeMatching(
		dataDir(),
		(name) =>
			INVALID_SETTINGS_BACKUP_PATTERN.test(name) ||
			TEMP_LEFTOVER_RES.some((pattern) => pattern.test(name)),
		result
	);
	for (const entry of PROFILE_CACHE_ENTRIES) {
		removePath(path.join(dataDir(), '.p', entry), result);
	}
	return result;
}

/**
 * A new empty game with default settings. The caller reloads the window, so
 * in-memory state and the settings cache are reset before this returns.
 */
export function clearGameData(): DataClearResult {
	const result = clearServiceData();
	try {
		// Writes the empty session first, then removes media the old game used.
		getSession().reset();
		// A corrupt save keeps the app read-only until an explicit reset; this is it.
		clearRecoveryMessage();
	} catch (error) {
		result.failed.push({
			path: path.join(dataDir(), 'session.json'),
			error: String((error as Error)?.message ?? error)
		});
	}
	resetSettingsState();
	removePath(settingsPath(), result);
	removePath(path.join(dataDir(), 'window.json'), result);
	removeMatching(dataDir(), (name) => INVALID_SETTINGS_BACKUP_PATTERN.test(name), result);
	// reset() only deletes referenced images; drop the whole directory for a
	// true clean slate, then recreate it so the next generation has its target.
	removePath(imagesDir(), result);
	removePath(backupsDir(), result);
	try {
		fs.mkdirSync(imagesDir(), { recursive: true });
	} catch (error) {
		result.failed.push({
			path: imagesDir(),
			error: String((error as Error)?.message ?? error)
		});
	}
	return result;
}
