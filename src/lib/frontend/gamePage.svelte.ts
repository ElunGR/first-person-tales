/** Reactive controller for the local single-player page. */
import type { SettingsFormValues } from '$lib/components/SettingsModal.svelte';
import { DEFAULT_IMAGE_STYLE, type ImageStyle } from '$lib/imageStyles';
import { api, ApiError, isAbortError } from './api';
import { mergeReused, sameMedia, sameMessage } from './state';
import { toast } from './toast.svelte';
import type {
	DataClearResult,
	DesktopInfo,
	MediaRecord,
	Message,
	ModelCatalogs,
	SettingsPayload,
	StatePayload
} from './types';

const CONTEXT_REMINDER_TOKENS = 35000;
const TOKEN_NUMBER = new Intl.NumberFormat('en-US');

/**
 * Form values for the settings dialog. The api key is always blank: a key is
 * only sent when the player types a new one.
 */
function draftFromSettings(settings: SettingsPayload): SettingsFormValues {
	return {
		narrator_parameters: { ...settings.narrator_parameters },
		translation_language: settings.translation_language,
		text_model: settings.text_model || '',
		image_model: settings.image_model || '',
		image_style: settings.image_style,
		api_key: ''
	};
}

interface StoryResultPayload {
	message?: Message;
	state?: StatePayload;
}

interface DescriptionPayload {
	content: string;
	game_revision?: string;
}

export interface ContextLabel {
	/** Full sentence kept for tooltips and callers that need the whole phrase. */
	text: string;
	/** Compact value shown next to the `Last request` label in the status rail. */
	value: string;
	warning: boolean;
	title: string;
}

export class GamePageController {
	messages = $state<Message[]>([]);
	media = $state<MediaRecord[]>([]);
	canUndoSummary = $state(false);
	lastTokens = $state<number | null>(null);
	recoveryMessage = $state<string | null>(null);

	busy = $state(false);
	/** A lost import response may hide a committed game switch; only browser reload clears this latch. */
	requiresReload = $state(false);
	statusText = $state('Ready');
	abortController = $state<AbortController | null>(null);
	operationId = $state<string | null>(null);
	canStopCurrentOperation = $state(false);

	settings = $state<SettingsPayload | null>(null);
	/** Null in a browser build or when the desktop shell did not answer. */
	desktop = $state<DesktopInfo | null>(null);
	modelCatalogs = $state<ModelCatalogs>({});
	modelStatus = $state('');

	editingMessageId = $state<string | null>(null);
	inputDraft = $state('');
	settingsOpen = $state(false);
	/**
	 * The form as the player left it. Saving from inside the dialog does not
	 * close it, and a reopened dialog must not silently fall back to a cached
	 * response, so the last saved (or edited) values are kept here.
	 */
	settingsDraft = $state<SettingsFormValues | null>(null);
	characterOpen = $state(false);
	characterText = $state('');
	characterGameRevision = $state<string | undefined>(undefined);
	worldOpen = $state(false);
	worldText = $state('');
	worldGameRevision = $state<string | undefined>(undefined);
	mediaOpen = $state(false);
	mediaTargetIndex = $state<number | null>(null);
	mediaPreparing = $state(false);
	mediaPreparedText = $state('');
	mediaImageStyle = $state<ImageStyle>(DEFAULT_IMAGE_STYLE);

	mediaByMessage = $derived.by(() => {
		const map = new Map<string, MediaRecord[]>();
		for (const item of this.media) {
			const group = map.get(item.message_id) || [];
			group.push(item);
			map.set(item.message_id, group);
		}
		return map;
	});

	contextLabel: ContextLabel = $derived.by(() => {
		const latest = this.messages[this.messages.length - 1];
		const justSummarized = !!latest && latest.kind === 'branch';
		const shouldRemind =
			this.lastTokens !== null && this.lastTokens >= CONTEXT_REMINDER_TOKENS && !justSummarized;
		const value = this.lastTokens === null ? '—' : `${TOKEN_NUMBER.format(this.lastTokens)} tokens`;
		return {
			text: `Last request context: ${value}` + (shouldRemind ? ' · summarization recommended' : ''),
			value,
			warning: shouldRemind,
			title: shouldRemind
				? `The ${TOKEN_NUMBER.format(CONTEXT_REMINDER_TOKENS)}-token threshold was reached. Summarization is manual only.`
				: 'Exact prompt_tokens from the latest story request'
		};
	});

