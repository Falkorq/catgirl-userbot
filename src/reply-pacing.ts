import { setTimeout as sleep } from "node:timers/promises"
import { throwIfAborted } from "./lifecycle.js"

// A pasted link or code block is not typed one character at a time.
export function composingMs(text: string, tempo: number): number {
	const prose = text
		.replace(
			/\x60\x60\x60[\s\S]*?\x60\x60\x60|\x60[^\x60\n]+\x60|https?:\/\/\S+|www\.\S+/giu,
			" вставка ",
		)
		.replace(/(^|\s)[@#]\S+/gu, " имя ")
	const words = prose.match(/[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*/gu) ?? []
	if (!words.length) return text.trim() ? 850 : 0
	const extra = words.reduce((n, w) => n + Math.min(5, Math.max(0, w.length - 7)), 0)
	const rate = 1470 + 420 * Math.max(0, Math.min(1, tempo))
	return Math.round(650 + rate * words.length + 70 * extra)
}

const withdrawReply = /^(?:юки[ ,!]+)?(?:стоп[ ,!.]+)?(?:не отвечай|уже не надо)[.!) ]*$/iu

export function createReplyInterrupts() {
	const topics = new Map<string, AbortController>()
	const withdrawals = new Map<string, number>()
	function interrupt(topic: string) {
		topics.get(topic)?.abort()
		const controller = new AbortController()
		topics.set(topic, controller)
		return controller.signal
	}
	// New input can end the optional thinking pause. Only an explicit withdrawal suppresses
	// unsent ordinary replies from the same speaker, through this message ID.
	interrupt.withdraw = (topic: string, sender: string, id: number, text: string) => {
		if (!withdrawReply.test(text.trim())) return false
		const key = `${topic}:${sender}`
		const latest = Math.max(id, withdrawals.get(key) ?? 0)
		withdrawals.delete(key)
		withdrawals.set(key, latest)
		if (withdrawals.size > 256) withdrawals.delete(withdrawals.keys().next().value!)
		return true
	}
	interrupt.withdrawn = (topic: string, sender: string, id: number) =>
		(withdrawals.get(`${topic}:${sender}`) ?? 0) >= id
	return interrupt
}

type Options = {
	receivedAt: number
	maxSec: number
	signal: AbortSignal
	interrupted: AbortSignal
	withdrawn?: () => boolean
	typing: () => Promise<void>
	now?: () => number
	tempo?: number
	wait?: (ms: number, signal: AbortSignal) => Promise<void>
}

export function createReplyPacer(options: Options) {
	const now = options.now ?? (() => performance.now())
	const wait = options.wait ?? ((ms, signal) => sleep(ms, undefined, { signal }))
	const tempo = options.tempo ?? Math.random()
	const limit = options.receivedAt + options.maxSec * 1000
	const stop = AbortSignal.any([options.signal, options.interrupted])
	let first = true
	let typingBusy = false
	let typingFailed = false
	let waitedMs = 0
	let deliveredAt: number | undefined

	// Generation time can pay for the first bubble only. A later one cannot
	// have been typed before the preceding send returned successfully.
	const gap = (text: string) =>
		options.maxSec > 0
			? Math.min(6500, Math.max(1400, Math.round(800 + composingMs(text, tempo) * 0.32)))
			: 0

	function planParts(lines: string[]) {
		if (lines.length < 2 || options.maxSec <= 0) return lines
		const parts = [...lines]
		if (/:$/u.test(parts[0])) parts.splice(0, 2, parts.slice(0, 2).join("\n"))
		// Keep a busy chat to one main thought and at most one follow-up.
		// If the model has spent the budget already, keep the whole reply together.
		const available = limit - now()
		const max = options.interrupted.aborted ? (deliveredAt === undefined ? 2 : 1) : parts.length
		while (
			parts.length > 1 &&
			(parts.length > max ||
				parts.slice(deliveredAt === undefined ? 1 : 0).reduce((sum, s) => sum + gap(s), 0) >
					available)
		) {
			parts.splice(-2, 2, parts.slice(-2).join("\n"))
		}
		return parts
	}

	function indicate() {
		if (typingBusy || typingFailed || options.signal.aborted || options.withdrawn?.()) return
		typingBusy = true
		// Best effort only. Never hold a finished message behind a typing RPC.
		void options
			.typing()
			.catch(() => {
				typingFailed = true
			})
			.finally(() => {
				typingBusy = false
			})
	}

	async function beforePart(text: string, following: readonly string[] = []) {
		throwIfAborted(options.signal)
		const start = now()
		const from = first ? options.receivedAt : start
		first = false
		const reserve = following.reduce((sum, s) => sum + gap(s), 0)
		const deadline = Math.min(limit - reserve, from + composingMs(text, tempo))
		const earliest = deliveredAt === undefined ? start : deliveredAt + gap(text)
		try {
			let nextTyping = start
			while (!options.signal.aborted && !options.withdrawn?.()) {
				const at = now()
				const wakeable = !stop.aborted && deadline - at >= 200
				const remaining = Math.max(earliest - at, wakeable ? deadline - at : 0)
				if (remaining <= 0) break
				if (remaining >= 500 && at >= nextTyping) {
					indicate()
					nextTyping = at + 4000
				}
				// Once interrupted, check withdrawals while keeping only the
				// minimum inter-message spacing. Shutdown always cancels the wait.
				try {
					await wait(
						Math.min(stop.aborted ? 200 : 4000, Math.ceil(remaining)),
						stop.aborted ? options.signal : stop,
					)
				} catch (error) {
					if (!stop.aborted) throw error
				}
			}
		} finally {
			waitedMs += Math.max(0, now() - start)
		}
		throwIfAborted(options.signal)
	}
	return {
		planParts,
		delivered() {
			deliveredAt = now()
		},
		beforePart,
		get waitedMs() {
			return waitedMs
		},
	}
}
