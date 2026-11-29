/** Per-request LLM client factory. */
import { getApiKey } from './keyring';
import { LLMClient } from './llm';
import { cachedModelCapabilities } from './providerApi';
import { loadSettings } from './settings';
import { VENICE_API_BASE } from './config';

export async function makeLlmClient(): Promise<LLMClient> {
	const settings = loadSettings();
	const apiKey = await getApiKey();
	const capabilities = cachedModelCapabilities(settings, 'text');
	const options = Array.isArray(capabilities['reasoning_effort_options'])
		? (capabilities['reasoning_effort_options'] as string[])
		: [];
	return new LLMClient({
		apiServer: VENICE_API_BASE,
		apiKey,
		model: settings.text_model,
		supportsReasoningEffort: capabilities['supports_reasoning_effort'] === true,
		reasoningEffortOptions: options
	});
}
