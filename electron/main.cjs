/**
 * First Person Tales desktop entry point.
 *
 * One window, one local server on 127.0.0.1 and one folder of data:
 *   <app folder>/data        game, images, settings, key.bin, logs, profile
 *   <app folder>/prompts.yaml
 *
 * Closing the window stops the server and exits the process; a second launch
 * of the same folder focuses the first window. The SvelteKit server is the
 * existing adapter-node `build/handler.js`, imported into this process after
 * ORIGIN is known (see docs/desktop-v2.md, section 5).
 *
 * This is CommonJS on purpose: it runs exactly as packaged, with no build step
 * for the main process, and an ESM main entry crashes on the machines this
 * build was verified on (Electron 44, Windows 11).
 */
'use strict';

const electron = require('electron');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createKeyStore } = require('./keyStore.cjs');
const { createLogger } = require('./logger.cjs');
const { assertLocalOrigin, expectedOrigin } = require('./origin.cjs');
const { readWindowState, saveWindowState, windowBounds } = require('./windowState.cjs');

const { app, BrowserWindow, Menu, dialog, safeStorage, screen, session, shell } = electron;

const packaged = app.isPackaged;
/** The portable folder the player extracted; data and prompts live here. */
const rootDir = packaged
	? path.dirname(app.getPath('exe'))
	: // Development and tests: keep a checkout's real data/ untouched.
		process.env.RPG_DESKTOP_ROOT
			? path.resolve(process.env.RPG_DESKTOP_ROOT)
			: path.resolve(__dirname, '..');
const appDir = app.getAppPath();
const dataDir = path.join(rootDir, 'data');
/** Short name: MAX_PATH is 260 characters, and the Chromium profile is deep. */
const profileDir = path.join(dataDir, '.p');
const logsDir = path.join(dataDir, 'logs');
const windowStatePath = path.join(dataDir, 'window.json');
/** English is the only interface language that needs spell checking (docs/desktop.md). */
const SPELLCHECK_LANGUAGE = 'en-US';
/**
 * Chromium loads its Hunspell dictionary from the browser profile and downloads
 * one only when it is missing. The portable build must work offline, so the
 * dictionary ships with the app (build-resources/dictionary, extraFiles) and is
 * copied into the profile on first start; deleting data/ removes it with the
 * rest of the game folder.
 */
const bundledDictionaryPath = packaged
	? path.join(rootDir, 'dictionary', `${SPELLCHECK_LANGUAGE}.bdic`)
	: path.join(appDir, 'build-resources', 'dictionary', `${SPELLCHECK_LANGUAGE}.bdic`);
const spellCheckerDictionaryDir = path.join(profileDir, 'Dictionaries');
const spellCheckerDictionaryPath = path.join(
	spellCheckerDictionaryDir,
	`${SPELLCHECK_LANGUAGE}.bdic`
);
const smokeMode = process.argv.includes('--smoke-test')
	? 'full'
	: process.argv.includes('--smoke-verify')
		? 'verify'
		: null;
/** Hidden window that stays open for N ms, for the single-instance check. */
const holdMatch = process.argv.map((argument) => /^--smoke-hold=(\d+)$/.exec(argument)).find(Boolean);
const holdMs = holdMatch ? Math.min(Math.max(Number(holdMatch[1]), 1000), 120000) : null;

app.setName('First Person Tales');
// Relative paths inside the app (prompts, data) resolve from the game folder,
// never from wherever the user started the executable.
try {
	process.chdir(rootDir);
} catch {
	// The read-only-folder dialog after app.whenReady() reports the real problem.
}
process.env.RPG_ROOT_DIR = rootDir;
process.env.BODY_SIZE_LIMIT = '4M';

let profileProblem = null;
try {
	fs.mkdirSync(profileDir, { recursive: true });
	fs.mkdirSync(logsDir, { recursive: true });
} catch (error) {
	profileProblem = error;
}
try {
	// Chromium's cache, storage, GPU cache and Crashpad all go inside the game
	// folder, so deleting the folder leaves nothing behind (R5, R14).
	app.setPath('userData', profileDir);
	app.setAppLogsPath(logsDir);
} catch (error) {
	profileProblem ??= error;
}

const logger = createLogger(path.join(logsDir, 'app.log'));

// The lock is per Chromium profile, that is per game folder: two copies in
// different folders can run at once, while launching the same folder twice
// focuses the window that already exists (R3).
const primaryInstance = app.requestSingleInstanceLock();