	get showStop(): boolean {
		return this.busy && this.abortController !== null && this.canStopCurrentOperation;
	}

	applyState(data: Partial<StatePayload>): void {
		this.messages = mergeReused(this.messages, data.messages || [], sameMessage);
		if (this.editingMessageId && !this.messages.some((message) => message.id === this.editingMessageId)) {
			this.editingMessageId = null;
		}
		this.media = mergeReused(this.media, data.media || [], sameMedia);
		this.canUndoSummary = !!data.can_undo_summary;
		this.lastTokens =
			Number.isInteger(data.last_narrator_prompt_tokens) && (data.last_narrator_prompt_tokens ?? -1) >= 0
				? data.last_narrator_prompt_tokens!
				: null;
		this.recoveryMessage = typeof data.recovery_message === 'string' ? data.recovery_message : null;
	}

	async initialize(): Promise<void> {
		if (this.busy) return;
		this.setBusy(true, 'Loading game…');
		try {
			// Do not unlock when one request rejects while the other can still apply stale state.
			const results = await Promise.allSettled([
				this.loadState(),
				this.loadSettings(),
				this.loadDesktop()
			]);
			const failure = results.find((result) => result.status === 'rejected');
			if (failure?.status === 'rejected') throw failure.reason;
		} finally {
			this.setBusy(false);
		}
	}

	private async loadState(): Promise<void> {
		this.applyState(await api<StatePayload>('/state'));
	}

	private async loadSettings(): Promise<void> {
		this.settings = await api<SettingsPayload>('/settings');
	}

	/** Desktop information is optional: the game works without the shell. */
	private async loadDesktop(): Promise<void> {
		try {
			this.desktop = await api<DesktopInfo>('/desktop');
		} catch {
			this.desktop = null;
		}
	}

	async openSettings(): Promise<void> {
		if (this.busy) return;
		this.setBusy(true, 'Loading settings…');
		this.settings = null;
		try {
			await this.loadSettings();
			// Seed the form from what the server holds; edits made in the dialog
			// (including a deleted row) stay there until Save or Close.
			this.settingsDraft = this.settings ? draftFromSettings(this.settings) : null;
			this.settingsOpen = true;
		} catch (err) {
			this.settingsOpen = false;
			toast(`Could not load settings: ${(err as Error).message}`, 'err');
		} finally {
			this.setBusy(false);
		}
	}

	/**
	 * Close the dialog and drop the unsaved form state, so reopening it shows
	 * what the server holds rather than an abandoned draft.
	 */
	closeSettings(): void {
		this.settingsOpen = false;
		this.settingsDraft = null;
	}

	private async applyEmbeddedState(result: StoryResultPayload | null): Promise<void> {
		if (result?.state) this.applyState(result.state);
		else await this.loadState();
	}

	private async reconcileState(): Promise<boolean> {
		try {
			await this.loadState();
			return true;
		} catch {
			return false;
		}
	}

	private setBusy(value: boolean, text = ''): void {
		if (this.requiresReload) {
			this.busy = true;
			this.statusText = 'Import outcome unknown — reload the page';
			return;
		}
		this.busy = value;
		this.statusText = value ? text : 'Ready';
	}

	private beginAbortable(text: string, canStop = true): AbortController {
		const controller = new AbortController();
		this.abortController = controller;
		this.canStopCurrentOperation = canStop;
		this.operationId =
			typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
				? crypto.randomUUID()
				: `${Date.now()}-${Math.random()}`;
		this.setBusy(true, text);
		return controller;
	}

	private endAbortable(controller: AbortController): void {
		if (this.abortController !== controller) return;
		this.abortController = null;
		this.canStopCurrentOperation = false;
		this.operationId = null;
		this.setBusy(false);
	}

