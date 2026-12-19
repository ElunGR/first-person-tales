/** Image regeneration: current settings, in-place replacement, rollback and races. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setApiKey } from '../src/lib/server/keyring';
import { pendingMediaFiles } from '../src/lib/server/mediaIo';
import { newMessage } from '../src/lib/server/models';
import { imagesDir } from '../src/lib/server/paths';
import { clearModelCapabilitiesForTests } from '../src/lib/server/providerApi';
import { cancelOperation, resetOperationsForTests } from '../src/lib/server/operations';
import { getSession, Session, setSession } from '../src/lib/server/session';
import { defaultSettings, loadSettings, resetSettingsStateForTests, saveSettings } from '../src/lib/server/settings';
import type { ImageStyle } from '../src/lib/imageStyles';
import { useTempDataDir, useTempPromptRoot } from './helpers';

useTempDataDir();
useTempPromptRoot();

const PNG = (label: string): Buffer => Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	Buffer.from(label)
]);

function settingsWith(imageModel: string, imageStyle: ImageStyle): void {
	const settings = defaultSettings();
	settings.image_model = imageModel;
	settings.image_style = imageStyle;
	saveSettings(settings);
}

function catalog(): Response {
	const row = (id: string) => ({
		id,
		model_spec: { type: 'image', constraints: {} }
	});
	return Response.json({ data: [row('image-one'), row('image-two')] });
}

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

interface ImageCall {
	model: string;
	prompt: string;
}

/** Stub only Venice HTTP; the real image module, files and session are used. */
function stubProvider(bytesFor: (call: number) => Buffer = (n) => PNG(`generated-${n}`)) {
	const calls: ImageCall[] = [];
	const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
		const pathname = new URL(String(url)).pathname;
		if (pathname.endsWith('/models')) return catalog();
		if (!pathname.endsWith('/image/generate')) throw new Error(`Unexpected provider endpoint: ${pathname}`);
		calls.push(JSON.parse(String(init?.body)) as ImageCall);
		return Response.json({ images: [bytesFor(calls.length).toString('base64')] });
	});
	vi.stubGlobal('fetch', fetchMock);
	return { calls, fetchMock };
}

function bareImage(session: Session, file = 'old.png', full = 'A quiet harbour\n\nStyle: anime'): void {
	const message = session.messages[0];
	session.addMedia({ messageId: message.id, kind: 'image', file, sourceText: full });
	fs.writeFileSync(path.join(imagesDir(), file), PNG('old-image'));
}

function regenerateRequest(mediaId: string, body: unknown = {}): Request {
	return new Request(`http://localhost/media/${mediaId}/regenerate`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body)
	});
}

beforeEach(async () => {
	await setApiKey('test-key');
	settingsWith('image-one', 'anime');
});

