import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { apiHandler, parseBody } from '$lib/server/api';
import { APPLICATION_VERSION, rootDir } from '$lib/server/config';
import { clearGameData, clearServiceData } from '$lib/server/dataMaintenance';
import { desktopBridge, isDesktopApp } from '$lib/server/desktop';
import { HttpError } from '$lib/server/http';
import { sessionLock } from '$lib/server/mutex';
import { dataDir } from '$lib/server/paths';

const DesktopActionSchema = z.strictObject({
	action: z.enum(['open-data-folder', 'clear-data']),
	mode: z.enum(['service', 'game']).optional()
});

export const GET = apiHandler(async () => {
	return json({
		desktop: isDesktopApp(),
		version: APPLICATION_VERSION,
		root_dir: rootDir(),
		data_dir: dataDir()
	});
});

export const POST = apiHandler(async ({ request }) => {
	const body = await parseBody(request, DesktopActionSchema);
	if (body.action === 'open-data-folder') {
		const bridge = desktopBridge();
		if (!bridge) {
			throw new HttpError(501, 'Opening the game folder is available in the desktop app only');
		}
		await bridge.openDataFolder();
		return json({ ok: true });
	}
	const mode = body.mode ?? 'service';
	// Clearing files while a turn/media write is in flight could resurrect data
	// or delete a freshly written file; serialize with every session mutation.
	const result = await sessionLock.runExclusive(() =>
		mode === 'game' ? clearGameData() : clearServiceData()
	);
	return json({ ok: true, mode, ...result });
});