	/**
	 * Run one cancellable action with the shared busy/abort/toast/reconcile
	 * lifecycle. Returns null when the action was skipped or failed.
	 */
	private async runAbortable<T>(
		labels: { busy: string; stopped: string; failed: string },
		work: (signal: AbortSignal) => Promise<T>,
		options: { reconcile?: boolean; onFinally?: () => void } = {}
	): Promise<T | null> {
		if (this.busy) return null;
		const controller = this.beginAbortable(labels.busy);
		try {
			return await work(controller.signal);
		} catch (err) {
			if (isAbortError(err)) toast(labels.stopped, 'err');
			else toast(`${labels.failed}: ${(err as Error).message}`, 'err');
			if (options.reconcile) await this.reconcileState();
			return null;
		} finally {
			this.endAbortable(controller);
			options.onFinally?.();
		}
	}

	stopGeneration(): void {
		const controller = this.abortController;
		const operationId = this.operationId;
		if (!controller) return;
		if (operationId) {
			fetch(`/operations/${encodeURIComponent(operationId)}`, { method: 'DELETE' }).catch(() => {});
		}
		controller.abort();
	}

	startEdit(index: number): void {
		if (!this.busy) this.editingMessageId = this.messages[index]?.id ?? null;
	}

	/** How many messages a rewind from `index` would discard, `index` excluded. */
	private messagesAfter(index: number): number {
		if (index < 0 || index >= this.messages.length) return 0;
		return this.messages.length - index - 1;
	}

	/** "3 messages" / "1 message"; keeps confirmation wording consistent. */
	private countLabel(count: number): string {
		return `${count} ${count === 1 ? 'message' : 'messages'}`;
	}

	async sendCurrent(): Promise<void> {
		const raw = this.inputDraft.trim();
		if (!raw) return;
		await this.runAbortable(
			{ busy: 'Narrator is thinking…', stopped: 'Generation stopped', failed: 'Chat failed' },
			async (signal) => {
				const result = await api<StoryResultPayload>('/chat', {
					method: 'POST',
					body: { content: raw },
					signal,
					operationId: this.operationId
				});
				this.inputDraft = '';
				await this.applyEmbeddedState(result);
			},
			{ reconcile: true }
		);
	}

	async improveDraft(): Promise<void> {
		const text = this.inputDraft.trim();
		if (!text) return;
		const data = await this.runAbortable(
			{ busy: 'Improving text…', stopped: 'Improvement stopped', failed: 'Could not improve text' },
			(signal) => api<{ text: string }>('/improve', {
				method: 'POST', body: { text }, signal, operationId: this.operationId
			})
		);
		if (data === null) return;
		this.inputDraft = data.text;
		toast('Draft improved');
	}

	async saveEdit(index: number, content: string): Promise<void> {
		if (this.busy) return;
		this.setBusy(true, 'Saving…');
		try {
			const result = await api<StoryResultPayload>(`/messages/${index}`, {
				method: 'PUT', body: { content, message_id: this.messages[index]?.id ?? null }
			});
			this.editingMessageId = null;
			await this.applyEmbeddedState(result);
			toast('Message updated');
		} catch (err) {
			toast(`Could not save edit: ${(err as Error).message}`, 'err');
		} finally {
			this.setBusy(false);
		}
	}

	async resendEdit(index: number, content: string): Promise<void> {
		if (this.busy) return;
		const message = this.messages[index];
		// Resend always rewinds the story to this turn, whether or not the text
		// changed, so the count decides the prompt - never the edited text.
		const discarded = this.messagesAfter(index);
		if (discarded > 0) {
			if (
				!confirm(
					`Save the edit and resend this turn? The ${this.countLabel(discarded)} after it, ` +
						'and any attached images, will be deleted.'
				)
			) {
				return;
			}
		}
		await this.runAbortable(
			{ busy: 'Resending turn…', stopped: 'Generation stopped', failed: 'Could not resend turn' },
			async (signal) => {
				const result = await api<StoryResultPayload>(`/messages/${index}/resend`, {
					method: 'POST',
					body: { content, message_id: message?.id ?? null },
					signal,
					operationId: this.operationId
				});
				this.editingMessageId = null;
				await this.applyEmbeddedState(result);
				toast('Turn resent');
			},
			{ reconcile: true }
		);
	}

