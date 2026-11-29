/** Zod schemas for narrator parameters; server-only, kept out of the browser bundle. */
import { z } from 'zod';
import {
	MAX_NARRATOR_PARAMETERS,
	MAX_PARAMETER_STRING_CHARS,
	describeParameterProblem,
	normalizeParameterName,
	normalizeParameterValue,
	type NarratorParameters
} from '$lib/narratorParameters';

function buildNarratorParametersSchema(valueSchema: z.ZodTypeAny) {
	return z
		.record(z.string(), valueSchema)
		.superRefine((value, ctx) => {
			const entries = Object.entries(value);
			if (entries.length > MAX_NARRATOR_PARAMETERS) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message: `at most ${MAX_NARRATOR_PARAMETERS} narrator parameters are supported`
				});
			}
			for (const [name, item] of entries) {
				const problem = describeParameterProblem(name, item);
				if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
			}
		})
		.transform((value) => {
			const cleaned: NarratorParameters = {};
			for (const [name, item] of Object.entries(value)) {
				const normalized = normalizeParameterName(name);
				const parsed = normalizeParameterValue(item);
				if (normalized && parsed !== null) cleaned[normalized] = parsed;
			}
			return cleaned;
		});
}

/** Strict form used by the persisted file and the settings route. */
export const NarratorParametersSchema = buildNarratorParametersSchema(z.unknown());

/**
 * Input shape for the settings request. The transform of a superRefine is not
 * applied until the value parses, so the route receives fully normalized data
 * or a validation error that names the offending parameter.
 */
export const NarratorParametersInputSchema = buildNarratorParametersSchema(
	z.union([
		z.number(),
		z.boolean(),
		z.string().max(MAX_PARAMETER_STRING_CHARS),
		z.array(z.number()),
		z.array(z.string().max(MAX_PARAMETER_STRING_CHARS))
	])
);
