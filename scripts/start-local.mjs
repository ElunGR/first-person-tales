import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The application is intentionally local-only. Do not inherit a HOST value
// that could expose the unauthenticated single-user server to the network.
process.env.HOST = '127.0.0.1';
// Source runs may use the OS credential store (dev-only keyring); the packaged
// desktop app uses data/key.bin instead and never sets this flag.
process.env.RPG_SOURCE_KEYRING ??= '1';
// adapter-node otherwise assumes HTTPS when constructing event.url.origin,
// which would reject the HTTP Origin sent by the local browser.
process.env.ORIGIN ??= `http://127.0.0.1:${process.env.PORT ?? '3000'}`;
// Keep adapter-node's pre-route cap aligned with the application's 4 MiB import cap.
process.env.BODY_SIZE_LIMIT = '4M';

const serverEntry = new URL('../build/index.js', import.meta.url);

if (!existsSync(serverEntry)) {
	console.log('Preparing First Person Tales for first launch...');

	const viteCli = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url));
	const build = spawnSync(process.execPath, [viteCli, 'build'], {
		cwd: fileURLToPath(new URL('..', import.meta.url)),
		stdio: 'inherit',
		env: process.env
	});

	if (build.error) {
		console.error(`Could not prepare First Person Tales: ${build.error.message}`);
		process.exit(1);
	}

	if (build.status !== 0) process.exit(build.status ?? 1);
}

await import(serverEntry.href);
