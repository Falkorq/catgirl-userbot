export class TelegramUserbotAbortError extends Error {
	constructor(message = "Telegram userbot operation aborted") {
		super(message)
		this.name = "TelegramUserbotAbortError"
	}
}

export function isAbortError(error: unknown): boolean {
	return (
		error instanceof TelegramUserbotAbortError ||
		(error instanceof Error &&
			(error.name === "AbortError" || error.name === "TelegramUserbotAbortError"))
	)
}

export function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw new TelegramUserbotAbortError()
}

/**
 * Races a promise with an AbortSignal without leaking an unhandled rejection
 * when the underlying operation settles after the abort wins.
 */
export async function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return await promise
	if (signal.aborted) {
		// Keep a handler attached so a late rejection remains handled.
		void promise.catch(() => {})
		throw new TelegramUserbotAbortError()
	}

	return await new Promise<T>((resolve, reject) => {
		let settled = false
		const finish = (): boolean => {
			if (settled) return false
			settled = true
			signal.removeEventListener("abort", handleAbort)
			return true
		}
		const handleAbort = (): void => {
			if (!finish()) return
			void promise.catch(() => {})
			reject(new TelegramUserbotAbortError())
		}
		signal.addEventListener("abort", handleAbort, { once: true })
		if (signal.aborted) handleAbort()
		promise.then(
			(value) => {
				if (finish()) resolve(value)
			},
			(error) => {
				if (finish()) reject(error)
			},
		)
	})
}

export function clampConnectionRetries(value: unknown, fallback = 5): number {
	const parsed = typeof value === "number" ? value : Number(value)
	if (!Number.isFinite(parsed)) return fallback
	return Math.min(10, Math.max(1, Math.floor(parsed)))
}
