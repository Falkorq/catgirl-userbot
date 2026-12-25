import { setTimeout as delay } from "node:timers/promises"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { sourceChannel } from "./comment-thread.js"
import { isGroupChatAllowed, isGroupSenderAllowed, type PluginConfig } from "./config.js"
import { raceWithAbort } from "./lifecycle.js"
import type { PendingPostCommentRetry, PostCommentStore } from "./post-comment-store.js"

const canonical = /^-100[1-9]\d{0,14}$/u
const positive = (id: unknown): id is number =>
	typeof id === "number" && Number.isSafeInteger(id) && id > 0 && id <= 0x7fffffff

export function postSource(cfg: PluginConfig, room: string) {
	const g = cfg.groups[room],
		id = g?.autoCommentChannelId
	if (
		!Object.hasOwn(cfg.groups, room) ||
		!canonical.test(room) ||
		typeof id !== "string" ||
		!canonical.test(id) ||
		id === room ||
		g.replyToChannelComments !== true ||
		!positive(g.autoCommentFrom) ||
		!cfg.autonomy.enabled ||
		!cfg.autonomy.chats.includes(room) ||
		cfg.autonomy.disabledChats.includes(room) ||
		!isGroupChatAllowed(cfg, room) ||
		!isGroupSenderAllowed(cfg, room, id)
	)
		return
	return id
}

export function postOrigin(m: Api.Message, room: string, source: string) {
	if (
		!(m instanceof Api.Message) ||
		!(m.peerId instanceof Api.PeerChannel) ||
		`-100${m.peerId.channelId}` !== room ||
		!positive(m.id) ||
		m.post ||
		sourceChannel(m) !== source
	)
		return
	const id = m.fwdFrom?.savedFromMsgId ?? m.fwdFrom?.channelPost
	const album = m.groupedId?.toString()
	if (!positive(id) || (album !== undefined && !/^-?[1-9]\d{0,19}$/u.test(album))) return
	return { id, album, key: [room, source, album ? `album-${album}` : `post-${id}`].join(":") }
}

export function freshPost(m: Api.Message, from: number, now = Date.now()) {
	return (
		Number.isSafeInteger(m.date) &&
		m.date >= from &&
		m.date * 1000 <= now + 30_000 &&
		now - m.date * 1000 < 86_400_000
	)
}

export async function verifyPostLink(
	client: TelegramClient,
	peer: Api.TypeInputPeer,
	room: string,
	source: string,
	signal: AbortSignal,
) {
	if (
		!(peer instanceof Api.InputPeerChannel) ||
		`-100${peer.channelId}` !== room ||
		room === source ||
		signal.aborted
	)
		return false
	const result = await raceWithAbort(
		client.invoke(new Api.channels.GetFullChannel({ channel: peer })),
		AbortSignal.any([signal, AbortSignal.timeout(9000)]),
	)
	const info = result.fullChat
	const group = result.chats.find((c) => String(c.id) === String(peer.channelId))
	return (
		group instanceof Api.Channel &&
		!!group.megagroup &&
		!group.broadcast &&
		!group.left &&
		!group.min &&
		!group.adminRights?.anonymous &&
		info instanceof Api.ChannelFull &&
		(!info.defaultSendAs || info.defaultSendAs instanceof Api.PeerUser) &&
		String(info.id) === String(peer.channelId) &&
		`-100${info.linkedChatId}` === source
	)
}

export type PostTask = {
	room: string
	source: string
	key: string
	root: Api.Message
	rows: Api.Message[]
}
type Outcome = "sent" | "skipped" | "unknown" | "failed"
type Deps = {
	config: PluginConfig
	store: PostCommentStore
	signal: AbortSignal
	allowed: (room: string, source: string) => boolean
	read: (room: string, ids: number[], signal: AbortSignal) => Promise<readonly Api.Message[]>
	compose: (task: PostTask, recent: string[], signal: AbortSignal) => Promise<string | undefined>
	send: (
		task: PostTask,
		text: string,
		stillCurrent: () => boolean,
		signal: AbortSignal,
	) => Promise<Outcome>
	notify: (outcome: Outcome | "unavailable") => void
	wait?: (ms: number, signal: AbortSignal) => Promise<void>
	now?: () => number
}
export function postFingerprint(rows: Api.Message[]) {
	return JSON.stringify(
		rows.map((m) => [
			m.id,
			m.editDate,
			m.message,
			m.media?.className,
			m.media instanceof Api.MessageMediaPhoto
				? String(m.media.photo?.id)
				: m.media instanceof Api.MessageMediaDocument
					? String(m.media.document?.id)
					: m.media instanceof Api.MessageMediaPoll
						? String(m.media.poll?.id)
						: undefined,
		]),
	)
}

