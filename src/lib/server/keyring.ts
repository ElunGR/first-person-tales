/**
 * Venice API key.
 *
 * Three stores, chosen at runtime:
 *
 * - Desktop build: Electron `safeStorage` adapter installed by the main process
 *   on globalThis; the ciphertext is data/key.bin inside the game folder.
 * - Running from source (`npm start`, `npm run dev`): the OS credential store
 *   through @napi-rs/keyring, under the 2.x service name "First Person Tales".
 *   This is a development convenience, so the key survives restarts without a
 *   console prompt; the 1.x entry ("RPG Engine") is deliberately not read.
 *   Enabled only when RPG_SOURCE_KEYRING=1, which the source launchers set; the
 *   native module is a devDependency and is never loaded by the packaged app.
 * - Everywhere else, or when the OS store is unavailable: no store, and the key
 *   must come from VENICE_API_KEY.
 *
 * Tests inject an in-memory store and must never reach the real one.
 * VENICE_API_KEY always wins and is intentionally read-only.
 */
import { createRequire } from 'node:module';

export const SOURCE_KEYRING_SERVICE = 'First Person Tales';const KEYRING_ACCOUNT = 'venice';
const ENVIRONMENT_KEY = 'VENICE_API_KEY';
const SOURCE_KEYRING_ENABLED = 'RPG_SOURCE_KEYRING';

export type KeySource =
	| 'environment'
	| 'keychain'
	| 'absent'
	| 'storage_unavailable'
	| 'key_unreadable'
	| 'settings_corrupt';

/** Where a saved key lives; the UI uses it to show an accurate message. */
export type KeyStorage = 'file' | 'credential_manager' | 'environment' | null;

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

/** Small backend contract used by the adapters and isolated tests. */
export interface CredentialStore {
	getPassword(account: string): Promise<string | null>;
	setPassword(account: string, password: string): Promise<void>;
	deletePassword(account: string): Promise<boolean>;
}

interface DesktopGlobal {
	__RPG_KEY_STORE__?: CredentialStore;
}

/**
 * No usable store leaves this in place, so every operation reports
 * storage_unavailable instead of silently keeping a key in memory.
 */
const unavailableStore: CredentialStore = {
	async getPassword() {
		throw new CredentialStoreError();
	},
	async setPassword() {
		throw new CredentialStoreError();
	},
	async deletePassword() {
		throw new CredentialStoreError();
	}
};

const UNSET = Symbol('credential store unset');
let testOverride: CredentialStore | typeof UNSET = UNSET;
let sourceStorePromise: Promise<CredentialStore | null> | null = null;

/** Test hook: inject an in-memory or intentionally broken backend. */
export function setCredentialStoreForTests(store: CredentialStore | undefined): void {
	testOverride = store === undefined ? UNSET : store;
}

function desktopStore(): CredentialStore | null {
	return (globalThis as DesktopGlobal).__RPG_KEY_STORE__ ?? null;
}

/**
 * The source-mode store is loaded lazily with createRequire: the native module
 * is a devDependency and is never present in the packaged app, and adapter-node
 * must not try to bundle its .node binary. A missing native library degrades to
 * "storage unavailable", never to a crash.
 */
function sourceStore(): Promise<CredentialStore | null> {
	if (sourceStorePromise) return sourceStorePromise;
	sourceStorePromise = (async () => {
		if (typeof process.versions.electron === 'string') return null;
		if (process.env[SOURCE_KEYRING_ENABLED] !== '1') return null;
		try {
			const require = createRequire(import.meta.url);
			const { AsyncEntry } = require('@napi-rs/keyring') as {
				AsyncEntry: new (service: string, account: string) => {
					getPassword(): Promise<string | null>;
					setPassword(password: string): Promise<void>;
					deleteCredential(): Promise<boolean>;
				};
			};
			return {
				async getPassword(account) {
					return (await new AsyncEntry(SOURCE_KEYRING_SERVICE, account).getPassword()) ?? null;
				},
				async setPassword(account, password) {
					await new AsyncEntry(SOURCE_KEYRING_SERVICE, account).setPassword(password);
				},
				async deletePassword(account) {
					return await new AsyncEntry(SOURCE_KEYRING_SERVICE, account).deleteCredential();
				}
			};
		} catch {
			return null;
		}
	})();
	return sourceStorePromise;
}

async function activeStore(): Promise<CredentialStore> {
	if (testOverride !== UNSET) return testOverride as CredentialStore;
	const desktop = desktopStore();
	if (desktop) return desktop;
	return (await sourceStore()) ?? unavailableStore;
}

function environmentApiKey(): string {
	return (process.env[ENVIRONMENT_KEY] ?? '').trim();
}

function isUnreadable(err: unknown): boolean {
	return err instanceof Error && err.name === 'CredentialUnreadableError';
}

/** Where the key would live; null when no store and no environment key. */
export async function keyStorageKind(): Promise<KeyStorage> {
	if (environmentApiKey()) return 'environment';
	if (testOverride !== UNSET) return 'credential_manager';
	if (desktopStore()) return 'file';
	return (await sourceStore()) ? 'credential_manager' : null;
}

export async function getApiKey(): Promise<string> {
	const fromEnvironment = environmentApiKey();
	if (fromEnvironment) return fromEnvironment;
	try {
		return ((await (await activeStore()).getPassword(KEYRING_ACCOUNT)) ?? '').trim();
	} catch {
		return '';
	}
}

export async function getApiKeyStatus(): Promise<KeySource> {
	if (environmentApiKey()) return 'environment';
	try {
		return (await (await activeStore()).getPassword(KEYRING_ACCOUNT))?.trim() ? 'keychain' : 'absent';
	} catch (err) {
		return isUnreadable(err) ? 'key_unreadable' : 'storage_unavailable';
	}
}

export async function setApiKey(value: string): Promise<boolean> {
	if (environmentApiKey()) throw new EnvironmentCredentialError();
	const cleaned = value.trim();
	if (!cleaned) return false;
	try {
		await (await activeStore()).setPassword(KEYRING_ACCOUNT, cleaned);
	} catch (exc) {
		if (exc instanceof CredentialStoreError) throw exc;
		throw new CredentialStoreError('Could not store the API key');
	}
	return true;
}

export async function deleteApiKey(): Promise<boolean> {
	if (environmentApiKey()) throw new EnvironmentCredentialError();
	try {
		return await (await activeStore()).deletePassword(KEYRING_ACCOUNT);
	} catch (exc) {
		if (exc instanceof CredentialStoreError) throw exc;
		throw new CredentialStoreError('Could not delete the API key');
	}
}
