import { json } from '@sveltejs/kit';
import { parseBody, parseIndex, stateResponse, validateMessageTarget } from '$lib/server/api';
import { apiHandler } from '$lib/server/api';
import { HttpError } from '$lib/server/http';
import { sessionLock } from '$lib/server/mutex';
import { generateImageForRoute, releaseGeneratedImage } from '$lib/server/mediaOperation';
import { MediaGenerateRequestSchema } from '$lib/server/models';
import { getSession } from '$lib/server/session';
import { loadSettings } from '$lib/server/settings';
import { imagePromptWithStyle } from '$lib/imageStyles';

export const POST = apiHandler(async ({ params, request }) => {
	const targetSession = getSession();
	const index = parseIndex(params.index);
	const operationId = request.headers.get('X-Operation-ID');
	const body = await parseBody(request, MediaGenerateRequestSchema);
	const preparedText = body.text.trim();
	if (!preparedText) {
		throw new HttpError(400, 'text is required');
	}
	let messageId: string;
	await sessionLock.runExclusive(() => {
		const session = getSession();
		if (session !== targetSession) throw new HttpError(409, 'game changed before generation');
		validateMessageTarget(session, index, body.message_id);
		const message = session.messages[index];
		if (message.role !== 'assistant' || message.kind === 'branch') {
			throw new HttpError(400, 'only narrator messages can have media');
		}
		messageId = message.id;
	});
	// Use the style shown in the dialog; legacy clients fall back to saved settings.
	const imagePrompt = imagePromptWithStyle(preparedText, body.image_style ?? loadSettings().image_style);
	const name = await generateImageForRoute(operationId, imagePrompt);
	let attached = false;
	try {
		const state = await sessionLock.runExclusive(() => {
			const session = getSession();
			if (session !== targetSession!) throw new HttpError(409, 'game changed during generation');
			session.addMedia({
				messageId: messageId!,
				kind: 'image',
				file: name,
				sourceText: imagePrompt,
				prompt: preparedText
			});
			attached = true;
			return stateResponse();
		});
		return json(state);
	} finally {
		releaseGeneratedImage(name, attached);
	}
});
