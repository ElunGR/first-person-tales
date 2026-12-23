import { json } from '@sveltejs/kit';
import { stateResponse } from '$lib/server/api';
import { apiHandler } from '$lib/server/api';
import { resummary } from '$lib/server/game';
import { runLlmOperation } from '$lib/server/llmOperation';
import { sessionLock } from '$lib/server/mutex';
import { getSession } from '$lib/server/session';

export const POST = apiHandler(async ({ request }) => {
	const state = await runLlmOperation(request, (llm, signal) =>
		sessionLock.runExclusive(async () => {
			await resummary(getSession(), llm, { signal });
			return stateResponse();
		})
	);
	return json(state);
});
