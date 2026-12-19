/**
 * Search state for the open story: an input query, painted matches and the
 * active match the view jumps to.
 *
 * Painting uses the CSS Custom Highlight API (`CSS.highlights`) instead of
 * wrapping matches in `<mark>` elements: the history is rendered by Svelte and
 * `{@html}`, so putting elements inside it would fight the renderer. Highlights
 * live outside the DOM, need no cleanup per node and survive re-renders; they
 * only have to be rebuilt when the text changes.
 */
import { MAX_MATCHES, findMatches } from './find';

const MATCH_HIGHLIGHT = 'fpt-find-match';
const ACTIVE_HIGHLIGHT = 'fpt-find-active';
/** The story itself: message bodies and their Russian translations. */
const SEARCHABLE = '.msg-body, .translation';

interface HighlightRegistryLike {
	set(name: string, value: unknown): void;
	delete(name: string): void;
}

type HighlightConstructor = new (...ranges: Range[]) => unknown;

function highlightRegistry(): HighlightRegistryLike | null {
	return (globalThis as { CSS?: { highlights?: HighlightRegistryLike } }).CSS?.highlights ?? null;
}

function highlightConstructor(): HighlightConstructor | null {
	return (globalThis as { Highlight?: HighlightConstructor }).Highlight ?? null;
}

function textNodes(root: HTMLElement): Text[] {
	const nodes: Text[] = [];
	for (const block of root.querySelectorAll<HTMLElement>(SEARCHABLE)) {
		const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const text = node as Text;
			if (text.data.trim()) nodes.push(text);
		}
	}
	return nodes;
}

export class HistoryFind {
	open = $state(false);
	query = $state('');
	total = $state(0);
	/** 1-based position of the active match; 0 when there is nothing to show. */
	active = $state(0);
	/** Bumped by show() so the bar re-focuses its field on a second Ctrl+F. */
	focusTick = $state(0);

	#container: HTMLElement | null = null;
	#ranges: Range[] = [];
	#restart = true;

	attach(container: HTMLElement | null): void {
		if (this.#container === container) return;
		this.#container = container;
		if (this.open) this.refresh();
	}

	show(): void {
		this.open = true;
		this.focusTick += 1;
		this.refresh();
	}

	close(): void {
		this.open = false;
		this.query = '';
		this.#ranges = [];
		this.total = 0;
		this.active = 0;
		this.#restart = true;
		this.clearHighlights();
	}

	setQuery(value: string): void {
		this.query = value;
		this.#restart = true;
		this.refresh();
	}

	next(): void {
		this.step(1);
	}

	previous(): void {
		this.step(-1);
	}

	step(delta: number): void {
		const count = this.#ranges.length;
		if (count === 0) return;
		const current = this.active === 0 ? 1 : this.active;
		this.active = (((current - 1 + delta) % count) + count) % count + 1;
		this.paint();
		this.scrollToActive();
	}

	/** Rebuild the matches after new text arrived or the query changed. */
	refresh(): void {
		const ranges: Range[] = [];
		if (this.open && this.query.trim() && this.#container) {
			for (const node of textNodes(this.#container)) {
				const remaining = MAX_MATCHES - ranges.length;
				if (remaining <= 0) break;
				for (const match of findMatches(node.data, this.query, remaining)) {
					const range = document.createRange();
					range.setStart(node, match.start);
					range.setEnd(node, match.end);
					ranges.push(range);
				}
			}
		}
		this.#ranges = ranges;
		this.total = ranges.length;
		if (ranges.length === 0) this.active = 0;
		else if (this.#restart || this.active === 0) this.active = 1;
		else if (this.active > ranges.length) this.active = ranges.length;
		this.#restart = false;
		this.paint();
		this.scrollToActive();
	}

	paint(): void {
		const registry = highlightRegistry();
		const Highlight = highlightConstructor();
		if (!registry || !Highlight) return;
		if (this.#ranges.length === 0) {
			this.clearHighlights();
			return;
		}
		registry.set(MATCH_HIGHLIGHT, new Highlight(...this.#ranges));
		const activeRange = this.#ranges[this.active - 1];
		if (activeRange) registry.set(ACTIVE_HIGHLIGHT, new Highlight(activeRange));
		else registry.delete(ACTIVE_HIGHLIGHT);
	}

	clearHighlights(): void {
		const registry = highlightRegistry();
		if (!registry) return;
		registry.delete(MATCH_HIGHLIGHT);
		registry.delete(ACTIVE_HIGHLIGHT);
	}

	/** Bring the active match into view, roughly a third from the top. */
	scrollToActive(): void {
		const range = this.#ranges[this.active - 1];
		const container = this.#container;
		if (!range || !container) return;
		const rect = range.getBoundingClientRect();
		const box = container.getBoundingClientRect();
		if (rect.top >= box.top + 8 && rect.bottom <= box.bottom - 8) return;
		container.scrollTop += rect.top - box.top - container.clientHeight / 3;
	}
}