function retryKey(room: string, source: string, originId: number, album?: string) {
	return [room, source, album ? `album-${album}` : `post-${originId}`].join(":")
}

function restoreRetryMessage(entry: PendingPostCommentRetry): Api.Message | undefined {
	const roomId = /^-100([1-9]\d{0,14})$/u.exec(entry.room)?.[1]
	const sourceId = /^-100([1-9]\d{0,14})$/u.exec(entry.source)?.[1]
	if (!roomId || !sourceId) return
	const sourcePeer = new Api.PeerChannel({ channelId: bigInt(sourceId) })
	return new Api.Message({
		id: entry.messageId,
		date: entry.messageDate,
		peerId: new Api.PeerChannel({ channelId: bigInt(roomId) }),
		fromId: sourcePeer,
		fwdFrom: new Api.MessageFwdHeader({
			fromId: sourcePeer,
			channelPost: entry.originId,
			date: entry.messageDate,
		}),
		message: "",
		...(entry.album ? { groupedId: bigInt(entry.album) } : {}),
	})
}

export function createPostComments(o: Deps) {
	const pending = new Map<string, Promise<boolean>>()
	const tails = new Map<string, Promise<unknown>>()
	const recent = new Map<string, string[]>()
	const now = o.now ?? Date.now
	const wait = o.wait ?? ((ms, signal) => delay(ms, undefined, { signal }))
	const retryAt = new Map<
		string,
		{ at: number; attempts: number; message: Api.Message; room: string }
	>()
	async function clearPersistedRetry(key: string): Promise<void> {
		retryAt.delete(key)
		await o.store.deleteRetry(key).catch(() => {})
	}
	function persistRetry(
		key: string,
		room: string,
		source: string,
		originId: number,
		message: Api.Message,
		album: string | undefined,
		attempts: number,
		nextAt: number,
	): Promise<void> {
		return o.store
			.saveRetry({
				key,
				room,
				source,
				originId,
				messageId: message.id,
				messageDate: Math.floor(Number(message.date)),
				...(album !== undefined ? { album } : {}),
				attempts,
				nextAt,
			})
			.catch(() => {})
	}
	function accept(m: Api.Message, room: string): Promise<boolean> | undefined {
		const source = postSource(o.config, room)
		if (!source) return
		const origin = postOrigin(m, room, source)
		const from = o.config.groups[room].autoCommentFrom!
		if (!origin || !freshPost(m, from, now())) return
		const { key, album } = origin
		if (o.store.has(key)) {
			void clearPersistedRetry(key)
			return Promise.resolve(true)
		}
		const active = pending.get(key)
		if (active) return active
		const retry = retryAt.get(key)
		if (retry && retry.at > now()) return Promise.resolve(false)
		const intent = retry ?? { at: now(), attempts: 0, message: m, room }
		if (!retry) {
			retryAt.set(key, intent)
			if (retryAt.size > 256) {
				const oldest = retryAt.keys().next().value
				if (oldest !== undefined) void clearPersistedRetry(oldest)
			}
		}
		// Persist the pending intent before any wait or cursor commit. With a
		// validated SQLite store this write happens synchronously inside saveRetry.
		void persistRetry(key, room, source, origin.id, m, album, intent.attempts, intent.at)
		const current = () => !o.signal.aborted && freshPost(m, from, now()) && o.allowed(room, source)
		const work = async () => {
			if (o.store.has(key)) return true
			if (!current()) return false
			const signal = AbortSignal.any([o.signal, AbortSignal.timeout(110000)])
			await wait(album ? 2300 : 1200, signal)
			const ids = album
				? Array.from({ length: 19 }, (_, i) => m.id - 9 + i).filter(positive)
				: [m.id]
			const reread = async () => {
				const list = await raceWithAbort(o.read(room, ids, signal), signal)
				const valid = list
					.filter((row) => {
						if (!row || !ids.includes(row.id) || !freshPost(row, from, now())) return false
						return postOrigin(row, room, source)?.key === key
					})
					.sort((a, b) => a.id - b.id)
				if (
					!valid.some(
						(row) => row.id === m.id && postOrigin(row, room, source)?.id === origin.id,
					) ||
					valid.length > 10
				)
					return
				return valid
			}
			const rows = await reread()
			if (!current() || signal.aborted) return false
			if (!rows) return true
			const snapshot = postFingerprint(rows)
			const task = { room, source, key, root: rows[0], rows }
			const seen = recent.get(room) ?? []
			const text = await raceWithAbort(o.compose(task, seen, signal), signal)
			if (!text?.trim()) return false
			if (!current()) return false
			await wait(Math.min(10500, 1300 + Array.from(text).length * 95), signal)
			const fresh = await reread()
			if (!current() || signal.aborted) return false
			if (!fresh) return true
			if (snapshot !== postFingerprint(fresh)) return false
			const status = await o.send(task, text, current, signal)
			o.notify(status)
			if (status === "sent") recent.set(room, [...seen.slice(-3), text])
			return (
				o.store.has(key) ||
				status === "sent" ||
				status === "unknown" ||
				(!current() && !signal.aborted)
			)
		}
		const job: Promise<boolean> = (tails.get(room) ?? Promise.resolve())
			.then(work)
			.catch(() => o.store.has(key))
			.then(async (done) => {
				if (done) {
					await clearPersistedRetry(key)
					return done
				}
				if (o.signal.aborted) {
					// Abort/restart mid-attempt reached no outcome: keep the durable
					// intent/retry row (and in-memory due entry) for restoration.
					const held = retryAt.get(key) ?? {
						at: intent.at,
						attempts: intent.attempts,
						message: m,
						room,
					}
					retryAt.set(key, held)
					await persistRetry(
						key,
						room,
						source,
						origin.id,
						held.message,
						album,
						held.attempts,
						held.at,
					)
					return false
				}
				const attempts = intent.attempts + 1
				if (attempts >= 3) {
					await clearPersistedRetry(key)
					o.notify("unavailable")
					return true
				}
				const nextAt = now() + 90000
				retryAt.set(key, { at: nextAt, attempts, message: m, room })
				if (retryAt.size > 256) {
					const oldest = retryAt.keys().next().value
					if (oldest !== undefined) await clearPersistedRetry(oldest)
				}
				await persistRetry(key, room, source, origin.id, m, album, attempts, nextAt)
				o.notify("unavailable")
				return done
			})
			.finally(() => {
				pending.delete(key)
				if (tails.get(room) === job) tails.delete(room)
			})
		pending.set(key, job)
		tails.set(room, job)
		return job
	}
	// Retries live independently of the catch-up cursor/offer path, so a failed
	// comment cannot hold a room's history page open until the backoff expires.
	// They are also persisted in the ledger and restored after a restart.
	async function retry(): Promise<void> {
		const current = now()
		const due = [...retryAt.entries()].filter(([, entry]) => entry.at <= current)
		await Promise.allSettled(
			due.map(async ([key, entry]) => {
				const job = accept(entry.message, entry.room)
				if (!job) {
					if (retryAt.get(key) === entry) await clearPersistedRetry(key)
					return
				}
				await job
			}),
		)
	}
	async function restore(): Promise<void> {
		const entries = await o.store.pendingRetries().catch(() => [])
		for (const entry of entries) {
			if (retryAt.size >= 256) break
			const expectedKey = retryKey(entry.room, entry.source, entry.originId, entry.album)
			const message = restoreRetryMessage(entry)
			const origin = message && postOrigin(message, entry.room, entry.source)
			if (
				!message ||
				!origin ||
				origin.id !== entry.originId ||
				origin.album !== entry.album ||
				entry.attempts >= 3 ||
				postSource(o.config, entry.room) !== entry.source
			) {
				await o.store.deleteRetry(expectedKey).catch(() => {})
				continue
			}
			if (o.store.has(origin.key)) {
				await o.store.deleteRetry(origin.key).catch(() => {})
				continue
			}
			retryAt.set(origin.key, {
				at: entry.nextAt,
				attempts: entry.attempts,
				message,
				room: entry.room,
			})
		}
	}
	return { accept, retry, restore }
}
