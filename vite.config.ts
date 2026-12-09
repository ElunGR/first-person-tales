import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vitest/config';

// `npm run dev` starts the source server, where the dev-only OS credential store
// is allowed. Tests must never touch it; the packaged app ignores this flag.
if (process.env.VITEST !== 'true') {
	process.env.RPG_SOURCE_KEYRING ??= '1';
}

export default defineConfig({
	plugins: [sveltekit()],
	server: {
		host: '127.0.0.1'
	},
	preview: {
		host: '127.0.0.1'
	},
	test: {
		include: ['tests/**/*.test.ts'],
		setupFiles: ['tests/setup.ts'],
		environment: 'node',
		testTimeout: 20000
	}
});
