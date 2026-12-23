import { json } from '@sveltejs/kit';
import { parseBody, parseIndex, stateResponse, validateMessageTarget } from '$lib/server/api';
import { apiHandler } from '$lib/server/api';
import { sessionLock } from '$lib/server/mutex';
import { TranslationUpdateSchema } from '$lib/server/models';
import { getSession } from '$lib/server/session';

export const POST = apiHandler(async ({ params, request }) => {
	const index = parseIndex(params.index);
	const body = await parseBody(request, TranslationUpdateSchema);
	const result = await sessionLock.runExclusive(() => {
		const s = getSession();
		validateMessageTarget(s, index, body.message_id);
		const message = s.setTranslation(index, body.translation);
		// Embed fresh state so the UI skips a second full-transcript GET.
		return { message, state: stateResponse() };
	});
	return json(result);
});
