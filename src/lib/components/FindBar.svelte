<script lang="ts">
	// The find bar above the story: query, match counter and next/previous
	// steps. Ctrl+F and Esc are handled by ChatPanel, which owns the container.
	import type { HistoryFind } from '$lib/frontend/findState.svelte';
	import { matchLabel } from '$lib/frontend/find';

	let { find }: { find: HistoryFind } = $props();

	let input: HTMLInputElement | undefined = $state(undefined);

	$effect(() => {
		// Opening or asking again (Ctrl+F) both move the caret into the field.
		if (!find.open) return;
		void find.focusTick;
		const field = input;
		if (!field) return;
		field.focus();
		field.select();
	});

	const counter = $derived(matchLabel(find.total, find.active, find.query.trim().length > 0));

	function keydown(event: KeyboardEvent): void {
		if (event.key === 'Escape') {
			event.preventDefault();
			find.close();
			return;
		}
		if (event.key === 'Enter') {
			event.preventDefault();
			if (event.shiftKey) find.previous();
			else find.next();
			return;
		}
		if (event.key === 'F3') {
			event.preventDefault();
			if (event.shiftKey) find.previous();
			else find.next();
		}
	}
</script>

{#if find.open}
	<div class="find-bar" role="search" aria-label="Search the story">
		<input
			class="find-input"
			type="text"
			bind:this={input}
			value={find.query}
			placeholder="Find in story…"
			aria-label="Search text"
			autocomplete="off"
			spellcheck="false"
			oninput={(event) => find.setQuery(event.currentTarget.value)}
			onkeydown={keydown}
		/>
		<span class="find-count" aria-live="polite">{counter}</span>
		<button
			class="find-step"
			type="button"
			title="Previous match (Shift+Enter)"
			aria-label="Previous match"
			disabled={find.total === 0}
			onclick={() => find.previous()}>↑</button
		>
		<button
			class="find-step"
			type="button"
			title="Next match (Enter)"
			aria-label="Next match"
			disabled={find.total === 0}
			onclick={() => find.next()}>↓</button
		>
		<button
			class="find-close"
			type="button"
			title="Close (Esc)"
			aria-label="Close search"
			onclick={() => find.close()}>×</button
		>
	</div>
{/if}
