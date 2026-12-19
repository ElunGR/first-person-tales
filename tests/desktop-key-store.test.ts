/** The desktop key adapter writes ciphertext, reads it back and refuses weak storage. */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { createKeyStore } = require('../electron/keyStore.cjs');

const temporaryDirectories: string[] = [];

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

function temporaryKeyFile(): string {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rpg-key-store-'));
	temporaryDirectories.push(directory);
	return path.join(directory, 'data', 'key.bin');
}

function fakeSafeStorage() {
	return {
		isEncryptionAvailable: () => true,
		encryptString: (plain: string) => Buffer.from([...Buffer.from(plain, 'utf-8')].reverse()),
		decryptString: (data: Buffer) => Buffer.from([...data].reverse()).toString('utf-8'),
		getSelectedStorageBackend: () => 'win32_dpapi'
	};
}

describe('desktop key store', () => {
	it('writes, reads and deletes an encrypted key file', async () => {
		const filePath = temporaryKeyFile();
		const logger = { write: vi.fn() };
		const store = createKeyStore({ safeStorage: fakeSafeStorage(), filePath, logger });

		expect(store).not.toBeNull();
		expect(await store.getPassword('venice')).toBeNull();
		await store.setPassword('venice', 'secret-key');
		expect(fs.readFileSync(filePath).toString('utf-8')).not.toContain('secret-key');
		expect(await store.getPassword('venice')).toBe('secret-key');
		expect(await store.deletePassword('venice')).toBe(true);
		expect(await store.deletePassword('venice')).toBe(false);
		expect(await store.getPassword('venice')).toBeNull();
	});

	it('reports a key encrypted elsewhere as unreadable', async () => {
		const filePath = temporaryKeyFile();
		const logger = { write: vi.fn() };
		const encrypted = createKeyStore({
			safeStorage: fakeSafeStorage(),
			filePath,
			logger
		})!;
		await encrypted.setPassword('venice', 'secret-key');
		const store = createKeyStore({
			safeStorage: {
				...fakeSafeStorage(),
				decryptString: () => { throw new Error('wrong account'); }
			},
			filePath,
			logger
		})!;

		await expect(store.getPassword('venice')).rejects.toMatchObject({
			name: 'CredentialUnreadableError'
		});
		expect(logger.write).toHaveBeenCalled();
	});

	it('refuses to offer a store when the OS encryption is unavailable', () => {
		const logger = { write: vi.fn() };
		expect(
			createKeyStore({
				safeStorage: { ...fakeSafeStorage(), isEncryptionAvailable: () => false },
				filePath: temporaryKeyFile(),
				logger
			})
		).toBeNull();
		expect(logger.write).toHaveBeenCalled();
	});
});
