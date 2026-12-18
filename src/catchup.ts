import {
	CATCHUP_MAX_RECENT_PER_CHAT,
	CATCHUP_STORE_MAX_ENTRIES,
	type CatchUpState,
} from "./catchup-store.js"
import { chatIdsMatch, normalizeChatId } from "./config.js"
import { raceWithAbort, throwIfAborted } from "./lifecycle.js"

export type CatchUpTracker = ReturnType<typeof createCatchUpTracker>

/** Publication needs a complete read on the current connection. A late
 * response from an earlier connection cannot restore readiness. */
export function createHistoryReadiness() {
	let ready = new Set<string>()
	return {
		has: (chatId: string) => ready.has(chatId),
		reset() {
			ready = new Set()
		},
		begin(chatId: string) {
			const connection = ready
			connection.delete(chatId)
			return () => connection.add(chatId)
		},
	}
}

/** Match a configured slot without logging usernames, chat IDs or raw RPC payloads. */
export function describeHistoryFailure(
	chatId: string,
	groupKeys: string[],
	error: unknown,
): { label: string; reason?: string } {
	const index = chatId.startsWith("-")
		? groupKeys.findIndex((key) => chatIdsMatch(key, chatId))
		: -1
	const label = index >= 0 ? `group #${index + 1}` : chatId.startsWith("-") ? "group" : "DM"
	const message = String(error)
	const rpc = message.match(
		/\b(CHAT_ID_INVALID|CHANNEL_PRIVATE|PEER_ID_INVALID|CHANNEL_INVALID)\b/i,
	)
	if (rpc) return { label, reason: rpc[1].toUpperCase() }
	if (/could not find the input entity/i.test(message)) return { label, reason: "peer unavailable" }
	if (/peer type or ID mismatch/i.test(message)) return { label, reason: "peer mismatch" }
	return { label }
}

/**
 * Live delivery can jump over a missing message. Only a completed history scan
 * can advance an existing cursor. Retain the IDs already handled beyond it,
 * including across restarts, until a scan covers them.
 */
export function createCatchUpTracker(initial?: CatchUpState) {
	const cursors = new Map(initial?.cursors)
	const recent = new Map<string, Set<number>>()
	for (const [chatId, ids] of initial?.recent ?? []) {
		if (cursors.has(chatId)) recent.set(chatId, new Set(ids))
	}

	function deleteChat(chatId: string): void {
		const key = normalizeChatId(chatId)
		cursors.delete(key)
		recent.delete(key)
	}

	function trim(): void {
		while (cursors.size > CATCHUP_STORE_MAX_ENTRIES) {
			const oldest = cursors.keys().next().value
			if (oldest === undefined) break
			cursors.delete(oldest)
			recent.delete(oldest)
		}
	}
	trim()

	function seed(chatId: string, id: number): boolean {
		const key = normalizeChatId(chatId)
		if (!key || !Number.isSafeInteger(id) || id <= 0 || cursors.has(key)) return false
		cursors.set(key, id)
		trim()
		return true
	}

	function hasRecent(chatId: string, id: number): boolean {
		return recent.get(normalizeChatId(chatId))?.has(id) === true
	}

	function hasSeen(chatId: string, id: number): boolean {
		const key = normalizeChatId(chatId)
		return id <= (cursors.get(key) ?? 0) || hasRecent(key, id)
	}

	function markSeen(chatId: string, id: number): boolean {
		const key = normalizeChatId(chatId)
		if (!key || !Number.isSafeInteger(id) || id <= 0) return false
		const cursor = cursors.get(key)
		if (cursor === undefined) return seed(key, id)
		if (id <= cursor || hasRecent(key, id)) return false
		const ids = recent.get(key) ?? new Set<number>()
		ids.add(id)
		if (ids.size > CATCHUP_MAX_RECENT_PER_CHAT) {
			const oldest = ids.values().next().value
			if (oldest !== undefined) ids.delete(oldest)
		}
		recent.set(key, ids)
		// Keep active chats when the bounded store has to evict a chat.
		cursors.delete(key)
		cursors.set(key, cursor)
		return true
	}

	function commit(chatId: string, id: number): boolean {
		const key = normalizeChatId(chatId)
		const previous = cursors.get(key)
		if (previous === undefined || !Number.isSafeInteger(id) || id <= previous) return false
		cursors.set(key, id)
		const ids = recent.get(key)
		if (ids) {
			for (const seen of ids) {
				if (seen <= id) ids.delete(seen)
			}
			if (ids.size === 0) recent.delete(key)
		}
		return true
	}

	return { cursors, recent, seed, hasRecent, hasSeen, markSeen, commit, delete: deleteChat }
}

type HistoryQuery = { limit: number; minId: number; reverse: true }

type ScanOptions<T> = {
	tracker: CatchUpTracker
	chatId: string
	signal?: AbortSignal
	fetchPage: (query: HistoryQuery) => Promise<readonly T[]>
	/** Reject or return false to leave this page uncommitted. */
	onPage: (messages: T[]) => Promise<void> | Promise<boolean | undefined> | void | boolean
	onCommit?: () => void | Promise<void>
	pageSize?: number
	maxPages?: number
	timeoutMs?: number
}

async function readPage<T>(options: ScanOptions<T>, query: HistoryQuery): Promise<readonly T[]> {
	const timeoutMs = Math.max(1, options.timeoutMs ?? 10_000)
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new Error(`Catch-up timed out after ${timeoutMs}ms`)),
				timeoutMs,
			)
		})
		return await raceWithAbort(Promise.race([options.fetchPage(query), timeout]), options.signal)
	} finally {
		if (timer) clearTimeout(timer)
	}
}

/**
 * Fetch oldest unseen history first and put a budget on each chat per poll.
 * The caller decides which messages are actionable and tracks individual
 * deliveries while processing a page. An aborted or failed page is retried.
 * Return true only upon reaching the end of the available history.
 */
export async function scanCatchUpPages<T extends { id: number }>(
	options: ScanOptions<T>,
): Promise<boolean> {
	const { tracker, signal } = options
	const chatId = normalizeChatId(options.chatId)
	const limit = Math.max(1, Math.min(100, Math.floor(options.pageSize ?? 50)))
	const maxPages = Math.max(1, Math.floor(options.maxPages ?? 3))
	for (let page = 0; page < maxPages; page++) {
		throwIfAborted(signal)
		const minId = tracker.cursors.get(chatId)
		if (minId === undefined) return false
		const messages = await readPage(options, { minId, limit, reverse: true })
		throwIfAborted(signal)
		if (tracker.cursors.get(chatId) !== minId) return false
		let high = minId
		const fresh = new Map<number, T>()
		for (const message of messages) {
			if (!Number.isSafeInteger(message.id) || message.id <= minId) continue
			high = Math.max(high, message.id)
			if (!tracker.hasRecent(chatId, message.id)) fresh.set(message.id, message)
		}
		if (high === minId) return messages.length < limit
		if (fresh.size) {
			const ordered = [...fresh.values()].sort((a, b) => a.id - b.id)
			const accepted = await raceWithAbort(Promise.resolve(options.onPage(ordered)), signal)
			if (accepted === false) return false
		}
		throwIfAborted(signal)
		if (tracker.cursors.get(chatId) !== minId || !tracker.commit(chatId, high)) return false
		await options.onCommit?.()
		if (messages.length < limit) return true
	}
	return false
}
