/** Compact UTC timestamp helpers used in file names and stored dates. */

/** Compact sortable stamp, e.g. 20260822T153045123000Z (microsecond width). */
export function utcStamp(date: Date = new Date()): string {
	const iso = date.toISOString(); // 2026-08-22T15:30:45.123Z
	const head = iso.slice(0, 19).replace(/[-:]/g, '');
	const fraction = (iso.slice(20, 23) + '000').slice(0, 6);
	return `${head}${fraction}Z`;
}

/** Current UTC time as an ISO string without fractional seconds. */
export function utcNowIso(): string {
	return new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00');
}
