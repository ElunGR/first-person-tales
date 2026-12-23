import { json } from '@sveltejs/kit';
import { stateResponse } from '$lib/server/api';
import { apiHandler } from '$lib/server/api';
import { sessionLock } from '$lib/server/mutex';
import { undoResummary } from '$lib/server/game';
import { getSession } from '$lib/server/session';

export const POST = apiHandler(async () => {
	const state = await sessionLock.runExclusive(() => {
		undoResummary(getSession());
		return stateResponse();
	});
	return json(state);
});
