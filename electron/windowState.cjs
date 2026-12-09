/**
 * Remember the window size and position inside the game folder.
 *
 * A monitor can disappear between launches, so the saved bounds are checked
 * against the displays that exist now; unusable bounds are replaced by a
 * centered window on the primary display.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MIN_WIDTH = 940;
const MIN_HEIGHT = 600;
const MAX_SIDE = 12000;
const MIN_VISIBLE_WIDTH = 120;
const MIN_VISIBLE_HEIGHT = 80;

function integer(value, min, max) {
	return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
		? value
		: null;
}

/** @returns {{ width: number, height: number, x?: number, y?: number } | null} */
function readWindowState(file) {
	let parsed;
	try {
		parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== 'object') return null;
	const width = integer(parsed.width, MIN_WIDTH, MAX_SIDE);
	const height = integer(parsed.height, MIN_HEIGHT, MAX_SIDE);
	if (width === null || height === null) return null;
	const x = integer(parsed.x, -MAX_SIDE, MAX_SIDE);
	const y = integer(parsed.y, -MAX_SIDE, MAX_SIDE);
	const result = { width, height };
	if (x !== null && y !== null) {
		result.x = x;
		result.y = y;
	}
	return result;
}

function visibleOn(bounds, display) {
	const area = display.workArea ?? display.bounds;
	if (!area) return false;
	const overlapWidth =
		Math.min(area.x + area.width, bounds.x + bounds.width) - Math.max(area.x, bounds.x);
	const overlapHeight =
		Math.min(area.y + area.height, bounds.y + bounds.height) - Math.max(area.y, bounds.y);
	return overlapWidth >= MIN_VISIBLE_WIDTH && overlapHeight >= MIN_VISIBLE_HEIGHT;
}

function centered(display, fallback) {
	const area = display?.workArea ?? display?.bounds;
	const width = Math.max(MIN_WIDTH, Math.min(fallback.width, area?.width ?? fallback.width));
	const height = Math.max(MIN_HEIGHT, Math.min(fallback.height, area?.height ?? fallback.height));
	if (!area) return { width, height };
	return {
		width,
		height,
		x: Math.round(area.x + Math.max(0, (area.width - width) / 2)),
		y: Math.round(area.y + Math.max(0, (area.height - height) / 2))
	};
}

/**
 * @param {ReturnType<typeof readWindowState>} state
 * @param {Array<{ bounds: { x: number, y: number, width: number, height: number }, workArea?: object }>} displays
 * @param {{ width: number, height: number }} fallback
 */
function windowBounds(state, displays, fallback) {
	if (state && typeof state.x === 'number' && typeof state.y === 'number') {
		const candidate = { x: state.x, y: state.y, width: state.width, height: state.height };
		if (displays.some((display) => visibleOn(candidate, display))) return candidate;
	}
	const primary = displays[0];
	return centered(primary, state ?? fallback);
}

/** Best-effort atomic save; a failed save only costs the remembered geometry. */
function saveWindowState(file, bounds) {
	const clean = {
		width: Math.max(MIN_WIDTH, Math.round(bounds.width)),
		height: Math.max(MIN_HEIGHT, Math.round(bounds.height))
	};
	if (Number.isInteger(bounds.x) && Number.isInteger(bounds.y)) {
		clean.x = bounds.x;
		clean.y = bounds.y;
	}
	const temporary = `${file}.${process.pid}.tmp`;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(temporary, JSON.stringify(clean, null, 2), 'utf-8');
		fs.renameSync(temporary, file);
	} catch {
		try {
			fs.rmSync(temporary, { force: true });
		} catch {
			// Ignore: the caller only loses remembered geometry.
		}
	}
}

module.exports = { readWindowState, windowBounds, saveWindowState };