let mainWindow = null;
let httpServer = null;
let origin = null;
let handler = null;
let shuttingDown = false;
let probeDataFolderError = null;

if (!primaryInstance) {
	app.quit();
} else {
	void bootstrap();
}

async function bootstrap() {
	app.on('second-instance', focusMainWindow);
	app.on('window-all-closed', () => shutdown(0));
	app.on('before-quit', (event) => {
		if (shuttingDown) return;
		event.preventDefault();
		shutdown(0);
	});
	app.on('render-process-gone', handleRenderProcessGone);

	await app.whenReady();
	Menu.setApplicationMenu(null);

	logger.write(`starting First Person Tales ${app.getVersion()}`, {
		packaged,
		rootDir,
		electron: process.versions.electron,
		chrome: process.versions.chrome
	});

	const dataFolderProblem = probeDataFolder();
	if (profileProblem || dataFolderProblem) {
		const error = profileProblem ?? probeDataFolderError;
		logger.write('the game folder is not writable', error);
		dialog.showMessageBoxSync({
			type: 'error',
			title: 'First Person Tales',
			message: 'The game folder is read-only.',
			detail:
				`${rootDir}\n\n` +
				`${error?.message ?? error}\n\n` +
				'Move the whole folder somewhere you can write, for example Documents, ' +
				'and start FirstPersonTales.exe again.'
		});
		app.exit(1);
		return;
	}
	warnAboutFolderLocation();
	// Must run before the window exists: Chromium reads the profile dictionaries
	// when the session's spell checker starts.
	installSpellChecker();

	try {
		httpServer = await startServer();
	} catch (error) {
		logger.write('the local server could not start', error);
		dialog.showMessageBoxSync({
			type: 'error',
			title: 'First Person Tales',
			message: 'The game could not start.',
			detail: String(error?.stack ?? error)
		});
		app.exit(1);
		return;
	}

	createWindow();
}

/** Create and remove a file in data/ before touching anything else. */
function probeDataFolder() {
	try {
		fs.mkdirSync(dataDir, { recursive: true });
		const probe = path.join(dataDir, `.write-probe-${process.pid}-${Date.now()}`);
		fs.writeFileSync(probe, 'ok', 'utf-8');
		fs.rmSync(probe, { force: true });
		return false;
	} catch (error) {
		probeDataFolderError = error;
		return true;
	}
}

/** Warn (do not block) about folders that sync or virtualize files. */
function warnAboutFolderLocation() {
	const warnings = [];
	if (/onedrive|dropbox|google drive|yandexdisk/i.test(rootDir)) {
		warnings.push(
			'The game folder is inside a cloud-synced folder. Syncing can lock files ' +
				'while the game writes them.'
		);
	}
	if (profileDir.length > 170) {
		warnings.push(
			`The game folder path is ${profileDir.length} characters long. Windows limits ` +
				'paths to 260 characters, and the browser profile may fail to start.'
		);
	}
	if (warnings.length === 0) return;
	logger.write('game folder warning', warnings.join(' '));
	dialog.showMessageBoxSync({
		type: 'warning',
		title: 'First Person Tales',
		message: 'The game folder may cause problems.',
		detail: warnings.join('\n\n'),
		buttons: ['Continue']
	});
}

/**
 * English spell checking with a dictionary that travels with the build.
 * Chromium keeps the dictionary and the words a player adds in the browser
 * profile, so everything lands under data/ and disappears with the game folder.
 */
function installSpellChecker() {
	try {
		if (!fs.existsSync(spellCheckerDictionaryPath)) {
			if (fs.existsSync(bundledDictionaryPath)) {
				fs.mkdirSync(spellCheckerDictionaryDir, { recursive: true });
				fs.copyFileSync(bundledDictionaryPath, spellCheckerDictionaryPath);
				logger.write('installed the bundled en-US dictionary');
			} else {
				logger.write('the bundled en-US dictionary is missing', bundledDictionaryPath);
			}
		}
	} catch (error) {
		logger.write('the bundled dictionary could not be installed', error);
	}

	const ses = session.defaultSession;
	ses.setSpellCheckerLanguages([SPELLCHECK_LANGUAGE]);
	ses.on('spellcheck-dictionary-initialized', (_event, language) => {
		logger.write(`spell checker ready: ${language}`);
	});
	ses.on('spellcheck-dictionary-download-begin', (_event, language) => {
		logger.write(`downloading the ${language} dictionary`);
	});
	ses.on('spellcheck-dictionary-download-failure', (_event, language, error) => {
		// Nothing is underlined without a dictionary, so a failure must be visible.
		logger.write(`the ${language} dictionary could not be downloaded`, error);
	});
}

