/**
 * Persistent Venice settings with secrets kept outside settings.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import * as config from './config';
import { getApiKeyStatus, keyStorageKind, type KeySource } from './keyring';
import { dataDir } from './paths';
import { utcStamp } from './time';
import { writeFileAtomic } from './fsAtomic';
import { isPlainObject } from './guards';
import { recordWarning } from './diagnostics';
import { DEFAULT_IMAGE_STYLE, IMAGE_STYLES, isImageStyle } from '$lib/imageStyles';
import {
	DEFAULT_TRANSLATION_LANGUAGE,
	isTranslationLanguage,
	TRANSLATION_LANGUAGES
} from '$lib/translationLanguages';
import {
	DEFAULT_NARRATOR_PARAMETERS,
	sanitizeNarratorParameters,
	type NarratorParameters
} from '../narratorParameters';
import { NarratorParametersSchema } from './narratorParametersSchema';

const INVALID_SETTINGS_KEEP = 5;
export const INVALID_SETTINGS_BACKUP_PATTERN = /^settings\.invalid-.*\.json$/;

export const AppSettingsSchema = z.strictObject({
	narrator_parameters: NarratorParametersSchema.default({}),
	/** Internal marker: missing means a pre-versioned file that still needs new defaults. */
	narrator_parameters_version: z.literal(2).default(2),
	translation_language: z.enum(TRANSLATION_LANGUAGES).default(DEFAULT_TRANSLATION_LANGUAGE),
	image_style: z.enum(IMAGE_STYLES).default(DEFAULT_IMAGE_STYLE),
	text_model: z.string().default(config.DEFAULT_NARRATOR_MODEL),
	image_model: z.string().default(config.DEFAULT_IMAGE_MODEL)
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;

let settingsCorruptPath: string | null = null;

interface SettingsCacheEntry {
	path: string;
	mtimeMs: number;
	size: number;
	value: AppSettings;
}

/**
 * Parsed settings cached by file mtime/size.
 * Fallback defaults are never cached: the file may appear later.
 */
let settingsCache: SettingsCacheEntry | null = null;

/** Clone the small settings object so callers may mutate their copy freely. */
function cloneSettings(value: AppSettings): AppSettings {
	const narrator_parameters: NarratorParameters = {};
	for (const [name, item] of Object.entries(value.narrator_parameters ?? {})) {
		narrator_parameters[name] = Array.isArray(item)
			? (item.every((entry) => typeof entry === 'number') ? [...(item as number[])] : [...(item as string[])])
			: item;
	}
	return { ...value, narrator_parameters };
}

export function settingsPath(): string {
	return path.join(dataDir(), 'settings.json');
}

export function settingsIsCorrupt(): boolean {
	return settingsCorruptPath === settingsPath();
}

/** Reset the corrupt flag and parsed-settings cache. */
export function resetSettingsState(): void {
	settingsCorruptPath = null;
	settingsCache = null;
}

function invalidSettingsBackups(): string[] {
	const root = dataDir();
	if (!fs.existsSync(root)) return [];
	const names = fs.readdirSync(root).filter((name) => {
		if (!INVALID_SETTINGS_BACKUP_PATTERN.test(name)) return false;
		try {
			return fs.statSync(path.join(root, name)).isFile();
		} catch {
			return false;
		}
	});
	names.sort((a, b) => b.localeCompare(a));
	return names.map((name) => path.join(root, name));
}

function cleanupInvalidSettingsBackups(): void {
	for (const backupPath of invalidSettingsBackups().slice(INVALID_SETTINGS_KEEP)) {
		try {
			fs.unlinkSync(backupPath);
		} catch {
			// Keep going; cleanup is best effort.
		}
	}
}

function quarantineInvalidSettings(filePath: string, reason: string): void {
	settingsCorruptPath = filePath;
	settingsCache = null;
	const stamp = utcStamp();
	const backup = path.join(path.dirname(filePath), `settings.invalid-${stamp}.json`);
	try {
		fs.renameSync(filePath, backup);
	} catch (exc) {
		recordWarning(`Could not quarantine invalid settings ${filePath}: ${exc}`);
		return;
	}
	recordWarning(`Invalid settings quarantined to ${backup} (${reason})`);
	cleanupInvalidSettingsBackups();
}

/**
 * The narrator dictionary of a settings file. A saved dictionary is authoritative,
 * including an empty one: deleting a default row removes that field from requests.
 * Only a file without a valid dictionary falls back to the initial defaults.
 */
export function effectiveNarratorParameters(
	raw: Record<string, unknown> | null | undefined
): NarratorParameters {
	const stored = (raw ?? {})['narrator_parameters'];
	if (!isPlainObject(stored)) return { ...DEFAULT_NARRATOR_PARAMETERS };
	return sanitizeNarratorParameters(stored) ?? {};
}

