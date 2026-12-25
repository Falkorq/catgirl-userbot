import { setTimeout as delay } from "node:timers/promises"
import { Api, type TelegramClient } from "telegram"
import { sourceChannel } from "./comment-thread.js"
import { isGroupChatAllowed, isGroupSenderAllowed, type PluginConfig } from "./config.js"
import { raceWithAbort } from "./lifecycle.js"
import type { PostCommentStore } from "./post-comment-store.js"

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
	function accept(m: Api.Message, room: string): Promise<boolean> | undefined {
		const source = postSource(o.config, room)
		if (!source) return
		const origin = postOrigin(m, room, source)
		const from = o.config.groups[room].autoCommentFrom!
		if (!origin || !freshPost(m, from, now())) return
		const { key, album } = origin
		if (o.store.has(key)) return Promise.resolve(true)
		const active = pending.get(key)
		if (active) return active
		const retry = retryAt.get(key)
		if (retry && retry.at > now()) return Promise.resolve(false)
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
			.then((done) => {
				if (!done && !o.signal.aborted) {
					const attempts = (retry?.attempts ?? 0) + 1
					if (attempts >= 3) {
						retryAt.delete(key)
						o.notify("unavailable")
						return true
					}
					retryAt.set(key, { at: now() + 90000, attempts, message: m, room })
					if (retryAt.size > 256) retryAt.delete(retryAt.keys().next().value!)
					o.notify("unavailable")
				} else retryAt.delete(key)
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
	async function retry(): Promise<void> {
		const current = now()
		const due = [...retryAt.entries()].filter(([, entry]) => entry.at <= current)
		await Promise.allSettled(
			due.map(async ([key, entry]) => {
				const job = accept(entry.message, entry.room)
				if (!job) {
					if (retryAt.get(key) === entry) retryAt.delete(key)
					return
				}
				await job
			}),
		)
	}
	return { accept, retry }
}
