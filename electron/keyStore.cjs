/**
 * API key storage for the desktop build.
 *
 * The key is encrypted with Electron safeStorage (Windows DPAPI, macOS
 * Keychain, Linux Secret Service) and the ciphertext is written to
 * data/key.bin, so deleting the game folder also deletes the key.
 *
 * The server never sees Electron: this store is published as a plain object
 * on globalThis (see src/lib/server/keyring.ts). Errors are passed by name:
 * "CredentialStoreError" for an unavailable store, "CredentialUnreadableError"
 * when a key.bin from another computer or Windows account cannot be decrypted.
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const STORE_ERROR = 'CredentialStoreError';
const UNREADABLE_ERROR = 'CredentialUnreadableError';

function failure(name, message, cause) {
	const error = new Error(message);
	error.name = name;
	if (cause !== undefined) error.cause = cause;
	return error;
}

function writeAtomic(target, data) {
	fs.mkdirSync(path.dirname(target), { recursive: true });
	const temporary = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	const fd = fs.openSync(temporary, 'wx', 0o600);
	try {
		let offset = 0;
		while (offset < data.length) {
			const written = fs.writeSync(fd, data, offset, data.length - offset, null);
			if (!Number.isInteger(written) || written <= 0) {
				throw new Error('Could not write the complete key file');
			}
			offset += written;
		}
		fs.fsyncSync(fd);
	} catch (error) {
		try {
			fs.closeSync(fd);
		} catch {
			// Already closed.
		}
		try {
			fs.unlinkSync(temporary);
		} catch {
			// Never created.
		}
		throw error;
	}
	fs.closeSync(fd);
	try {
		fs.renameSync(temporary, target);
	} catch (error) {
		try {
			fs.unlinkSync(temporary);
		} catch {
			// Already renamed.
		}
		throw error;
	}
}

/**
 * @param {{
 *   safeStorage: { isEncryptionAvailable(): boolean, encryptStringAsync(plain: string): Promise<Buffer>,
 *     encryptString(plain: string): Buffer, decryptStringAsync(data: Buffer): Promise<{ result: string, shouldReEncrypt: boolean }>,
 *     decryptString(data: Buffer): string, getSelectedStorageBackend?(): string },
 *   filePath: string,
 *   logger: { write(message: string, extra?: unknown): void }
 * }} options
 * @returns {null | { getPassword(account: string): Promise<string | null>, setPassword(account: string, password: string): Promise<void>, deletePassword(account: string): Promise<boolean> }}
 */
function createKeyStore({ safeStorage, filePath, logger }) {
	try {
		if (!safeStorage.isEncryptionAvailable()) {
			logger.write('key storage unavailable: the OS encryption service is not available');
			return null;
		}
		if (process.platform === 'linux' && typeof safeStorage.getSelectedStorageBackend === 'function') {
			const backend = safeStorage.getSelectedStorageBackend();
			if (backend === 'basic_text') {
				// The built-in password is not protection; the player uses VENICE_API_KEY instead.
				logger.write('key storage refused: the Secret Service backend is basic_text');
				return null;
			}
		}
	} catch (error) {
		logger.write('key storage unavailable', error);
		return null;
	}

	async function encrypt(plainText) {
		if (typeof safeStorage.encryptStringAsync === 'function') {
			return await safeStorage.encryptStringAsync(plainText);
		}
		return safeStorage.encryptString(plainText);
	}

	async function decrypt(data) {
		if (typeof safeStorage.decryptStringAsync === 'function') {
			return await safeStorage.decryptStringAsync(data);
		}
		return { result: safeStorage.decryptString(data), shouldReEncrypt: false };
	}

	let loggedUnreadable = false;

	return {
		async getPassword(_account) {
			let data;
			try {
				data = await fs.promises.readFile(filePath);
			} catch (error) {
				if (error && error.code === 'ENOENT') return null;
				throw failure(STORE_ERROR, `Could not read ${path.basename(filePath)}`, error);
			}
			try {
				const decrypted = await decrypt(data);
				return decrypted.result;
			} catch (error) {
				if (!loggedUnreadable) {
					loggedUnreadable = true;
					logger.write('saved key could not be decrypted', error);
				}
				throw failure(
					UNREADABLE_ERROR,
					'The saved API key was encrypted on another computer or by another Windows account'
				);
			}
		},
		async setPassword(_account, password) {
			let encrypted;
			try {
				encrypted = await encrypt(password);
			} catch (error) {
				throw failure(STORE_ERROR, 'Could not encrypt the API key with the OS service', error);
			}
			try {
				writeAtomic(filePath, encrypted);
			} catch (error) {
				throw failure(STORE_ERROR, `Could not write ${path.basename(filePath)}`, error);
			}
		},
		async deletePassword(_account) {
			try {
				fs.unlinkSync(filePath);
				return true;
			} catch (error) {
				if (error && error.code === 'ENOENT') return false;
				throw failure(STORE_ERROR, `Could not delete ${path.basename(filePath)}`, error);
			}
		}
	};
}

module.exports = { createKeyStore };
