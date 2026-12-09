import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// The Electron main process is plain CommonJS and is not part of the SvelteKit
// build. These tests cover the pure helpers that guard startup.
const require = createRequire(import.meta.url);
const { assertLocalOrigin, expectedOrigin } = require('../electron/origin.cjs');
const { readWindowState, windowBounds } = require('../electron/windowState.cjs');
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('desktop startup helpers', () => {
	it('builds the origin from the actual port and enforces it', () => {
		expect(expectedOrigin(53143)).toBe('http://127.0.0.1:53143');
		expect(assertLocalOrigin(53143, 'http://127.0.0.1:53143')).toBe('http://127.0.0.1:53143');
		expect(() => assertLocalOrigin(53143, undefined)).toThrow(/does not match/);
		expect(() => assertLocalOrigin(53143, 'http://127.0.0.1:3000')).toThrow(/does not match/);
		expect(() => assertLocalOrigin(53143, 'http://0.0.0.0:53143')).toThrow(/does not match/);
	});

	it('reads saved window bounds and rejects malformed ones', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpg-window-state-'));
		try {
			const file = path.join(dir, 'window.json');
			expect(readWindowState(file)).toBeNull();
			fs.writeFileSync(file, JSON.stringify({ width: 1200, height: 800, x: 40, y: 50 }));
			expect(readWindowState(file)).toEqual({ width: 1200, height: 800, x: 40, y: 50 });
			fs.writeFileSync(file, JSON.stringify({ width: 100, height: 100 }));
			expect(readWindowState(file)).toBeNull();
			fs.writeFileSync(file, 'not json');
			expect(readWindowState(file)).toBeNull();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it('keeps visible bounds and centers an off-screen window', () => {
		const display = { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
		expect(windowBounds({ width: 1200, height: 800, x: 100, y: 100 }, [display], { width: 1280, height: 880 }))
			.toEqual({ width: 1200, height: 800, x: 100, y: 100 });
		expect(windowBounds({ width: 1200, height: 800, x: 5000, y: 5000 }, [display], { width: 1280, height: 880 }))
			.toEqual({ width: 1200, height: 800, x: 360, y: 120 });
		expect(windowBounds(null, [display], { width: 1280, height: 880 }))
			.toEqual({ width: 1280, height: 880, x: 320, y: 80 });
	});
});
