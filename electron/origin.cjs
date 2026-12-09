/**
 * The local origin the server must report, and the startup check that keeps
 * SvelteKit's Origin protection honest (docs/desktop-v2.md, sections 18-19).
 *
 * adapter-node derives event.url.origin from ORIGIN; if ORIGIN were missing or
 * different, hooks.server.ts would compare the request Origin with whatever the
 * request itself claims, which weakens the check to nothing.
 */
'use strict';

/** @param {number} port */
function expectedOrigin(port) {
	return `http://127.0.0.1:${port}`;
}

/**
 * @param {number} port
 * @param {string | undefined} actual
 * @returns {string}
 */
function assertLocalOrigin(port, actual) {
	const expected = expectedOrigin(port);
	if (actual !== expected) {
		throw new Error(`ORIGIN ${String(actual)} does not match the listening port ${port}`);
	}
	return expected;
}

module.exports = { expectedOrigin, assertLocalOrigin };
