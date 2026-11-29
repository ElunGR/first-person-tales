/** Domain error with the HTTP status its message should be returned with. */
export class AppError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = 'AppError';
		this.status = status;
	}
}