	async deleteMessage(index: number): Promise<void> {
		if (this.busy) return;
		const following = this.messagesAfter(index);
		const question =
			following > 0
				? `Delete this message and the ${this.countLabel(following)} after it?`
				: 'Delete this message?';
		if (!confirm(question)) return;
		this.setBusy(true, 'Deleting…');
		try {
			this.applyState(await api<StatePayload>(`/messages/${index}`, {
				method: 'DELETE', body: { message_id: this.messages[index]?.id ?? null }
			}));
			toast('Messages deleted');
		} catch (err) {
			toast(`Could not delete messages: ${(err as Error).message}`, 'err');
		} finally {
			this.setBusy(false);
		}
	}

	async regenerateMessage(index: number): Promise<void> {
		await this.runAbortable(
			{ busy: 'Regenerating response…', stopped: 'Generation stopped', failed: 'Could not regenerate response' },
			async (signal) => {
				const result = await api<StoryResultPayload>(`/messages/${index}/regenerate`, {
					method: 'POST',
					body: { message_id: this.messages[index]?.id ?? null },
					signal,
					operationId: this.operationId
				});
				await this.applyEmbeddedState(result);
				toast('Response regenerated');
			},
			{ reconcile: true }
		);
	}

	async translateMessage(index: number): Promise<void> {
		const message = this.messages[index];
		if (!message || message.role !== 'assistant') return;
		await this.runAbortable(
			{
				busy: `Translating message ${index + 1}…`,
				stopped: 'Translation stopped',
				failed: 'Could not translate'
			},
			async (signal) => {
				const { translation } = await api<{ translation: string }>('/translate', {
					method: 'POST', body: { text: message.content }, signal, operationId: this.operationId
				});
				const result = await api<StoryResultPayload>(`/messages/${index}/translation`, {
					method: 'POST', body: { translation, message_id: message.id }, signal
				});
				await this.applyEmbeddedState(result);
			},
			{ reconcile: true }
		);
	}

	async summarize(): Promise<void> {
		if (this.messages.length === 0) return;
		await this.runAbortable(
			{ busy: 'Summarizing history…', stopped: 'Summarization stopped', failed: 'Could not summarize' },
			async (signal) => {
				this.applyState(await api<StatePayload>('/resummary', {
					method: 'POST', body: {}, signal, operationId: this.operationId
				}));
				toast('History summarized');
			},
			{ reconcile: true }
		);
	}

	async undoSummary(): Promise<void> {
		if (this.busy || !this.canUndoSummary) return;
		const latestSummaryIndex = this.messages.findLastIndex((message) => message.kind === 'branch');
		const messagesAfterSummary = latestSummaryIndex < 0 ? 0 : this.messages.length - latestSummaryIndex - 1;
		if (
			messagesAfterSummary > 0 &&
			!confirm(
				`Undo this summary and delete ${messagesAfterSummary} ${messagesAfterSummary === 1 ? 'message' : 'messages'} written after it?`
			)
		) {
			return;
		}
		this.setBusy(true, 'Undoing summary…');
		try {
			this.applyState(await api<StatePayload>('/resummary/undo', { method: 'POST', body: {} }));
			toast('Summary undone');
		} catch (err) {
			toast(`Could not undo summary: ${(err as Error).message}`, 'err');
		} finally {
			this.setBusy(false);
		}
	}

	async newGame(): Promise<void> {
		if (this.busy || !confirm('Start a new game? The current history and images will be deleted.')) return;
		this.setBusy(true, 'Resetting…');
		try {
			this.applyState(await api<StatePayload>('/reset', { method: 'POST' }));
			toast('New game started');
		} catch (err) {
			toast(`Could not start a new game: ${(err as Error).message}`, 'err');
		} finally {
			this.setBusy(false);
		}
	}

	async downloadHistory(format: 'json' | 'markdown'): Promise<void> {
		if (this.busy) return;
		this.setBusy(true, format === 'json' ? 'Exporting game save…' : 'Exporting read-only transcript…');
		let downloadUrl: string | null = null;
		try {
			const response = await fetch(`/export?format=${encodeURIComponent(format)}`);
			if (!response.ok) throw new Error('Could not export game');
			const blob = await response.blob();
			downloadUrl = URL.createObjectURL(blob);
			const anchor = document.createElement('a');
			anchor.href = downloadUrl;
			anchor.download = format === 'markdown' ? 'history.md' : 'history.json';
			anchor.click();
		} finally {
			try {
				if (downloadUrl !== null) URL.revokeObjectURL(downloadUrl);
			} finally {
				this.setBusy(false);
			}
		}
	}

