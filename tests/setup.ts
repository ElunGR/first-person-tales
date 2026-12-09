/** Every test gets private credentials; native OS credentials are off limits. */
import { afterEach, beforeEach, vi } from 'vitest';
import { setCredentialStoreForTests } from '../src/lib/server/keyring';

// The source-mode keyring is enabled by the dev launchers only. Tests never set
// the flag, and every test also gets an in-memory store below, so a forgotten
// override cannot reach the real keychain.
const sourceKeyring = 'RPG_SOURCE_KEYRING';

beforeEach(() => {
	const passwords = new Map<string, string>();
	setCredentialStoreForTests({
		getPassword: async (account) => passwords.get(account) ?? null,
		setPassword: async (account, password) => { passwords.set(account, password); },
		deletePassword: async (account) => passwords.delete(account)
	});
	// A developer's environment key must not leak into mocked provider requests.
	vi.stubEnv('VENICE_API_KEY', '');
	// Keep the dev-only OS keyring off even if the shell exported the flag.
	vi.stubEnv(sourceKeyring, '');
});

afterEach(() => {
	setCredentialStoreForTests(undefined);
	vi.unstubAllEnvs();
});
