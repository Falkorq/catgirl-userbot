export type ConnectionWatchdogLogger = {
	info?: (message: string) => void
	warn?: (message: string) => void
}

export type ConnectionWatchdogOptions = {
	/** Returns true only when the client answered a real round-trip probe. */
	probe: () => Promise<boolean>
	/** Called when the failure streak reaches the threshold. */
	onDead: (reason: string) => Promise<void> | void
	intervalMs?: number
	timeoutMs?: number
	failuresBeforeDead?: number
	/** Lets the owner stop the watchdog without calling stop() (e.g. account abort). */
	stopped?: () => boolean
	log?: ConnectionWatchdogLogger
}

export type ConnectionWatchdog = {
	stop: () => void
	checkNow: () => Promise<boolean>
}

export const CONNECTION_WATCHDOG_INTERVAL_MS = 60_000
export const CONNECTION_WATCHDOG_TIMEOUT_MS = 10_000
export const CONNECTION_WATCHDOG_FAILURES_BEFORE_DEAD = 2

type ProbeResult = { ok: true } | { ok: false; reason: string }

async function probeWithTimeout(
	probe: () => Promise<boolean>,
	timeoutMs: number,
): Promise<ProbeResult> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`probe timed out after ${timeoutMs}ms`)), timeoutMs)
		})
		const value = await Promise.race([probe(), timeout])
		return value === true ? { ok: true } : { ok: false, reason: "probe returned false" }
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) }
	} finally {
		if (timer) clearTimeout(timer)
	}
}

/**
 * GramJS sends keepalives, but the cached connection flag can stay true when
 * requests stall. Verify a separate round-trip before asking for recovery.
 */
export function createConnectionWatchdog(options: ConnectionWatchdogOptions): ConnectionWatchdog {
	const intervalMs = Math.max(1_000, options.intervalMs ?? CONNECTION_WATCHDOG_INTERVAL_MS)
	const timeoutMs = Math.max(100, options.timeoutMs ?? CONNECTION_WATCHDOG_TIMEOUT_MS)
	const failuresBeforeDead = Math.max(
		1,
		options.failuresBeforeDead ?? CONNECTION_WATCHDOG_FAILURES_BEFORE_DEAD,
	)
	let stopped = false
	let checking = false
	let recovering = false
	let failures = 0

	const isStopped = (): boolean => stopped || options.stopped?.() === true

	const checkNow = async (): Promise<boolean> => {
		if (isStopped() || checking || recovering) return true
		checking = true
		let result: ProbeResult
		try {
			result = await probeWithTimeout(options.probe, timeoutMs)
		} finally {
			checking = false
		}
		if (isStopped()) return true
		if (result.ok) {
			failures = 0
			return true
		}

		failures += 1
		options.log?.warn?.(
			`[telegram-userbot] Connection watchdog: probe failed (${failures}/${failuresBeforeDead}): ${result.reason}`,
		)
		if (failures < failuresBeforeDead) return false

		failures = 0
		recovering = true
		try {
			await options.onDead(result.reason)
		} catch (error) {
			options.log?.warn?.(
				`[telegram-userbot] Connection watchdog: recovery failed: ${error instanceof Error ? error.message : String(error)}`,
			)
		} finally {
			recovering = false
		}
		return false
	}

	const timer = setInterval(() => {
		void checkNow()
	}, intervalMs)
	timer.unref?.()

	return {
		checkNow,
		stop: () => {
			stopped = true
			clearInterval(timer)
		},
	}
}