	async importHistory(file: File): Promise<void> {
		if (this.busy) return;
		this.setBusy(true, 'Reading game save…');
		try {
			const raw: unknown = JSON.parse(await file.text());
			if (typeof raw !== 'object' || raw === null || Array.isArray(raw) ||
				!('version' in raw) || raw.version !== 2) {
				throw new Error('Unsupported game save version; choose a version 2 JSON game save');
			}
			if (!confirm(
				'Import will replace the current history, character description, and world description.\n\n' +
				'Export the current game as JSON first if you want to keep it. A backup will be created before import.\n\n' +
				'Current images will be deleted and cannot be restored from the JSON save or backup; images are not included. Continue?'
			)) return;
			this.statusText = 'Importing game…';
			let state: StatePayload;
			try {
				state = await api<StatePayload>('/import', { method: 'POST', body: { confirm: true, data: raw } });
				if (!state || !Array.isArray(state.messages) || !Array.isArray(state.media)) {
					throw new Error('Invalid game state in the import response');
				}
			} catch (err) {
				if (err instanceof ApiError && err.status >= 400 && err.status < 500) throw err;
				// A 5xx can occur after commit too. Keep drafts, but block moves into a possibly imported game.
				this.requiresReload = true;
				throw new Error(`${(err as Error).message} Reload the page to verify which game is active; game actions are blocked until reload. Do not retry import automatically.`);
			}
			this.applyState(state);
			this.editingMessageId = null;
			this.inputDraft = '';
			this.characterOpen = false;
			this.characterText = '';
			this.characterGameRevision = undefined;
			this.worldOpen = false;
			this.worldText = '';
			this.worldGameRevision = undefined;
			this.closeMedia();
			this.mediaPreparedText = '';
			this.mediaPreparing = false;
			toast('Game imported');
		} finally {
			this.setBusy(false);
		}
	}

	private settingsPayload(values: SettingsFormValues): Record<string, unknown> {
		return {
			narrator_parameters: values.narrator_parameters,
			translation_language: values.translation_language,
			image_style: values.image_style,
			text_model: values.text_model,
			image_model: values.image_model,
			api_key: values.api_key || null
		};
	}

	private async persistSettings(values: SettingsFormValues, closeAfter = true, notify = true): Promise<void> {
		const saved = await api<SettingsPayload>('/settings', {
			method: 'PUT',
			body: this.settingsPayload(values)
		});
		this.settings = saved;
		// Keep the form on what the server just accepted (it merges the shipped
		// defaults and normalizes names), instead of the values that were sent.
		this.settingsDraft = draftFromSettings(saved);
		if (closeAfter) this.settingsOpen = false;
		if (notify) toast('Settings saved');
	}

	/** Remove data/key.bin through the settings route; VENICE_API_KEY cannot be cleared. */
	async forgetApiKey(): Promise<void> {
		if (this.busy || !this.settings) return;
		if (!confirm('Forget the saved API key? You will need to enter it again in Settings.')) return;
		this.setBusy(true, 'Forgetting the API key…');
		try {
			const saved = await api<SettingsPayload>('/settings', {
				method: 'PUT',
				body: { ...this.settingsPayload(draftFromSettings(this.settings)), clear_api_key: true }
			});
			this.settings = saved;
			this.settingsDraft = draftFromSettings(saved);
			toast('API key forgotten');
		} catch (err) {
			toast(`Could not forget the API key: ${(err as Error).message}`, 'err');
		} finally {
			this.setBusy(false);
		}
	}

	/** Ask the desktop shell to open the game data folder. */
	async openDataFolder(): Promise<void> {
		if (this.busy) return;
		try {
			await api('/desktop', { method: 'POST', body: { action: 'open-data-folder' } });
		} catch (err) {
			toast(`Could not open the game folder: ${(err as Error).message}`, 'err');
		}
	}

