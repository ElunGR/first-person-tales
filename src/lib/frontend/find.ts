/**
 * Literal, case-insensitive search over the rendered story text.
 *
 * The history is drawn as ordinary DOM (no virtualization, docs/desktop.md), so
 * finding matches is a text problem plus a range-building problem. Offsets are
 * computed here against the original string and never against a lowercased
 * copy: `toLowerCase()` may change string length, while the regex below keeps
 * indices exact.
 */

export interface MatchRange {
	/** Offset of the first character of the match. */
	start: number;
	/** Offset just past the last character. */
	end: number;
}

/** Safety valve for pathological histories; keeps typing responsive. */
export const MAX_MATCHES = 2000;

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** All non-overlapping matches of `query` in `text`; empty query finds nothing. */
export function findMatches(
	text: string,
	query: string,
	limit: number = MAX_MATCHES
): MatchRange[] {
	const needle = query.trim();
	if (!needle || !text) return [];
	const requested = Number.isFinite(limit) ? Math.trunc(limit) : MAX_MATCHES;
	const budget = Math.max(0, Math.min(MAX_MATCHES, requested));
	if (budget === 0) return [];
	const pattern = new RegExp(escapeRegExp(needle), 'giu');
	const matches: MatchRange[] = [];
	for (const match of text.matchAll(pattern)) {
		const start = match.index ?? 0;
		matches.push({ start, end: start + match[0].length });
		if (matches.length >= budget) break;
	}
	return matches;
}

/** Short label for the counter in the find bar. */
export function matchLabel(total: number, active: number, hasQuery: boolean): string {
	if (!hasQuery) return '';
	if (total === 0) return 'No results';
	return `${active} / ${total}`;
}
