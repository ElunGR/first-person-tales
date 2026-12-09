/** The desktop key adapter is injected on globalThis; no native module is involved. */
import { afterEach, describe, expect, it } from 'vitest';
import {
	CredentialStoreError,
	deleteApiKey,
	getApiKey,
	getApiKeyStatus,
	setApiKey,
	setCredentialStoreForTests
} from '../src/lib/server/keyring';

function installStore(store: {
	getPassword(account: string): Promise<string | null>;
	setPassword(account: string, password: string): Promise<void>;
	deletePassword(account: string): Promise<boolean>;
}): void {
	(globalThis as { __RPG_KEY_STORE__?: unknown }).__RPG_KEY_STORE__ = store;
}

afterEach(() => {
	setCredentialStoreForTests(undefined);
	delete (globalThis as { __RPG_KEY_STORE__?: unknown }).__RPG_KEY_STORE__;
});

describe('desktop key storage bridge', () => {
	it('reads, writes and deletes through the installed adapter', async () => {
		const passwords = new Map<string, string>();
		installStore({
			getPassword: async (account) => passwords.get(account) ?? null,
			setPassword: async (account, password) => {
				passwords.set(account, password);
			},
			deletePassword: async (account) => passwords.delete(account)
		});
		setCredentialStoreForTests(undefined);
		expect(await getApiKeyStatus()).toBe('absent');
		expect(await setApiKey('  venice-test  ')).toBe(true);
		expect(await getApiKeyStatus()).toBe('keychain');
		expect(await getApiKey()).toBe('venice-test');
		expect(await deleteApiKey()).toBe(true);
		expect(await getApiKeyStatus()).toBe('absent');
	});

	it('reports a key saved on another computer as unreadable instead of unavailable', async () => {
		installStore({
			async getPassword() {
				const error = new Error('decrypt failed');
				error.name = 'CredentialUnreadableError';
				throw error;
			},
			async setPassword() {},
			async deletePassword() {
				return false;
			}
		});
		setCredentialStoreForTests(undefined);
		expect(await getApiKeyStatus()).toBe('key_unreadable');
		expect(await getApiKey()).toBe('');
	});

	it('reports storage unavailable when no adapter is installed', async () => {
		setCredentialStoreForTests(undefined);
		expect(await getApiKeyStatus()).toBe('storage_unavailable');
		await expect(setApiKey('venice-test')).rejects.toBeInstanceOf(CredentialStoreError);
	});

	it('keeps VENICE_API_KEY read-only and wins over the adapter', async () => {
		process.env.VENICE_API_KEY = 'from-environment';
		try {
			installStore({
				getPassword: async () => 'stored',
				setPassword: async () => {},
				deletePassword: async () => true
			});
			setCredentialStoreForTests(undefined);
			expect(await getApiKeyStatus()).toBe('environment');
			expect(await getApiKey()).toBe('from-environment');
			await expect(setApiKey('new')).rejects.toMatchObject({ name: 'EnvironmentCredentialError' });
			await expect(deleteApiKey()).rejects.toMatchObject({ name: 'EnvironmentCredentialError' });
		} finally {
			delete process.env.VENICE_API_KEY;
		}
	});
});
