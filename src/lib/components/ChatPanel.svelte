<script lang="ts">
	import type { ContextLabel } from '$lib/frontend/gamePage.svelte';
	import type { MediaRecord, Message } from '$lib/frontend/types';
	import { HistoryFind } from '$lib/frontend/findState.svelte';
	import { untrack } from 'svelte';
	import FindBar from './FindBar.svelte';
	import MessageCard from './MessageCard.svelte';

	let {
		messages,
		mediaByMessage,
		recoveryMessage,
		busy,
		editingMessageId,
		statusText,
		contextLabel,
		showStop,
		canUndo,
		findDisabled = false,
		inputDraft = $bindable(''),
		onStartEdit,
		onCancelEdit,
		onSaveEdit,
		onResendEdit,
		onDelete,
		onRegenerate,
		onTranslate,
		onOpenMedia,
		onOpenViewer,
		onDeleteMedia,
		onRegenerateMedia,
		onImprove,
		onSummarize,
		onUndoSummary,
		onSend,
		onStop,
		onNewGame
	}: {
		messages: Message[];
		mediaByMessage: Map<string, MediaRecord[]>;
		recoveryMessage: string | null;
		busy: boolean;
		editingMessageId: string | null;
		statusText: string;
		contextLabel: ContextLabel;
		showStop: boolean;
		canUndo: boolean;
		/** True while a modal covers the story: Ctrl+F keeps its default meaning there. */
		findDisabled: boolean;
		inputDraft: string;
		onStartEdit: (index: number) => void;
		onCancelEdit: () => void;
		onSaveEdit: (index: number, content: string) => void;
		onResendEdit: (index: number, content: string) => void;
		onDelete: (index: number) => void;
		onRegenerate: (index: number) => void;
		onTranslate: (index: number) => void;
		onOpenMedia: (index: number) => void;
		onOpenViewer: (media: MediaRecord, trigger: HTMLElement) => void;
		onDeleteMedia: (mediaId: string) => void;
		onRegenerateMedia: (mediaId: string) => void;
		onImprove: () => void;
		onSummarize: () => void;
		onUndoSummary: () => void;
		onSend: () => void;
		onStop: () => void;
		onNewGame: () => void;
	} = $props();

	const EMPTY_ATTACHMENTS: MediaRecord[] = [];
	const find = new HistoryFind();
	let messagesBox: HTMLDivElement | undefined = $state(undefined);
	let wasAtBottom = true;

	$effect(() => {
		const box = messagesBox;
		void messages.length;
		if (box && wasAtBottom) {
			requestAnimationFrame(() => {
				box.scrollTop = box.scrollHeight;
			});
		}
	});

	// The find bar searches what is on screen, so it re-runs when the story or
	// the edit state changes under it.
	$effect(() => {
		untrack(() => find.attach(messagesBox ?? null));
	});

	$effect(() => {
		void messages.length;
		void editingMessageId;
		untrack(() => {
			if (find.open) find.refresh();
		});
	});

	$effect(() => {
		if (findDisabled && find.open) find.close();
	});

	function windowKeydown(event: KeyboardEvent): void {
		if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f') {
			if (findDisabled) return;
			event.preventDefault();
			find.show();
			return;
		}
		if (event.key === 'Escape' && find.open) {
			event.preventDefault();
			find.close();
		}
	}

	function messagesScroll(): void {
		if (!messagesBox) return;
		wasAtBottom = messagesBox.scrollHeight - messagesBox.scrollTop - messagesBox.clientHeight < 80;
	}
</script>

<svelte:window onkeydown={windowKeydown} />

<main class="layout">
	<section class="panel game" aria-label="Chat">
		<FindBar {find} />
		<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
		<div
			class="messages"
			aria-live="polite"
			bind:this={messagesBox}
			onscroll={messagesScroll}
			role="presentation"
		>
			{#if recoveryMessage}
				<section class="recovery-notice">
					<p>{recoveryMessage}</p>
					<button type="button" class="danger" onclick={onNewGame}>Start new game</button>
				</section>
			{:else if messages.length === 0}
				<section class="chat-empty">
					<h1>Start your story</h1>
					<p>Enter a first-person action below, or use <code>[OOC: …]</code> to guide the narrator.</p>
				</section>
			{:else}
				{#each messages as message, index (message.id ?? `idx-${index}`)}
					<MessageCard
						{message}
						{index}
						isLast={index === messages.length - 1}
						attachments={mediaByMessage.get(message.id ?? '') ?? EMPTY_ATTACHMENTS}
						{busy}
						editing={editingMessageId !== null && editingMessageId === message.id}
						onStartEdit={onStartEdit}
						onCancelEdit={onCancelEdit}
						onSaveEdit={onSaveEdit}
						onResendEdit={onResendEdit}
						onDelete={onDelete}
						onRegenerate={onRegenerate}
						onTranslate={onTranslate}
						onOpenMedia={onOpenMedia}
						onOpenViewer={onOpenViewer}
						onDeleteMedia={onDeleteMedia}
						onRegenerateMedia={onRegenerateMedia}
					/>
				{/each}
			{/if}
		</div>

		<div class="composer">
			<textarea
				placeholder="First-person action… [OOC: ...] for out-of-character requests."
				rows="3"
				bind:value={inputDraft}
				readonly={busy}
				onkeydown={(event) => {
					if (busy) {
						event.preventDefault();
						return;
					}
					if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
						event.preventDefault();
						onSend();
					}
				}}
			></textarea>
			<div class="composer-status" class:busy class:warning={contextLabel.warning}>
				<span class="status-indicator" aria-hidden="true"></span>
				<span class="composer-status-text" role="status" aria-live="polite" aria-busy={busy}>{statusText || 'Ready'}</span>
				<div class="context-rail" class:warning={contextLabel.warning}>
					<span class="context-rail-label">Last request</span>
					<span class="context-tokens" title={contextLabel.title}>{contextLabel.value}</span>
					<button
						type="button"
						class="context-action"
						disabled={busy || messages.length === 0}
						title="Replace the narrator's active context with a compact summary. The full history stays visible."
						onclick={onSummarize}>Summarize</button
					>
					{#if contextLabel.warning}
						<span class="visually-hidden">Summarization recommended.</span>
					{/if}
					{#if canUndo}
						<span class="context-rail-sep" aria-hidden="true"></span>
						<button
							type="button"
							class="context-undo"
							disabled={busy}
							title="Undo the latest summary and restore the previous active context"
							onclick={onUndoSummary}>Undo summary</button
						>
					{/if}
				</div>
			</div>
			<div class="composer-actions">
				<div class="composer-primary-actions">
					<button class="ghost" type="button" disabled={busy} onclick={onImprove}>Improve</button>
					{#if !showStop}
						<button type="button" disabled={busy} onclick={onSend}>Send</button>
					{:else}
						<button class="danger" type="button" onclick={onStop}>Stop</button>
					{/if}
				</div>
			</div>
		</div>
	</section>
</main>
