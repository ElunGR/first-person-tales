import { json } from '@sveltejs/kit';
import { apiHandler, parseOptionalBody, stateResponse } from '$lib/server/api';
import { HttpError } from '$lib/server/http';
import { imagePromptWithStyle, imagePromptWithoutStyle } from '$lib/imageStyles';
import { sessionLock } from '$lib/server/mutex';
import { generateImageForRoute, releaseGeneratedImage } from '$lib/server/mediaOperation';
import { MessageTargetSchema } from '$lib/server/models';
import { getSession } from '$lib/server/session';
import { loadSettings } from '$lib/server/settings';

/**
 * Replace one attached image with a fresh generation of its saved scene
 * prompt. The image model and style come from the current settings, never
 * from the request or from the superseded prompt suffix. The old record and
 * file stay intact until the new image is generated and the session is saved.
 */
export const POST = apiHandler(async ({ params, request }) => {
	const targetSession = getSession();
	const mediaId = params.mediaId ?? '';
	const body = await parseOptionalBody(request, MessageTargetSchema);
	const operationId = request.headers.get('X-Operation-ID');
	let basePrompt = '';
	await sessionLock.runExclusive(() => {
		const session = getSession();
		if (session !== targetSession) throw new HttpError(409, 'game changed before generation');
		const media = session.media.find((item) => item.id === mediaId);
		if (!media) throw new HttpError(404, 'media not found');
		if (body?.message_id != null && media.message_id !== body.message_id) {
			throw new HttpError(409, 'message changed; refresh state and retry');
		}
		const savedPrompt = (media.prompt ?? '').trim();
		basePrompt = savedPrompt || imagePromptWithoutStyle(media.source_text).trim();
		if (!basePrompt) {
			throw new HttpError(400, 'this image has no saved prompt to regenerate from');
		}
	});
	// Read settings synchronously before generateToFile reads the same settings
	// for the model, so one request uses one settings snapshot.
	const imagePrompt = imagePromptWithStyle(basePrompt, loadSettings().image_style);
	const name = await generateImageForRoute(operationId, imagePrompt);
	let replaced = false;
	try {
		const state = await sessionLock.runExclusive(() => {
			const session = getSession();
			if (session !== targetSession) throw new HttpError(409, 'game changed during generation');
			if (!session.media.some((item) => item.id === mediaId)) {
				throw new HttpError(409, 'image changed during generation');
			}
			session.replaceMedia(mediaId, {
				file: name,
				sourceText: imagePrompt,
				prompt: basePrompt
			});
			replaced = true;
			return stateResponse();
		});
		return json(state);
	} finally {
		releaseGeneratedImage(name, replaced);
	}
});
