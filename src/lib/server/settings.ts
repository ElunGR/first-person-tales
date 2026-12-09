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
import { DEFAULT_IMAGE_STYLE, IMAGE_STYLES, isImageStyle } from '$lib/imageStyles';
import {
	DEFAULT_TRANSLATION_LANGUAGE,
	isTranslationLanguage,
	TRANSLATION_LANGUAGES
} from '$lib/translationLanguages';
import {
	DEFAULT_NARRATOR_PARAMETERS,
	sanitizeNarratorParameters,
	withDefaultNarratorParameters,
	type NarratorParameters
} from '../narratorParameters';
import { NarratorParametersSchema } from './narratorParametersSchema';

const INVALID_SETTINGS_KEEP = 5;
const INVALID_SETTINGS_RE = /^settings\.invalid-.*\.json$/;

export const AppSettingsSchema = z.strictObject({
	narrator_parameters: NarratorParametersSchema.default({}),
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

/** Kept for existing tests; the cleanup action uses the same reset. */
export const resetSettingsStateForTests = resetSettingsState;

function invalidSettingsBackups(): string[] {
	const root = dataDir();
	if (!fs.existsSync(root)) return [];
	const names = fs.readdirSync(root).filter((name) => {
		if (!INVALID_SETTINGS_RE.test(name)) return false;
		try {
			return fs.statSync(path.join(root, name)).isFile();
		} catch {
			return false;
		}
	});
	names.sort((a, b) => {
		if (a !== b) return b.localeCompare(a);
		const mtimeA = fs.statSync(path.join(root, a)).mtimeMs;
		const mtimeB = fs.statSync(path.join(root, b)).mtimeMs;
		return mtimeB - mtimeA;
	});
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
		console.warn(`Could not quarantine invalid settings ${filePath}: ${exc}`);
		return;
	}
	console.warn(`Invalid settings quarantined to ${backup} (${reason})`);
	cleanupInvalidSettingsBackups();
}

/** The narrator dictionary of a settings file: saved fields plus the defaults. */
export function effectiveNarratorParameters(
	raw: Record<string, unknown> | null | undefined
): NarratorParameters {
	const source = raw ?? {};
	const parameters: NarratorParameters = { ...(sanitizeNarratorParameters(source['narrator_parameters']) ?? {}) };
	return withDefaultNarratorParameters(parameters);
}

/**
 * Read both the current flat file and the older `providers.venice` layout.
 * Writing always produces the flat layout.
 */
function settingsFromRaw(data: unknown): AppSettings {
	const raw = isPlainObject(data) ? data : {};
	const providers = isPlainObject(raw['providers']) ? raw['providers'] : {};
	const venice = isPlainObject(providers['venice']) ? providers['venice'] : {};
	const clean: Record<string, unknown> = {
		narrator_parameters: effectiveNarratorParameters(raw)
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
	let data: unknown = {};
	try {
		data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
	} catch {
		if (fs.existsSync(filePath)) {
			quarantineInvalidSettings(filePath, 'unreadable settings file');
		}
		settingsCache = null;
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
		narrator_parameters: effectiveNarratorParameters(settings)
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