/**
 * Read both the current flat file and the older `providers.venice` layout.
 * Writing always produces the flat layout.
 */
function settingsFromRaw(data: unknown): AppSettings {
	const raw = isPlainObject(data) ? data : {};
	const providers = isPlainObject(raw['providers']) ? raw['providers'] : {};
	const venice = isPlainObject(providers['venice']) ? providers['venice'] : {};
	const storedParameters = raw['narrator_parameters'];
	const parameters = effectiveNarratorParameters(raw);
	if (isPlainObject(storedParameters) && raw['narrator_parameters_version'] !== 2) {
		// Settings written before this version always had every shipped default.
		// Seed newly introduced defaults once; after the marker is saved, a row
		// the player deletes stays deleted.
		for (const [name, value] of Object.entries(DEFAULT_NARRATOR_PARAMETERS)) {
			if (!(name in parameters)) parameters[name] = value;
		}
	}
	const clean: Record<string, unknown> = {
		narrator_parameters: parameters,
		narrator_parameters_version: 2
	};

	const textModel = raw['text_model'] ?? venice['text_model'];
	if (typeof textModel === 'string') clean['text_model'] = textModel;
	const imageModel = raw['image_model'] ?? venice['image_model'];
	if (typeof imageModel === 'string') clean['image_model'] = imageModel;

	const translationLanguage = raw['translation_language'];
	if (isTranslationLanguage(translationLanguage)) {
		clean['translation_language'] = translationLanguage;
	}

	const imageStyle = raw['image_style'];
	if (isImageStyle(imageStyle)) clean['image_style'] = imageStyle;

	return AppSettingsSchema.parse(clean);
}

export function loadSettings(): AppSettings {
	const filePath = settingsPath();
	let stats: fs.Stats | null = null;
	try {
		stats = fs.statSync(filePath);
	} catch {
		stats = null;
	}
	if (
		stats !== null &&
		stats.isFile() &&
		settingsCache !== null &&
		settingsCache.path === filePath &&
		settingsCache.mtimeMs === stats.mtimeMs &&
		settingsCache.size === stats.size
	) {
		return cloneSettings(settingsCache.value);
	}
	let text: string;
	try {
		text = fs.readFileSync(filePath, 'utf-8');
	} catch (exc) {
		// A transient read failure (EBUSY/EACCES, a vanished file) is not a
		// corrupt file: use the defaults without renaming anything.
		settingsCache = null;
		if ((exc as NodeJS.ErrnoException)?.code !== 'ENOENT') {
			recordWarning(`Could not read settings ${filePath}: ${exc}`);
		}
		return defaultSettings();
	}
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch (exc) {
		quarantineInvalidSettings(filePath, `invalid JSON: ${(exc as Error)?.message ?? exc}`);
		return defaultSettings();
	}
	try {
		const parsed = settingsFromRaw(data);
		if (stats !== null && stats.isFile()) {
			settingsCache = { path: filePath, mtimeMs: stats.mtimeMs, size: stats.size, value: parsed };
		}
		return cloneSettings(parsed);
	} catch (exc) {
		quarantineInvalidSettings(filePath, String(exc));
		return defaultSettings();
	}
}

export function saveSettings(settings: AppSettings): void {
	const filePath = settingsPath();
	const normalized: AppSettings = {
		...settings,
		narrator_parameters: effectiveNarratorParameters(settings),
		narrator_parameters_version: 2
	};
	writeFileAtomic(filePath, JSON.stringify(normalized, null, 2));
	if (settingsCorruptPath === filePath) {
		settingsCorruptPath = null;
	}
	try {
		const stats = fs.statSync(filePath);
		settingsCache = {
			path: filePath,
			mtimeMs: stats.mtimeMs,
			size: stats.size,
			value: cloneSettings(normalized)
		};
	} catch {
		settingsCache = null;
	}
}

export async function publicSettings(settings?: AppSettings): Promise<Record<string, unknown>> {
	const current = settings ?? loadSettings();
	const credentialSource = await getApiKeyStatus();
	const keySource: KeySource =
		credentialSource === 'environment'
			? 'environment'
			: settingsIsCorrupt()
				? 'settings_corrupt'
				: credentialSource;
	return {
		...current,
		key_configured: credentialSource === 'environment' || credentialSource === 'keychain',
		key_source: keySource,
		key_storage: await keyStorageKind()
	};
}

export function defaultSettings(): AppSettings {
	return AppSettingsSchema.parse({
		narrator_parameters: { ...DEFAULT_NARRATOR_PARAMETERS }
	});
}
