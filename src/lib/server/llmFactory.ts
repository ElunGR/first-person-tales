/** Per-request LLM client factory. */
import { getApiKey } from './keyring';
import { LLMClient } from './llm';
import { loadSettings } from './settings';
import { VENICE_API_BASE } from './config';

export async function makeLlmClient(): Promise<LLMClient> {
	const settings = loadSettings();
	const apiKey = await getApiKey();
	return new LLMClient({
		apiServer: VENICE_API_BASE,
		apiKey,
		model: settings.text_model
	});
}
