import { json } from '@sveltejs/kit';
import { stateResponse } from '$lib/server/api';
import { apiHandler } from '$lib/server/api';
import { sessionLock } from '$lib/server/mutex';
import { getSession } from '$lib/server/session';

export const DELETE = apiHandler(async ({ params }) => {
	const mediaId = params.mediaId ?? '';
	const state = await sessionLock.runExclusive(() => {
		getSession().deleteMedia(mediaId);
		return stateResponse();
	});
	return json(state);
});