/** Own http.Server around adapter-node's handler, bound to a free local port. */
async function startServer() {
	const started = await new Promise((resolve, reject) => {
		const server = http.createServer((request, response) => {
			void serve(request, response);
		});
		server.on('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			if (!address || typeof address === 'string') {
				server.close();
				reject(new Error('The local server did not report its port'));
				return;
			}
			const port = address.port;
			origin = expectedOrigin(port);
			// adapter-node reads ORIGIN while its module is evaluated, so these
			// assignments must happen before the dynamic import below. The explicit
			// comparison after import makes a wrong value a hard startup failure
			// instead of a silently weaker Origin check (docs/desktop-v2.md, 19).
			process.env.ORIGIN = origin;
			process.env.RPG_ROOT_DIR = rootDir;
			process.env.RPG_DESKTOP = '1';

			const keyStore = createKeyStore({
				safeStorage,
				filePath: path.join(dataDir, 'key.bin'),
				logger
			});
			if (keyStore) {
				globalThis.__RPG_KEY_STORE__ = keyStore;
			} else {
				logger.write('API key storage is unavailable; only VENICE_API_KEY is accepted');
			}
			globalThis.__RPG_DESKTOP__ = {
				isDesktop: true,
				version: app.getVersion(),
				openDataFolder: async () => {
					const problem = await shell.openPath(dataDir);
					if (problem) throw new Error(problem);
				}
			};

			const entry = path.join(appDir, 'build', 'handler.js');
			if (!fs.existsSync(entry)) {
				server.close();
				reject(
					new Error(
						`${entry} is missing. Run "npm run build" before starting the desktop app.`
					)
				);
				return;
			}
			import(pathToFileURL(entry).href)
				.then((module) => {
					if (typeof module.handler !== 'function') {
						throw new Error(`${entry} does not export a request handler`);
					}
					assertLocalOrigin(port, process.env.ORIGIN);
					handler = module.handler;
					logger.write(`local server listening on ${origin}`);
					resolve(server);
				})
				.catch((error) => {
					server.close();
					reject(error);
				});
		});
	});
	return started;
}

async function serve(request, response) {
	if (!handler) {
		response.statusCode = 503;
		response.end('The local server is still starting');
		return;
	}
	try {
		await handler(request, response);
	} catch (error) {
		logger.write(`${request.method} ${request.url} failed`, error);
		if (!response.headersSent) {
			response.statusCode = 500;
			response.setHeader('Content-Type', 'application/json; charset=utf-8');
			response.end(JSON.stringify({ detail: 'Internal server error' }));
		} else {
			response.destroy();
		}
	}
}

function createWindow() {
	const bounds = windowBounds(
		readWindowState(windowStatePath),
		screen.getAllDisplays(),
		{ width: 1280, height: 880 }
	);
	// In smoke mode the window stays hidden: the run checks the server, the key
	// round trip and the shutdown path without flashing a window on screen.
	const window = new BrowserWindow({
		...bounds,
		minWidth: 940,
		minHeight: 600,
		show: false,
		backgroundColor: '#101219',
		title: 'First Person Tales',
		autoHideMenuBar: true,
		webPreferences: {
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			spellcheck: true,
			devTools: !packaged
		}
	});
	mainWindow = window;

	installWindowGuards(window);
	window.once('ready-to-show', () => {
		if (smokeMode || holdMs !== null) return;
		window.show();
		window.focus();
	});
	window.on('close', () => {
		try {
			saveWindowState(windowStatePath, window.getNormalBounds());
		} catch {
			// Remembered geometry is optional.
		}
	});
	window.on('closed', () => {
		if (mainWindow === window) mainWindow = null;
	});
	window.webContents.on('did-finish-load', () => {
		logger.write('game window loaded');
		if (smokeMode) void runSmoke(window, smokeMode);
		else if (holdMs !== null) {
			logger.write(`holding the window open for ${holdMs} ms`);
			setTimeout(() => shutdown(0), holdMs);
		}
	});
	window.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
		if (!isMainFrame || code === -3) return;
		logger.write('the game window failed to load', { code, description, url });
		dialog.showErrorBox(
			'First Person Tales',
			`The game window could not load.\n\n${description} (${code})`
		);
		shutdown(1);
	});

	void window.loadURL(origin);
}