	/**
	 * Remove service files, or start a clean game. Game mode reloads the page so
	 * the interface never keeps a story the server has already reset.
	 */
	async clearData(mode: 'service' | 'game'): Promise<void> {
		if (this.busy) return;
		const question =
			mode === 'game'
				? 'Clear all game data?\n\nHistory, images and settings will be deleted, and a new empty game starts.\n\nThe API key is kept, and prompts.local.yaml (character and world) is not touched.'
				: 'Clear service files?\n\nBackups, logs and browser caches will be deleted. The game itself is not touched.';
		if (!confirm(question)) return;
		this.setBusy(true, mode === 'game' ? 'Clearing game data…' : 'Clearing service files…');
		try {
			const result = await api<DataClearResult>('/desktop', {
				method: 'POST',
				body: { action: 'clear-data', mode }
			});
			if (mode === 'game') {
				window.location.reload();
				return;
			}
			toast(
				result.failed.length
					? `Service files cleared; ${result.failed.length} item(s) were in use`
					: 'Service files cleared'
			);
		} catch (err) {
			toast(`Could not clear data: ${(err as Error).message}`, 'err');
		} finally {
			this.setBusy(false);
		}
	}

	/**
	 * Save from the dialog: write the settings and close the dialog, as before.
	 * The draft is kept on what the server accepted, so reopening the dialog
	 * shows the saved values rather than a stale cached payload.
	 */
	async saveSettings(values: SettingsFormValues): Promise<void> {
		if (this.busy) return;
		this.setBusy(true, 'Saving settings…');
		try {
			await this.persistSettings(values);
		} catch (err) {
			toast(`Could not save settings: ${(err as Error).message}`, 'err');
		} finally {
			this.setBusy(false);
		}
	}

	async openCharacter(): Promise<void> {
		if (this.busy) return;
		this.characterOpen = false;
		this.setBusy(true, 'Loading character…');
		try {
			const data = await api<DescriptionPayload>('/character');
			this.characterText = data.content;
			this.characterGameRevision = data.game_revision;
			this.characterOpen = true;
		} catch (err) {
			this.characterOpen = false;
			toast(`Could not load character: ${(err as Error).message}`, 'err');
		} finally {
			this.setBusy(false);
		}
	}

	async saveCharacter(content: string): Promise<void> {
		if (this.busy) return;
		this.setBusy(true, 'Saving character…');
		try {
			const data = await api<DescriptionPayload>('/character', {
				method: 'PUT', body: { content, game_revision: this.characterGameRevision }
			});
			this.characterText = data.content;
			this.characterGameRevision = data.game_revision;
			this.characterOpen = false;
			toast('Character saved');
		} catch (err) {
			toast(`Could not save character: ${(err as Error).message}`, 'err');
		} finally {
			this.setBusy(false);
		}
	}

	async openWorld(): Promise<void> {
		if (this.busy) return;
		this.worldOpen = false;
		this.setBusy(true, 'Loading world…');
		try {
			const data = await api<DescriptionPayload>('/world');
			this.worldText = data.content;
			this.worldGameRevision = data.game_revision;
			this.worldOpen = true;
		} catch (err) {
			this.worldOpen = false;
			toast(`Could not load world: ${(err as Error).message}`, 'err');
		} finally {
			this.setBusy(false);
		}
	}

	async saveWorld(content: string): Promise<void> {
		if (this.busy) return;
		this.setBusy(true, 'Saving world…');
		try {
			const data = await api<DescriptionPayload>('/world', {
				method: 'PUT', body: { content, game_revision: this.worldGameRevision }
			});
			this.worldText = data.content;
			this.worldGameRevision = data.game_revision;
			this.worldOpen = false;
			toast(data.content ? 'World saved' : 'World description removed');
		} catch (err) {
			toast(`Could not save world: ${(err as Error).message}`, 'err');
		} finally {
			this.setBusy(false);
		}
	}

	refreshModels(values: SettingsFormValues): void {
		if (!this.settings || this.busy) return;
		this.refreshModelCatalog(values).catch((err) =>
			toast(`Could not refresh models: ${(err as Error).message}`, 'err')
		);
	}

	private async refreshModelCatalog(values: SettingsFormValues): Promise<void> {
		this.setBusy(true, 'Refreshing models…');
		try {
			await this.persistSettings(values, false, false);
			const data = await api<{ models?: ModelCatalogs; errors?: Record<string, string> }>(
				'/settings/models/refresh?provider=venice', { method: 'POST', body: {} }
			);
			this.modelCatalogs = data.models || {};
			const failed = Object.keys(data.errors || {});
			this.modelStatus = failed.length ? `Unavailable: ${failed.join(', ')}` : 'Lists refreshed';
		} finally {
			this.setBusy(false);
		}
	}

