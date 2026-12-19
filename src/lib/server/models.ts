/**
 * Zod schemas mirroring the pydantic models of the original backend
 * (backend/models.py). Strict objects reject unknown keys exactly like
 * pydantic's extra="forbid".
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import {
	MAX_TEXT_INPUT_CHARS
} from './config';
import { NarratorParametersInputSchema } from './narratorParametersSchema';
import { TRANSLATION_LANGUAGES } from '$lib/translationLanguages';
import { IMAGE_STYLES } from '$lib/imageStyles';
import { MAX_CHARACTER_DESCRIPTION_CHARS, MAX_WORLD_DESCRIPTION_CHARS } from '$lib/descriptions';
import { MAX_IMAGE_PROMPT_CHARS, MAX_MEDIA_INSTRUCTION_CHARS } from '$lib/limits';

export const MEDIA_KINDS = ['image'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

const newId = () => crypto.randomUUID();

export const MessageSchema = z.strictObject({
	id: z.string().default(newId),
	role: z.enum(['user', 'assistant']),
	content: z.string().max(MAX_TEXT_INPUT_CHARS),
	translation_ru: z.string().nullable().default(null),
	kind: z.literal('branch').nullable().default(null)
});
export type Message = z.infer<typeof MessageSchema>;

export function newMessage(input: {
	role: 'user' | 'assistant';
	content: string;
	translation_ru?: string | null;
	kind?: 'branch' | null;
}): Message {
	return {
		id: newId(),
		role: input.role,
		content: input.content,
		translation_ru: input.translation_ru ?? null,
		kind: input.kind ?? null
	};
}

export const SummaryCheckpointSchema = z.strictObject({
	id: z.string().default(newId),
	created_at: z.string().default(''),
	previous_narrator_start: z.number().int().default(0),
	branch_message_id: z.string()
});
export type SummaryCheckpoint = z.infer<typeof SummaryCheckpointSchema>;

export const MediaRecordSchema = z.strictObject({
	id: z.string().default(newId),
	message_id: z.string(),
	kind: z.enum(MEDIA_KINDS),
	file: z.string(),
	/** Full prompt sent to the provider, including the style suffix. */
	source_text: z.string().default(''),
	/**
	 * Editable scene prompt without the style suffix. Optional so saves made
	 * before image regeneration still load; those fall back to source_text.
	 */
	prompt: z.string().max(MAX_IMAGE_PROMPT_CHARS).optional(),
	created_at: z.string().default('')
});
export type MediaRecord = z.infer<typeof MediaRecordSchema>;

export const ChatRequestSchema = z.strictObject({
	content: z.string().max(MAX_TEXT_INPUT_CHARS)
});

export const TextRequestSchema = z.strictObject({
	text: z.string().max(MAX_TEXT_INPUT_CHARS)
});

export const MessageUpdateSchema = z.strictObject({
	content: z.string().max(MAX_TEXT_INPUT_CHARS),
	message_id: z.string().nullable().optional()
});

/** Optional stable target used with legacy index routes. */
export const MessageTargetSchema = z.strictObject({
	message_id: z.string().nullable().optional()
});

export const TranslationUpdateSchema = z.strictObject({
	translation: z.string(),
	message_id: z.string().nullable().optional()
});

export const MediaPrepareRequestSchema = z.strictObject({
	kind: z.enum(MEDIA_KINDS),
	instruction: z.string().max(MAX_MEDIA_INSTRUCTION_CHARS).default(''),
	message_id: z.string().nullable().optional()
});

export const MediaGenerateRequestSchema = z.strictObject({
	kind: z.enum(MEDIA_KINDS),
	text: z.string().max(MAX_IMAGE_PROMPT_CHARS),
	image_style: z.enum(IMAGE_STYLES).optional(),
	message_id: z.string().nullable().optional()
});

export const SettingsUpdateRequestSchema = z.strictObject({
	narrator_parameters: NarratorParametersInputSchema.optional(),
	translation_language: z.enum(TRANSLATION_LANGUAGES).optional(),
	image_style: z.enum(IMAGE_STYLES).optional(),
	text_model: z.string().optional(),
	image_model: z.string().optional(),
	api_key: z.string().nullable().optional(),
	clear_api_key: z.boolean().default(false)
});

/** Player text is stored verbatim, so the limit counts exactly what was typed. */
export const WorldDescriptionSchema = z.string().max(MAX_WORLD_DESCRIPTION_CHARS);
export const CharacterDescriptionSchema = z.string().max(MAX_CHARACTER_DESCRIPTION_CHARS)
	.refine((value) => value.trim().length > 0, 'Character must not be empty');

/** The only supported portable format: history plus the editable character and world. */
export const GameExportSchema = z.strictObject({
	version: z.literal(2),
	messages: z.array(MessageSchema.extend({ id: z.string().min(1) })),
	narrator_start: z.number().int(),
	summary_checkpoints: z.array(SummaryCheckpointSchema.extend({ id: z.string().min(1) })),
	last_narrator_prompt_tokens: z.number().int().nullable(),
	player_character_description: CharacterDescriptionSchema,
	world_description: WorldDescriptionSchema
});
export type GameExport = z.infer<typeof GameExportSchema>;

export interface StateResponse {
	messages: Message[];
	media: MediaRecord[];
	can_undo_summary: boolean;
	last_narrator_prompt_tokens: number | null;
	recovery_message: string | null;
}
