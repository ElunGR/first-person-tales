/** Story search: offsets, case folding, literal matching and the counter. */
import { describe, expect, it } from 'vitest';
import { MAX_MATCHES, findMatches, matchLabel } from '../src/lib/frontend/find';

function slices(text: string, query: string): string[] {
	return findMatches(text, query).map((match) => text.slice(match.start, match.end));
}

describe('story search', () => {
	it('finds every occurrence regardless of case', () => {
		const text = 'The Dragon flew. The DRAGON slept.';
		const matches = findMatches(text, 'dragon');
		expect(matches).toHaveLength(2);
		expect(slices(text, 'dragon')).toEqual(['Dragon', 'DRAGON']);
		expect(matches.map((match) => match.start)).toEqual([4, 21]);
	});

	it('keeps offsets exact for Cyrillic text', () => {
		const text = 'Старый замок. Старый друг.';
		const matches = findMatches(text, 'СТАРЫЙ');
		expect(matches).toHaveLength(2);
		expect(matches.map((match) => match.start)).toEqual([0, 14]);
		expect(slices(text, 'старый')).toEqual(['Старый', 'Старый']);
	});

	it('treats the query literally, not as a pattern', () => {
		const text = 'a.b (x) [y] $z and aXb';
		expect(slices(text, 'a.b')).toEqual(['a.b']);
		expect(slices(text, '(x)')).toEqual(['(x)']);
		expect(slices(text, '$z')).toEqual(['$z']);
	});

	it('returns nothing for an empty or blank query', () => {
		expect(findMatches('anything', '')).toEqual([]);
		expect(findMatches('anything', '   ')).toEqual([]);
		expect(findMatches('', 'anything')).toEqual([]);
	});

	it('ignores spaces around the query but not inside it', () => {
		const text = 'the old gate and the old town';
		expect(slices(text, '  old gate  ')).toEqual(['old gate']);
		expect(slices(text, 'old   gate')).toEqual([]);
	});

	it('does not overlap matches', () => {
		expect(slices('aaaa', 'aa')).toEqual(['aa', 'aa']);
	});

	it('searches across line breaks inside one message', () => {
		const text = 'one\ntwo\nthree';
		const [match] = findMatches(text, 'two');
		expect(match).toEqual({ start: 4, end: 7 });
	});

	it('stops at the safety limit for a pathological history', () => {
		const matches = findMatches('a'.repeat(MAX_MATCHES + 50), 'a');
		expect(matches).toHaveLength(MAX_MATCHES);
	});

	it('honours a smaller remaining budget shared across text nodes', () => {
		expect(findMatches('a'.repeat(50), 'a', 3)).toHaveLength(3);
		expect(findMatches('a'.repeat(50), 'a', 0)).toEqual([]);
	});
});

describe('find counter label', () => {
	it('describes the state of the search', () => {
		expect(matchLabel(0, 0, false)).toBe('');
		expect(matchLabel(0, 0, true)).toBe('No results');
		expect(matchLabel(17, 2, true)).toBe('2 / 17');
	});
});
