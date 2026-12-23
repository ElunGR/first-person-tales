/**
 * Verification hook for CI and manual checks, never used by a normal launch:
 * --smoke-test reads the API, stores a throwaway key and reads it back;
 * --smoke-verify only reads it back after a restart.
 */
'use strict';

async function runSmoke(window, mode, shutdown) {
	let passed = false;
	try {
		const script = `(async () => {
			const readJson = async (response) => {
				const text = await response.text();
				try { return JSON.parse(text); } catch { return { raw: text }; }
			};
			const stateResponse = await fetch('/state');
			const state = await readJson(stateResponse);
			const before = await readJson(await fetch('/settings'));
			const desktop = await readJson(await fetch('/desktop'));
			${mode === 'full' ? `
			const payload = {
				narrator_parameters: before.narrator_parameters,
				translation_language: before.translation_language,
				image_style: before.image_style,
				text_model: before.text_model,
				image_model: before.image_model,
				api_key: 'smoke-test-key'
			};
			const put = await fetch('/settings', {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload)
			});
			const putBody = await readJson(put);
			if (!put.ok) throw new Error('PUT /settings failed: ' + put.status + ' ' + JSON.stringify(putBody));
			` : ''}
			const after = await readJson(await fetch('/settings'));
			// Story search: Ctrl+F opens the bar, a query is counted and Esc closes it.
			const find = { opened: false, counter: '', matched: false, closed_on_escape: false };
			const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
			window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }));
			await sleep(150);
			const findBar = document.querySelector('.find-bar');
			if (findBar) {
				find.opened = true;
				const findInput = findBar.querySelector('.find-input');
				const findCount = () => (findBar.querySelector('.find-count') || {}).textContent || '';
				const typeQuery = async (value) => {
					findInput.value = value;
					findInput.dispatchEvent(new Event('input', { bubbles: true }));
					await sleep(150);
				};
				await typeQuery('zzz-not-in-the-story');
				find.counter = findCount();
				const messages = Array.isArray(state.messages) ? state.messages : [];
				const firstText = messages.length && typeof messages[0].content === 'string' ? messages[0].content : '';
				const word = firstText.trim().split(/\s+/).find((item) => item.length >= 4);
				if (word) {
					await typeQuery(word);
					find.matched = findCount() !== 'No results' && findCount() !== '';
				}
				window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
				await sleep(150);
				find.closed_on_escape = document.querySelector('.find-bar') === null;
			}
			const ui = { settings_opened: false, game_data: false, open_game_data: false, clear_service: false, clear_game: false, forget_key: false, reasoning_effort_param: false };
			const settingsButton = [...document.querySelectorAll('button')].find(
				(button) => button.textContent.trim() === 'Settings'
			);
			if (settingsButton) {
				for (let attempt = 0; attempt < 50 && settingsButton.disabled; attempt += 1) {
					await new Promise((resolve) => setTimeout(resolve, 100));
				}
				if (!settingsButton.disabled) {
					settingsButton.click();
					for (let attempt = 0; attempt < 50; attempt += 1) {
						const modal = document.getElementById('settingsModal');
						if (modal && !modal.classList.contains('hidden')) {
							ui.settings_opened = true;
							break;
						}
						await new Promise((resolve) => setTimeout(resolve, 100));
					}
					const modal = document.getElementById('settingsModal');
					const text = modal ? modal.innerText : '';
					// The section heading is uppercased by CSS, so compare case-insensitively.
					ui.game_data = text.toUpperCase().includes('GAME DATA');
					ui.open_game_data = text.includes('Open game data');
					ui.clear_service = text.includes('Clear service files');
					ui.clear_game = text.includes('Clear all game data');
					ui.forget_key = text.includes('Forget key');
					ui.reasoning_effort_param = [...document.querySelectorAll('#settingsModal .parameter-name')].some(
						(input) => input.value === 'reasoning_effort'
					);
				}
			}
			return {
				title: document.title,
				state_status: stateResponse.status,
				message_count: Array.isArray(state.messages) ? state.messages.length : -1,
				key_source: after.key_source,
				key_configured: after.key_configured === true,
				text_model: after.text_model,
				desktop: desktop.desktop === true,
				data_dir: desktop.data_dir,
				find,
				ui
			};
		})()`;
		const result = await window.webContents.executeJavaScript(script);
		console.log(`SMOKE_RESULT ${JSON.stringify({ ok: true, mode, result })}`);
		passed =
			result?.state_status === 200 &&
			result?.key_configured === true &&
			(mode === 'verify' ||
				(result.ui?.settings_opened === true &&
					result.ui?.game_data === true &&
					result.ui?.clear_game === true &&
					result.ui?.reasoning_effort_param === true &&
					result.find?.opened === true &&
					result.find?.counter === 'No results' &&
					result.find?.closed_on_escape === true));
	} catch (error) {
		console.log(
			`SMOKE_RESULT ${JSON.stringify({
				ok: false,
				mode,
				error: String(error?.message ?? error)
			})}`
		);
	}
	shutdown(passed ? 0 : 1);
}

module.exports = { runSmoke };
