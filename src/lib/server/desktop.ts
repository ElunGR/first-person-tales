/**
 * The only contact point between the SvelteKit server and the Electron shell.
 *
 * electron/main.cjs publishes a plain object on globalThis before it imports
 * build/handler.js, because a dynamic import of build chunks from the main
 * process would create a second module instance. Outside the desktop build the
 * bridge is absent and the UI hides the desktop-only actions.
 */

export interface DesktopBridge {
	readonly isDesktop: true;
	readonly version?: string;
	/** Open the game data folder in the system file manager. */
	openDataFolder(): Promise<void>;
}

interface DesktopGlobal {
	__RPG_DESKTOP__?: DesktopBridge;
}

/**
 * The bridge object, or null in a browser build / automated tests. A bridge is
 * only trusted when it exposes the one method the server calls.
 */
export function desktopBridge(): DesktopBridge | null {
	const bridge = (globalThis as DesktopGlobal).__RPG_DESKTOP__;
	if (
		bridge &&
		bridge.isDesktop === true &&
		typeof bridge.openDataFolder === 'function'
	) {
		return bridge;
	}
	return null;
}

export function isDesktopApp(): boolean {
	return desktopBridge() !== null;
}