	/**
	 * One explicit request that returns a full world description for the editor.
	 * Returns null when the request could not run or failed; nothing is saved.
	 */
	async expandWorldIdea(idea: string): Promise<string | null> {
		if (!idea.trim()) return null;
		const data = await this.runAbortable(
			{
				busy: 'Expanding world idea…',
				stopped: 'World expansion stopped',
				failed: 'Could not expand the world idea'
			},
			(signal) => api<{ text: string }>('/world/expand', {
				method: 'POST', body: { text: idea }, signal, operationId: this.operationId
			})
		);
		return data?.text ?? null;
	}

	async openMedia(index: number): Promise<void> {
		if (this.busy) return;
		this.closeMedia();
		this.setBusy(true, 'Loading image settings…');
		try {
			await this.loadSettings();
			this.mediaImageStyle = this.settings!.image_style;
			this.mediaTargetIndex = index;
			this.mediaOpen = true;
		} catch (err) {
			toast(`Could not load image settings: ${(err as Error).message}`, 'err');
		} finally {
			this.setBusy(false);
		}
	}

	closeMedia(): void {
		this.mediaOpen = false;
		this.mediaTargetIndex = null;
	}

	async prepareMedia(instruction: string): Promise<void> {
		const targetIndex = this.mediaTargetIndex;
		if (targetIndex === null || !instruction.trim()) return;
		const data = await this.runAbortable(
			{ busy: 'Preparing prompt…', stopped: 'Preparation stopped', failed: 'Could not prepare prompt' },
			async (signal) => {
				this.mediaPreparing = true;
				return api<{ text: string }>(`/messages/${targetIndex}/media/prepare`, {
					method: 'POST',
					body: { kind: 'image', instruction, message_id: this.messages[targetIndex]?.id ?? null },
					signal,
					operationId: this.operationId
				});
			},
			{ onFinally: () => { this.mediaPreparing = false; } }
		);
		if (data !== null) this.mediaPreparedText = data.text;
	}

	async generateMedia(text: string): Promise<void> {
		const targetIndex = this.mediaTargetIndex;
		if (targetIndex === null) return;
		const state = await this.runAbortable(
			{ busy: 'Generating image…', stopped: 'Generation stopped', failed: 'Could not create image' },
			(signal) => api<StatePayload>(`/messages/${targetIndex}/media`, {
				method: 'POST',
				body: { kind: 'image', text, image_style: this.mediaImageStyle, message_id: this.messages[targetIndex]?.id ?? null },
				signal,
				operationId: this.operationId
			}),
			{ reconcile: true }
		);
		if (state === null) return;
		this.applyState(state);
		this.mediaOpen = false;
		toast('Image created');
	}

	/**
	 * Ask the server to replace one attached image with a fresh generation of
	 * its saved prompt. The server reads the current image model and style.
	 */
	async regenerateMedia(mediaId: string): Promise<void> {
		const media = this.media.find((item) => item.id === mediaId);
		if (!media) return;
		const state = await this.runAbortable(
			{
				busy: 'Regenerating image…',
				stopped: 'Generation stopped',
				failed: 'Could not regenerate image'
			},
			(signal) => api<StatePayload>(`/media/${encodeURIComponent(mediaId)}/regenerate`, {
				method: 'POST',
				body: { message_id: media.message_id },
				signal,
				operationId: this.operationId
			}),
			{ reconcile: true }
		);
		if (state === null) return;
		this.applyState(state);
		toast('Image regenerated');
	}

	async deleteMedia(mediaId: string): Promise<void> {
		if (this.busy) return;
		this.setBusy(true, 'Deleting attachment…');
		try {
			this.applyState(await api<StatePayload>(`/media/${encodeURIComponent(mediaId)}`, { method: 'DELETE' }));
		} catch (err) {
			toast(`Could not delete attachment: ${(err as Error).message}`, 'err');
		} finally {
			this.setBusy(false);
		}
	}
}
