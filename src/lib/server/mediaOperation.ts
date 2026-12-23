/** Shared lifecycle for routes that generate an image and attach it afterwards. */
import fs from 'node:fs';
import path from 'node:path';
import { HttpError, isAbortError } from './http';
import { generateToFile, ImageGenError } from './imageGen';
import { unmarkMediaFilePending } from './mediaIo';
import { imagesDir } from './paths';
import { ProviderError } from './providerApi';
import { registerOperation, unregisterOperation } from './operations';

/** Generate one image and map provider or abort failures to HTTP errors. */
export async function generateImageForRoute(operationId: string | null, imagePrompt: string): Promise<string> {
	const controller = registerOperation(operationId);
	try {
		try {
			return await generateToFile(imagePrompt, { signal: controller?.signal });
		} catch (exc) {
			if (isAbortError(exc)) throw new HttpError(499, 'operation cancelled');
			if (exc instanceof ProviderError || exc instanceof ImageGenError) {
				throw new HttpError(502, exc.message);
			}
			throw exc;
		}
	} finally {
		unregisterOperation(operationId, controller);
	}
}

/** The attachment did not commit: delete the orphan; either way clear the pending mark. */
export function releaseGeneratedImage(name: string, attached: boolean): void {
	if (!attached) {
		const orphan = path.join(imagesDir(), path.basename(name));
		try {
			fs.unlinkSync(orphan);
		} catch {
			// Already gone.
		}
	}
	unmarkMediaFilePending(name);
}