afterEach(() => {
	resetOperationsForTests();
	clearModelCapabilitiesForTests();
	resetSettingsStateForTests();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('image regeneration route', () => {
	it('uses the saved scene prompt with the current model and style, replacing the attachment in place', async () => {
		const message = newMessage({ role: 'assistant', content: 'A quiet harbour.' });
		const session = new Session({ messages: [message] });
		setSession(session);
		session.save();
		const provider = stubProvider();
		const { POST: generate } = await import('../src/routes/messages/[index]/media/+server');
		const original = await generate({
			params: { index: '0' },
			request: new Request('http://localhost/messages/0/media', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					kind: 'image',
					text: 'A quiet harbour',
					image_style: 'anime',
					message_id: message.id
				})
			})
		} as never);
		expect(original.status).toBe(200);
		const before = session.media[0];
		expect(before.source_text).toBe('A quiet harbour\n\nStyle: anime');
		expect(before.prompt).toBe('A quiet harbour');
		expect(provider.calls[0]).toMatchObject({ model: 'image-one', prompt: 'A quiet harbour\n\nStyle: anime' });
		const oldFile = before.file;

		settingsWith('image-two', 'watercolor');
		const { POST } = await import('../src/routes/media/[mediaId]/regenerate/+server');
		const response = await POST({
			params: { mediaId: before.id },
			request: regenerateRequest(before.id, { message_id: message.id })
		} as never);

		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.media).toHaveLength(1);
		expect(data.media[0]).toMatchObject({
			id: before.id,
			message_id: message.id,
			kind: 'image',
			source_text: 'A quiet harbour\n\nStyle: watercolor',
			prompt: 'A quiet harbour'
		});
		expect(data.media[0].file).not.toBe(oldFile);
		expect(provider.calls).toHaveLength(2);
		expect(provider.calls[1]).toMatchObject({
			model: 'image-two',
			prompt: 'A quiet harbour\n\nStyle: watercolor'
		});
		expect(provider.calls[1]!.prompt).not.toContain('anime');
		expect(fs.readFileSync(path.join(imagesDir(), data.media[0].file))).toEqual(PNG('generated-2'));
		expect(fs.existsSync(path.join(imagesDir(), oldFile))).toBe(false);
		expect(fs.readdirSync(imagesDir())).toEqual([data.media[0].file]);
		expect(pendingMediaFiles.size).toBe(0);
		expect(Session.load()!.media).toEqual(data.media);
	});

	it('applies a none style without a suffix and reuses an old record by stripping its style suffix', async () => {
		const message = newMessage({ role: 'assistant', content: 'A harbour at night.' });
		const session = new Session({ messages: [message] });
		setSession(session);
		bareImage(session); // no prompt field: a record saved before this feature
		settingsWith('image-one', 'none');
		const provider = stubProvider();
		const { POST } = await import('../src/routes/media/[mediaId]/regenerate/+server');

		const response = await POST({
			params: { mediaId: session.media[0].id },
			request: regenerateRequest(session.media[0].id)
		} as never);

		expect(response.status).toBe(200);
		const data = await response.json();
		expect(provider.calls[0]).toMatchObject({ model: 'image-one', prompt: 'A quiet harbour' });
		expect(data.media[0]).toMatchObject({
			source_text: 'A quiet harbour',
			prompt: 'A quiet harbour'
		});
		expect(session.media[0].file).not.toBe('old.png');
		expect(Session.load()!.media[0].prompt).toBe('A quiet harbour');
	});

	it('requires an existing image with a saved prompt and never calls the provider otherwise', async () => {
		const message = newMessage({ role: 'assistant', content: 'A scene.' });
		const session = new Session({ messages: [message] });
		setSession(session);
		session.addMedia({ messageId: message.id, kind: 'image', file: 'blank.png', sourceText: '' });
		fs.writeFileSync(path.join(imagesDir(), 'blank.png'), PNG('blank'));
		const provider = stubProvider();
		const { POST } = await import('../src/routes/media/[mediaId]/regenerate/+server');

		const blank = await POST({
			params: { mediaId: session.media[0].id },
			request: regenerateRequest(session.media[0].id)
		} as never);
		expect(blank.status).toBe(400);
		expect(await blank.json()).toEqual({ detail: 'this image has no saved prompt to regenerate from' });

		const missing = await POST({
			params: { mediaId: 'missing-id' },
			request: regenerateRequest('missing-id')
		} as never);
		expect(missing.status).toBe(404);
		expect(await missing.json()).toEqual({ detail: 'media not found' });

		const stale = await POST({
			params: { mediaId: session.media[0].id },
			request: regenerateRequest(session.media[0].id, { message_id: 'another-message' })
		} as never);
		expect(stale.status).toBe(409);
		expect(provider.fetchMock).not.toHaveBeenCalled();
		expect(session.media[0].file).toBe('blank.png');
	});

	it('leaves the old image and record untouched when the provider rejects the regeneration', async () => {
		const message = newMessage({ role: 'assistant', content: 'A scene.' });
		const session = new Session({ messages: [message] });
		setSession(session);
		session.addMedia({
			messageId: message.id,
			kind: 'image',
			file: 'old.png',
			sourceText: 'A scene\n\nStyle: anime',
			prompt: 'A scene'
		});
		fs.writeFileSync(path.join(imagesDir(), 'old.png'), PNG('old-image'));
		const before = session.toDict();
		let generateCalls = 0;
		vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
			const pathname = new URL(String(url)).pathname;
			if (pathname.endsWith('/models')) return catalog();
			generateCalls += 1;
			return Response.json({ error: 'provider failure' }, { status: 500 });
		}));
		const { POST } = await import('../src/routes/media/[mediaId]/regenerate/+server');

		const response = await POST({
			params: { mediaId: session.media[0].id },
			request: regenerateRequest(session.media[0].id)
		} as never);

		expect(response.status).toBe(502);
		expect((await response.json()).detail).toMatch(/HTTP 500/);
		expect(generateCalls).toBe(1);
		expect(session.toDict()).toEqual(before);
		expect(fs.readdirSync(imagesDir())).toEqual(['old.png']);
		expect(fs.readFileSync(path.join(imagesDir(), 'old.png'))).toEqual(PNG('old-image'));
		expect(pendingMediaFiles.size).toBe(0);
	});

	it('rolls the record back and deletes the new file when saving fails', async () => {
		const message = newMessage({ role: 'assistant', content: 'A scene.' });
		const session = new Session({ messages: [message] });
		setSession(session);
		session.addMedia({
			messageId: message.id,
			kind: 'image',
			file: 'old.png',
			sourceText: 'A scene\n\nStyle: anime',
			prompt: 'A scene'
		});
		fs.writeFileSync(path.join(imagesDir(), 'old.png'), PNG('old-image'));
		const before = session.toDict();
		const beforeCreatedAt = session.media[0].created_at;
		stubProvider();
		vi.spyOn(session, 'save').mockImplementation(() => {
			throw new Error('disk full');
		});
		const { POST } = await import('../src/routes/media/[mediaId]/regenerate/+server');

		await expect(POST({
			params: { mediaId: session.media[0].id },
			request: regenerateRequest(session.media[0].id)
		} as never)).rejects.toThrow('disk full');

		expect(session.toDict()).toEqual(before);
		expect(session.media[0].created_at).toBe(beforeCreatedAt);
		expect(fs.readdirSync(imagesDir())).toEqual(['old.png']);
		expect(fs.readFileSync(path.join(imagesDir(), 'old.png'))).toEqual(PNG('old-image'));
		expect(pendingMediaFiles.size).toBe(0);
	});

	it('returns 409 and removes the new file when the game changes during generation', async () => {
		const message = newMessage({ role: 'assistant', content: 'A scene.' });
		const session = new Session({ messages: [message] });
		setSession(session);
		session.addMedia({
			messageId: message.id,
			kind: 'image',
			file: 'old.png',
			sourceText: 'A scene\n\nStyle: anime',
			prompt: 'A scene'
		});
		fs.writeFileSync(path.join(imagesDir(), 'old.png'), PNG('old-image'));
		const started = deferred();
		const finish = deferred();
		vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
			const pathname = new URL(String(url)).pathname;
			if (pathname.endsWith('/models')) return catalog();
			started.resolve();
			await finish.promise;
			return Response.json({ images: [PNG('new-image').toString('base64')] });
		}));
		const { POST } = await import('../src/routes/media/[mediaId]/regenerate/+server');
		const pending = POST({
			params: { mediaId: session.media[0].id },
			request: regenerateRequest(session.media[0].id)
		} as never);
		try {
			await started.promise;
			setSession(new Session());
		} finally {
			finish.resolve();
		}
		const response = await pending;

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ detail: 'game changed during generation' });
		expect(getSession().media).toEqual([]);
		expect(fs.readdirSync(imagesDir())).toEqual(['old.png']);
		expect(pendingMediaFiles.size).toBe(0);
	});

	it('returns 409 and removes the new file when the image is deleted during generation', async () => {
		const message = newMessage({ role: 'assistant', content: 'A scene.' });
		const session = new Session({ messages: [message] });
		setSession(session);
		session.addMedia({
			messageId: message.id,
			kind: 'image',
			file: 'old.png',
			sourceText: 'A scene\n\nStyle: anime',
			prompt: 'A scene'
		});
		fs.writeFileSync(path.join(imagesDir(), 'old.png'), PNG('old-image'));
		const mediaId = session.media[0].id;
		const started = deferred();
		const finish = deferred();
		vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
			const pathname = new URL(String(url)).pathname;
			if (pathname.endsWith('/models')) return catalog();
			started.resolve();
			await finish.promise;
			return Response.json({ images: [PNG('new-image').toString('base64')] });
		}));
		const { POST } = await import('../src/routes/media/[mediaId]/regenerate/+server');
		const pending = POST({
			params: { mediaId },
			request: regenerateRequest(mediaId)
		} as never);
		try {
			await started.promise;
			session.deleteMedia(mediaId);
		} finally {
			finish.resolve();
		}
		const response = await pending;

		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ detail: 'image changed during generation' });
		expect(session.media).toEqual([]);
		expect(fs.readdirSync(imagesDir())).toEqual([]);
		expect(pendingMediaFiles.size).toBe(0);
	});

	it('cancels the request and removes the new file without touching the old image', async () => {
		const message = newMessage({ role: 'assistant', content: 'A scene.' });
		const session = new Session({ messages: [message] });
		setSession(session);
		session.addMedia({
			messageId: message.id,
			kind: 'image',
			file: 'old.png',
			sourceText: 'A scene\n\nStyle: anime',
			prompt: 'A scene'
		});
		fs.writeFileSync(path.join(imagesDir(), 'old.png'), PNG('old-image'));
		const before = session.toDict();
		const started = deferred();
		vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			const pathname = new URL(String(url)).pathname;
			if (pathname.endsWith('/models')) return catalog();
			started.resolve();
			return new Promise<Response>((_, reject) => {
				init?.signal?.addEventListener('abort', () => {
					const error = new Error('The operation was aborted.');
					error.name = 'AbortError';
					reject(error);
				}, { once: true });
			});
		}));
		const { POST } = await import('../src/routes/media/[mediaId]/regenerate/+server');
		const request = new Request(`http://localhost/media/${session.media[0].id}/regenerate`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'X-Operation-ID': 'regenerate-operation' },
			body: '{}'
		});
		const pending = POST({ params: { mediaId: session.media[0].id }, request } as never);
		await started.promise;
		expect(cancelOperation('regenerate-operation')).toBe(true);
		const response = await pending;

		expect(response.status).toBe(499);
		expect(await response.json()).toEqual({ detail: 'operation cancelled' });
		expect(session.toDict()).toEqual(before);
		expect(fs.readdirSync(imagesDir())).toEqual(['old.png']);
		expect(pendingMediaFiles.size).toBe(0);
	});
});
