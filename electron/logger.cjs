/**
 * Small rotating log for the desktop main process.
 *
 * The file lives under data/logs so it is visible in the game folder and is
 * removed by "Clear data". It never records the API key, story text, or the
 * player's prompts: callers pass only lifecycle and error metadata.
 *
 * CommonJS on purpose: the Electron main process is loaded as CommonJS so a
 * normal `electron .` launch works without a build step (see main.cjs).
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_LOG_BYTES = 1024 * 1024;

function describe(extra) {
	if (extra === undefined) return '';
	if (extra instanceof Error) return ` ${extra.name}: ${extra.message}`;
	if (typeof extra === 'string') return ` ${extra}`;
	try {
		return ` ${JSON.stringify(extra)}`;
	} catch {
		return ' [unserializable]';
	}
}

function createLogger(file) {
	return {
		write(message, extra) {
			const line = `${new Date().toISOString()} ${message}${describe(extra)}\n`;
			try {
				fs.mkdirSync(path.dirname(file), { recursive: true });
				try {
					if (fs.statSync(file).size >= MAX_LOG_BYTES) {
						fs.renameSync(file, file.replace(/\.log$/, '.previous.log'));
					}
				} catch {
					// Missing file or a rename held by another process: append anyway.
				}
				fs.appendFileSync(file, line, 'utf-8');
			} catch {
				// Logging must never break startup or shutdown.
			}
			if (!process.env.RPG_ELECTRON_QUIET) console.log(line.trimEnd());
		}
	};
}

module.exports = { createLogger, MAX_LOG_BYTES };
