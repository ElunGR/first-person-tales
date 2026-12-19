/** Shared frontend types mirroring the JSON API payloads. */
import type { NarratorParameters } from '$lib/narratorParameters';
export type { NarratorParameters };

export interface Message {
	id?: string;
	role: 'user' | 'assistant';
	content: string;
	translation_ru?: string | null;
	kind?: 'branch' | null;
}

export interface MediaRecord {
	id: string;
	message_id: string;
	kind: 'image';
	file: string;
	/** Full prompt sent to the provider, including the style suffix. */
	source_text?: string;
	/** Saved scene prompt without the style suffix, when the server has it. */
	prompt?: string;
	created_at?: string;
}

export interface StatePayload {
	messages: Message[];
	media: MediaRecord[];
	can_undo_summary: boolean;
	last_narrator_prompt_tokens: number | null;
	recovery_message: string | null;
}

/** One model as the server sends it: identity, geometry, and catalog metadata. */
export interface ModelRow {
	id: string;
	name: string;
	resolutions?: string[];
	aspect_ratios?: string[];
	// Catalog facts shown next to the picker; parsed in `$lib/modelInfo`.
	price_input?: number;
	price_output?: number;
	price_cache_input?: number;
	price_generation?: number;
	price_upscale_2x?: number;
	privacy?: string;
	uncensored?: boolean;
	beta?: boolean;
	context_tokens?: number;
	max_completion_tokens?: number;
	deprecation_date?: string;
	supports_e2ee?: boolean;
	supports_tee_attestation?: boolean;
	[key: string]: unknown;
}

export interface ModelCatalogs {
	text?: ModelRow[];
	image?: ModelRow[];
}

export type KeySource =
	| 'environment'
	| 'keychain'
	| 'absent'
	| 'storage_unavailable'
	| 'key_unreadable'
	| 'settings_corrupt';

/** What the desktop shell reports about the game folder (GET /desktop). */
export interface DesktopInfo {
	desktop: boolean;
	version: string;
	root_dir: string;
	data_dir: string;
}

export interface DataClearFailure {
	path: string;
	error: string;
}

export interface DataClearResult {
	removed: string[];
	failed: DataClearFailure[];
}

export type KeyStorage = 'file' | 'credential_manager' | 'environment' | null;

export interface SettingsPayload {
	narrator_parameters: NarratorParameters;
	translation_language: import('$lib/translationLanguages').TranslationLanguage;
	image_style: import('$lib/imageStyles').ImageStyle;
	text_model: string;
	image_model: string;
	key_configured?: boolean;
	key_source?: KeySource;
	key_storage?: KeyStorage;
}