function installWindowGuards(window) {
	const contents = window.webContents;
	contents.on('will-attach-webview', (event) => event.preventDefault());
	contents.setWindowOpenHandler(({ url }) => {
		openExternal(url);
		return { action: 'deny' };
	});
	contents.on('will-navigate', (event, url) => {
		if (url === origin || url.startsWith(`${origin}/`)) return;
		event.preventDefault();
		openExternal(url);
	});
	// Electron has no context menu of its own, and without one the API key
	// cannot be pasted with the right mouse button (docs/desktop-v2.md, 5).
	contents.on('context-menu', (_event, params) => {
		const template = [];
		if (params.isEditable) {
			if (params.misspelledWord) {
				const suggestions = params.dictionarySuggestions.slice(0, 5);
				for (const suggestion of suggestions) {
					template.push({
						label: suggestion,
						click: () => contents.replaceMisspelling(suggestion)
					});
				}
				if (suggestions.length === 0) {
					template.push({ label: 'No spelling suggestions', enabled: false });
				}
				template.push({ type: 'separator' });
				template.push({
					label: `Add "${params.misspelledWord}" to the dictionary`,
					click: () => contents.session.addWordToSpellCheckerDictionary(params.misspelledWord)
				});
				template.push({ type: 'separator' });
			}
			template.push(
				{ role: 'cut' },
				{ role: 'copy' },
				{ role: 'paste' },
				{ type: 'separator' },
				{ role: 'selectAll' }
			);
		} else if (params.selectionText.trim()) {
			template.push({ role: 'copy' }, { type: 'separator' }, { role: 'selectAll' });
		} else {
			return;
		}
		Menu.buildFromTemplate(template).popup({ window });
	});
}

function openExternal(url) {
	if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url)) {
		void shell.openExternal(url);
	}
}

function focusMainWindow() {
	logger.write('a second launch reached the running copy; focusing the first window');
	if (!mainWindow || mainWindow.isDestroyed()) return;
	if (mainWindow.isMinimized()) mainWindow.restore();
	if (!mainWindow.isVisible()) mainWindow.show();
	mainWindow.focus();
}

function handleRenderProcessGone(_event, _contents, details) {
	logger.write('the renderer process is gone', details);
	if (shuttingDown || details.reason === 'clean-exit') return;
	if (process.argv.includes('--disable-gpu')) {
		dialog.showErrorBox(
			'First Person Tales',
			'The window stopped unexpectedly. Please report this at ' +
				'https://github.com/ElunGR/first-person-tales/issues'
		);
		shutdown(1);
		return;
	}
	// Old GPU drivers can leave a blank window; retry once without the GPU.
	logger.write('restarting with GPU acceleration disabled');
	app.relaunch({
		args: [...process.argv.slice(1).filter((argument) => argument !== '--disable-gpu'), '--disable-gpu']
	});
	app.exit(0);
}

/** Close the window, stop the local server and exit; safe to call twice. */
function shutdown(exitCode = 0) {
	if (shuttingDown) return;
	shuttingDown = true;
	const window = mainWindow;
	mainWindow = null;
	if (window && !window.isDestroyed()) {
		try {
			window.destroy();
		} catch {
			// Already gone.
		}
	}
	const finish = () => app.exit(exitCode);
	if (!httpServer) {
		finish();
		return;
	}
	const timer = setTimeout(finish, 2500);
	timer.unref?.();
	try {
		// An in-flight narrator turn holds its socket; closing it lets the
		// process exit instead of waiting for a provider answer (R2).
		httpServer.closeAllConnections();
	} catch {
		// Older runtimes: close() below still stops new connections.
	}
	httpServer.close(() => {
		clearTimeout(timer);
		finish();
	});
}

/**
 * Verification hook for CI and manual checks, never used by a normal launch:
 * --smoke-test reads the API, stores a throwaway key and reads it back;
 * --smoke-verify only reads it back after a restart.
 */
async function runSmoke(window, mode) {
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
			const ui = { settings_opened: false, game_data: false, open_game_data: false, clear_service: false, clear_game: false, forget_key: false };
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
