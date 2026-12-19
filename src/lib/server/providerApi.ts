/**
 * Provider catalog and shared Venice request handling.
 * Port of backend/provider_api.py.
 */
import { APPLICATION_USER_AGENT, VENICE_API_BASE } from './config';
import { getApiKey } from './keyring';
import type { AppSettings } from './settings';
import { isPlainObject } from './guards';

export class ProviderError extends Error {
	constructor(message: string) {
		// Provider response bodies may contain prompts, account details, or
		// other sensitive data; only retain the stable HTTP category.
		super(message.replace(/(HTTP\s+\d{3})(?::.*)$/i, '$1'));
		this.name = 'ProviderError';
	}
}

const MAX_REQUEST_ATTEMPTS = 3;
const MODEL_CAPABILITIES = new Map<string, Record<string, unknown>>();

/** Test hook. */
export function clearModelCapabilitiesForTests(): void {
	MODEL_CAPABILITIES.clear();
}

function abortError(): DOMException {
	return new DOMException('The operation was aborted', 'AbortError');
}

/** Backoff that still responds to the explicit Stop action. */
function sleep(seconds: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(abortError());
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, seconds * 1000);
		const onAbort = () => {
			clearTimeout(timer);
			reject(abortError());
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

/** Use Venice's rate-limit reset when supplied, otherwise back off. */
function retryDelay(headers: Headers, attempt: number): number {
	const retryAfter = headers.get('Retry-After');
	if (retryAfter) {
		let delay = Number(retryAfter);
		if (!Number.isFinite(delay)) delay = 0;
		if (delay >= 0) return Math.min(delay, 30.0);
	}
	const reset = headers.get('x-ratelimit-reset-requests');
	if (reset) {
		let delay = Number(reset) - Date.now() / 1000;
		if (!Number.isFinite(delay)) delay = 0;
		if (delay >= 0) return Math.min(delay, 30.0);
	}
	return Math.min(1.0 * 2 ** attempt, 10.0);
}

/** Retry 429 always. Retry 500/503 only for safe reads, never paid POSTs. */
function mayRetryStatus(method: string, statusCode: number): boolean {
	if (statusCode === 429) return true;
	return method.toUpperCase() === 'GET' && (statusCode === 500 || statusCode === 503);
}

export interface VeniceRequestOptions {
	json?: unknown;
	headers?: Record<string, string>;
	timeoutSeconds?: number;
	signal?: AbortSignal;
}

/**
 * Retry only explicit Venice transient responses.
 *
 * A timeout or a broken connection leaves a paid request's outcome unknown.
 * It is deliberately not repeated: retrying it could create and charge for a
 * second image. The same rule applies to 500/503 on POST: the first request
 * may already have been billed.
 */
export async function veniceRequest(
	method: string,
	url: string,
	options: VeniceRequestOptions = {}
): Promise<Response> {
	for (let attempt = 0; attempt < MAX_REQUEST_ATTEMPTS; attempt++) {
		let response: Response;
		const timeoutSignal = AbortSignal.timeout((options.timeoutSeconds ?? 180) * 1000);
		const signals = options.signal ? [timeoutSignal, options.signal] : [timeoutSignal];
		try {
			response = await fetch(url, {
				method,
				headers: { ...options.headers, 'User-Agent': APPLICATION_USER_AGENT },
				body: options.json === undefined ? undefined : JSON.stringify(options.json),
				signal: AbortSignal.any(signals)
			});
		} catch (exc) {
			if (options.signal?.aborted) throw exc;
			if ((exc as Error)?.name === 'TimeoutError') {
				throw new ProviderError(
					'connection to Venice timed out; generation status is unknown and was not retried'
				);
			}
			throw new ProviderError(
				'connection to Venice was interrupted; generation status is unknown and was not retried'
			);
		}
		if (!mayRetryStatus(method, response.status) || attempt === MAX_REQUEST_ATTEMPTS - 1) {
			return response;
		}
		await sleep(retryDelay(response.headers, attempt), options.signal);
	}
	throw new Error('unreachable');
}

async function providerHeaders(): Promise<Record<string, string>> {
	const key = await getApiKey();
	if (!key) {
		throw new ProviderError('API key is not configured; open Settings and save the key');
	}
	return { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
}

/** Python `a or b` truthiness (empty arrays/strings fall through). */
function orValue(a: unknown, b: unknown): unknown {
	if (a === null || a === undefined || a === '' || a === 0 || a === false) return b;
	if (Array.isArray(a) && a.length === 0) return b;
	return a;
}

function items(payload: unknown): Record<string, unknown>[] {
	if (!isPlainObject(payload)) return [];
	const raw = orValue(payload['data'], payload['models']) ?? [];
	if (!Array.isArray(raw)) return [];
	return raw.filter((item): item is Record<string, unknown> => isPlainObject(item));
}

function constraintsOf(item: Record<string, unknown>): Record<string, unknown> {
	const spec = item['model_spec'];
	const specObj = isPlainObject(spec) ? spec : {};
	const constraints = specObj['constraints'];
	return isPlainObject(constraints) ? constraints : item;
}

function capabilitiesOf(item: Record<string, unknown>): Record<string, unknown> {
	const spec = item['model_spec'];
	if (!isPlainObject(spec)) return {};
	const capabilities = spec['capabilities'];
	return isPlainObject(capabilities) ? capabilities : {};
}

function strings(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const out: string[] = [];
	for (const item of value) {
		if (typeof item === 'string' || (typeof item === 'number' && Number.isInteger(item))) {
			out.push(String(item));
		}
	}
	return out;
}

/** Numbers only; the catalog also carries a `diem` price we do not show. */
function usdNumber(value: unknown): number | null {
	if (!isPlainObject(value)) return null;
	const price = value['usd'];
	return typeof price === 'number' && Number.isFinite(price) ? price : null;
}

/** `pricing = { input: { usd }, output: { usd }, generation: { usd }, ... }` */
function pricingOf(spec: Record<string, unknown>): Record<string, unknown> {
	const pricing = spec['pricing'];
	return isPlainObject(pricing) ? pricing : {};
}

function upscalePrice(pricing: Record<string, unknown>, factor: string): number | null {
	const upscale = pricing['upscale'];
	return isPlainObject(upscale) ? usdNumber(upscale[factor]) : null;
}

function isoString(value: unknown): string | null {
	return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Price, privacy mode and the other facts a player needs to compare models.
 * Venice reports them in the same free catalog answer, and the settings dialog
 * shows them next to the picker (`$lib/modelInfo`); nothing extra is requested.
 */
function catalogMetadata(row: Record<string, unknown>, item: Record<string, unknown>): void {
	const spec = isPlainObject(item['model_spec']) ? item['model_spec'] : {};
	const pricing = pricingOf(spec);
	const capabilities = capabilitiesOf(item);

	const input = usdNumber(pricing['input']);
	if (input !== null) row['price_input'] = input;
	const output = usdNumber(pricing['output']);
	if (output !== null) row['price_output'] = output;
	const cacheInput = usdNumber(pricing['cache_input']);
	if (cacheInput !== null) row['price_cache_input'] = cacheInput;
	const generation = usdNumber(pricing['generation']);
	if (generation !== null) row['price_generation'] = generation;
	const upscale2x = upscalePrice(pricing, '2x');
	if (upscale2x !== null) row['price_upscale_2x'] = upscale2x;

	// `anonymized` hides the account from the provider; `private` keeps no content.
	const privacy = isoString(spec['privacy']);
	if (privacy) row['privacy'] = privacy;
	if (spec['uncensored'] === true) row['uncensored'] = true;
	if (spec['betaModel'] === true) row['beta'] = true;

	const contextTokens = spec['availableContextTokens'];
	if (typeof contextTokens === 'number' && Number.isFinite(contextTokens)) {
		row['context_tokens'] = contextTokens;
	}
	const maxCompletion = spec['maxCompletionTokens'];
	if (typeof maxCompletion === 'number' && Number.isFinite(maxCompletion)) {
		row['max_completion_tokens'] = maxCompletion;
	}

	const deprecation = spec['deprecation'];
	if (isPlainObject(deprecation)) {
		const removesAt = isoString(deprecation['removesAt']) ?? isoString(deprecation['date']);
		if (removesAt) row['deprecation_date'] = removesAt;
	}

	// TEE and E2EE exist for text models only; the flag alone does not mean this
	// app can use the encrypted flow, so the dialog words it carefully.
	if (row['supports_e2ee'] === undefined && capabilities['supportsE2EE'] === true) {
		row['supports_e2ee'] = true;
	}
	if (
		row['supports_tee_attestation'] === undefined &&
		capabilities['supportsTeeAttestation'] === true
	) {
		row['supports_tee_attestation'] = true;
	}
}

export function modelRows(payload: unknown, kind: string): Record<string, unknown>[] {
	const rows: Record<string, unknown>[] = [];
	const seen = new Set<string>();
	for (const item of items(payload)) {
		const modelId = String(item['id'] || item['model'] || '').trim();
		if (!modelId || seen.has(modelId)) continue;
		seen.add(modelId);
		const constraints = constraintsOf(item);
		const row: Record<string, unknown> = { id: modelId, name: String(item['name'] || modelId) };
		if (kind === 'text') {
			const capabilities = capabilitiesOf(item);
			const supports = capabilities['supportsReasoningEffort'];
			const options = strings(
				orValue(capabilities['reasoningEffortOptions'], capabilities['reasoning_effort_options'])
			);
			if (typeof supports === 'boolean') {
				row['supports_reasoning_effort'] = supports;
			} else if (options.length > 0) {
				row['supports_reasoning_effort'] = true;
			}
			if (options.length > 0) {
				row['reasoning_effort_options'] = options;
			}
		} else if (kind === 'image') {
			row['resolutions'] = strings(constraints['resolutions']);
			row['aspect_ratios'] = strings(orValue(constraints['aspectRatios'], constraints['aspect_ratios']));
			row['default_resolution'] = String(constraints['defaultResolution'] || '');
			row['default_aspect_ratio'] = String(constraints['defaultAspectRatio'] || '');
			row['sizing_type'] = String(
				orValue(orValue(constraints['sizingType'], constraints['sizing_type']), constraints['sizing']) || ''
			);
			row['widths'] = strings(constraints['widths']);
			row['heights'] = strings(constraints['heights']);
			row['default_width'] = orValue(constraints['defaultWidth'], constraints['width']) ?? null;
			row['default_height'] = orValue(constraints['defaultHeight'], constraints['height']) ?? null;
			row['width_height_divisor'] =
				orValue(constraints['widthHeightDivisor'], constraints['width_height_divisor']) ?? null;
			const qualities = strings(
				orValue(orValue(constraints['qualityOptions'], constraints['quality_options']), constraints['qualities'])
			);
			row['qualities'] = qualities;
			row['supports_quality'] = constraints['supportsQuality'] === true || qualities.length > 0;
			row['default_quality'] = String(constraints['defaultQuality'] || '');
			row['prompt_character_limit'] = constraints['promptCharacterLimit'] ?? null;
		}
		catalogMetadata(row, item);
		rows.push(row);
		MODEL_CAPABILITIES.set(`${kind}|${modelId}`, { ...row });
	}
	return rows;
}

export interface RefreshModelsResult {
	models: Record<string, Record<string, unknown>[]>;
	errors: Record<string, string>;
}

/** Fetch independent model lists for text and image generation. */
export async function refreshModels(): Promise<RefreshModelsResult> {
	const result: Record<string, Record<string, unknown>[]> = {};
	const errors: Record<string, string> = {};
	const kinds = ['text', 'image'] as const;
	const fetched = await Promise.all(
		kinds.map((kind) => fetchModelRows(kind, modelPath(kind)))
	);
	for (const [kind, rows, error] of fetched) {
		result[kind] = rows;
		if (error) errors[kind] = error;
	}
	return { models: result, errors };
}

function modelPath(kind: string): string {
	return `/models?type=${kind}`;
}

async function fetchModelRows(
	kind: string,
	urlPath: string,
	signal?: AbortSignal
): Promise<[string, Record<string, unknown>[], string | null]> {
	try {
		const response = await veniceRequest('GET', `${VENICE_API_BASE}${urlPath}`, {
			headers: await providerHeaders(),
			timeoutSeconds: 30,
			signal
		});
		if (response.status >= 400) {
			throw new ProviderError(`model catalog request failed (HTTP ${response.status})`);
		}
		const rows = modelRows(await response.json(), kind);
		return [kind, rows, null];
	} catch (exc) {
		if (signal?.aborted) throw exc;
		return [kind, [], String((exc as Error)?.message ?? exc)];
	}
}

function selectedModelId(settings: AppSettings, kind: 'text' | 'image'): string {
	return kind === 'text' ? settings.text_model : settings.image_model;
}

/** Return the selected model row from the provider's live catalog. */
export async function selectedModelCapabilities(
	settings: AppSettings,
	kind: 'text' | 'image',
	signal?: AbortSignal
): Promise<Record<string, unknown>> {
	const modelId = selectedModelId(settings, kind);
	if (!modelId) {
		throw new ProviderError(`${kind} model is not selected`);
	}
	const [, rows, error] = await fetchModelRows(
		kind,
		modelPath(kind),
		signal
	);
	const row = rows.find((item) => item['id'] === modelId) ?? null;
	if (row === null) {
		if (error) {
			throw new ProviderError(`cannot validate ${kind} model: ${error}`);
		}
		throw new ProviderError(`selected ${kind} model is unavailable: ${modelId}`);
	}
	return row;
}

/** Return catalog capabilities cached by the latest model refresh. */
export function cachedModelCapabilities(settings: AppSettings, kind: 'text' | 'image'): Record<string, unknown> {
	const modelId = selectedModelId(settings, kind);
	if (!modelId) return {};
	return { ...(MODEL_CAPABILITIES.get(`${kind}|${modelId}`) ?? {}) };
}
