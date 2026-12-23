/** Promise-chain mutex serializing session mutations across routes. */
export class Mutex {
	private tail: Promise<void> = Promise.resolve();

	runExclusive<T>(fn: () => T | Promise<T>): Promise<T> {
		const previous = this.tail;
		let release!: () => void;
		this.tail = new Promise<void>((resolve) => {
			release = resolve;
		});
		return previous.then(async () => {
			try {
				return await fn();
			} finally {
				release();
			}
		});
	}
}

/** Shared lock for every session mutation. */
export const sessionLock = new Mutex();
