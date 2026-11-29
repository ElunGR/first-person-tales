/**
 * Venice API key stored in the current user's native OS keychain.
 *
 * VENICE_API_KEY always wins and is intentionally read-only.
 * No other credential file is read or written.
 */
import { AsyncEntry } from '@napi-rs/keyring';

export const KEYRING_SERVICE = 'RPG Engine';
const KEYRING_ACCOUNT = 'venice';
const ENVIRONMENT_KEY = 'VENICE_API_KEY';

export type KeySource = 'environment' | 'keychain' | 'absent' | 'storage_unavailable' | 'settings_corrupt';

export class CredentialStoreError extends Error {
	constructor(message: string = 'System credential storage is unavailable') {
		super(message);
		this.name = 'CredentialStoreError';
	}
}

export class EnvironmentCredentialError extends CredentialStoreError {
	constructor() {
		super('The API key is provided by VENICE_API_KEY and cannot be changed in Settings');
		this.name = 'EnvironmentCredentialError';
	}
}

/** Small backend contract used by the native adapter and isolated tests. */
export interface CredentialStore {
	getPassword(account: string): Promise<string | null>;
	setPassword(account: string, password: string): Promise<void>;
	deletePassword(account: string): Promise<boolean>;
}

const nativeStore: CredentialStore = {
	async getPassword(account) {
		return (await new AsyncEntry(KEYRING_SERVICE, account).getPassword()) ?? null;
	},
	async setPassword(account, password) {
		await new AsyncEntry(KEYRING_SERVICE, account).setPassword(password);
	},
	async deletePassword(account) {
		return await new AsyncEntry(KEYRING_SERVICE, account).deleteCredential();
	}
};

const UNSET = Symbol('credential store unset');
let testOverride: CredentialStore | typeof UNSET = UNSET;

/** Test hook: inject an in-memory or intentionally broken backend. */
export function setCredentialStoreForTests(store: CredentialStore | undefined): void {
	testOverride = store === undefined ? UNSET : store;
}

function activeStore(): CredentialStore {
	return testOverride !== UNSET ? (testOverride as CredentialStore) : nativeStore;
}

function environmentApiKey(): string {
	return (process.env[ENVIRONMENT_KEY] ?? '').trim();
}

export async function getApiKey(): Promise<string> {
	const fromEnvironment = environmentApiKey();
	if (fromEnvironment) return fromEnvironment;
	try {
		return ((await activeStore().getPassword(KEYRING_ACCOUNT)) ?? '').trim();
	} catch {
		return '';
	}
}

export async function getApiKeyStatus(): Promise<KeySource> {
	if (environmentApiKey()) return 'environment';
	try {
		return (await activeStore().getPassword(KEYRING_ACCOUNT))?.trim() ? 'keychain' : 'absent';
	} catch {
		return 'storage_unavailable';
	}
}

export async function setApiKey(value: string): Promise<boolean> {
	if (environmentApiKey()) throw new EnvironmentCredentialError();
	const cleaned = value.trim();
	if (!cleaned) return false;
	try {
		await activeStore().setPassword(KEYRING_ACCOUNT, cleaned);
	} catch (exc) {
		if (exc instanceof CredentialStoreError) throw exc;
		throw new CredentialStoreError('Could not store the API key in the system keychain');
	}
	return true;
}

export async function deleteApiKey(): Promise<boolean> {
	if (environmentApiKey()) throw new EnvironmentCredentialError();
	try {
		return await activeStore().deletePassword(KEYRING_ACCOUNT);
	} catch (exc) {
		if (exc instanceof CredentialStoreError) throw exc;
		throw new CredentialStoreError('Could not delete the API key from the system keychain');
	}
}
