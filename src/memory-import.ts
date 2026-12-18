import { DatabaseSync } from "node:sqlite"
import { zstdDecompressSync } from "node:zlib"
import {
	isDmAllowed,
	isGroupChatAllowed,
	isGroupSenderAllowed,
	type PluginConfig,
} from "./config.js"
import {
	joinedMemoryText,
	openSocialMemory,
	type SocialObservation,
	socialMemoryCommand,
} from "./social-memory.js"

const channel = "telegram-userbot"
const validId = (s: unknown) =>
	typeof s === "string" && /^[1-9]\d*$/.test(s) && Number.isSafeInteger(Number(s))
type HistoryScope = {
	sessionKey: string
	chatId: string
	accountId: string
	kind: "direct" | "group"
}
type ImportSettings = {
	databasePath: string
	workspaceDir: string
	accountId: string
	config: PluginConfig
	days?: number
	retentionDays?: number
	now?: Date
	apply?: boolean
	/** Add quiet, verified historical facts to contacts that already exist. */
	supplement?: boolean
}
type HistoryRow = { created_at: number; event_json: string | null; event_zstd: Uint8Array | null }
type EventMeta = {
	senderId?: string
	senderName?: string
	senderIdentity?: { id?: string; accountId?: string; pluginId?: string }
	transport?: { channel?: string; messageId?: string; threadId?: string }
	requesterOrigin?: {
		sessionKey?: string
		accountId?: string
		messageProvider?: string
		chatType?: string
		senderId?: string
		senderName?: string
		groupId?: string
	}
}
type Message = {
	role?: string
	content?: unknown
	__openclaw?: EventMeta
	provenance?: { kind?: string }
}
function metadataOf(event: unknown): Message | undefined {
	if (!event || typeof event !== "object" || !("message" in event)) return
	const message = event.message
	if (!message || typeof message !== "object") return
	return message as Message
}
function hasForward(obj: unknown) {
	return (
		!!obj &&
		typeof obj === "object" &&
		Object.keys(obj).some((k) => /^(?:fwdFrom|forward(?:ed|Origin|From)?|isForwarded)/iu.test(k))
	)
}

/** Older plugin versions embedded up to twenty other messages inside the user's text.
 * Require exactly one marked line and match its author to OpenClaw's own metadata. */
function currentText(content: string, name?: string) {
	let text = content.trim()
	if (text.startsWith("[Последние сообщения группы")) {
		if (!name || /[\r\n]/u.test(name)) return
		const matches = text.split(/\r?\n/u).filter((line) => line.endsWith("  ← триггер"))
		if (matches.length !== 1) return
		const line = matches[0]
		if (!/^\[\d\d:\d\d\] /u.test(line) || !line.slice(8).startsWith(name)) return
		const body = line.slice(8 + name.length, -"  ← триггер".length)
		const marker = body.match(/^(?: \(reply \d+\))?: /u)
		if (!marker) return
		text = body.slice(marker[0].length)
		if (text.length >= 180) return // The old transcript clipped the trigger at 180 characters.
	} else if (text.startsWith("[Предыдущие сообщения группы.")) {
		const parts = text.split("\n\n[Текущее сообщение]\n")
		if (parts.length !== 2) return
		text = parts[1].trim()
	}
	if (
		!text ||
		text.startsWith("[") ||
		text.startsWith(">") ||
		text.startsWith("/") ||
		text.includes("← триггер") ||
		/^(?:forwarded|пересланное сообщение|переслано от)/iu.test(text)
	)
		return
	return text
}

export function importObservation(
	event: unknown,
	scope: HistoryScope,
	at: number,
): SocialObservation | undefined {
	const m = metadataOf(event)
	const meta = m?.__openclaw
	const o = meta?.requesterOrigin
	const transport = meta?.transport
	const identity = meta?.senderIdentity
	if (
		m?.role !== "user" ||
		typeof m.content !== "string" ||
		!o ||
		!transport ||
		!meta ||
		[m, meta, transport, o].some(hasForward)
	)
		return
	if (m.provenance?.kind && m.provenance.kind !== "external_user") return
	if (
		o.sessionKey !== scope.sessionKey ||
		o.accountId !== scope.accountId ||
		o.messageProvider !== channel ||
		transport.channel !== channel ||
		o.chatType !== scope.kind
	)
		return
	if (scope.sessionKey !== ["agent", "userbot", channel, scope.kind, scope.chatId].join(":")) return
	const senderId = o.senderId
	if (
		!senderId ||
		!validId(senderId) ||
		(meta.senderId && meta.senderId !== senderId) ||
		(identity?.id && identity.id !== senderId) ||
		(identity?.accountId && identity.accountId !== scope.accountId) ||
		(identity?.pluginId && identity.pluginId !== channel)
	)
		return
	if (
		scope.kind === "direct"
			? senderId !== scope.chatId
			: o.groupId !== scope.chatId || meta.senderId !== senderId
	)
		return
	if (!validId(transport.messageId) || Number(transport.messageId) > 2147483647) return
	if (
		transport.threadId !== undefined &&
		(!validId(transport.threadId) || Number(transport.threadId) > 2147483647)
	)
		return
	const text = currentText(m.content, meta.senderName ?? o.senderName)
	if (!text) return
	return {
		chatId: scope.chatId,
		senderId,
		threadId: transport.threadId ? Number(transport.threadId) : undefined,
		now: new Date(at),
		messageId: Number(transport.messageId),
		text,
	}
}

const supplementQuery = `
	SELECT t.created_at,t.event_json,t.event_zstd FROM session_nodes n
	INNER JOIN session_transcript_active_events a ON a.session_id=n.current_session_id
	INNER JOIN transcript_events t ON t.session_id=a.session_id AND t.seq=a.event_seq
	WHERE n.session_key=? AND n.archived_at IS NULL AND t.created_at>=? AND t.created_at<=?
		AND t.message_role='user' ORDER BY t.created_at,t.seq`

// Reject nested attachment, quote and forwarding metadata as well as Telegram's
// original fields. A plain-looking caption is not evidence of authorship.
function nonPlainEnvelope(value: unknown, depth = 0): boolean {
	if (!value || typeof value !== "object") return false
	if (depth > 12) return true
	for (const [field, data] of Object.entries(value)) {
		if (
			data === false ||
			data === undefined ||
			data === null ||
			data === "" ||
			(Array.isArray(data) && !data.length)
		)
			continue
		const k = field.toLowerCase().replace(/[_-]/gu, "")
		if (
			/^(?:fwd|forward|isforward|media|hasmedia|attachment|audiomessage|voice|photo|sticker|video|document|isreply|replyto|replied|quot|hasquote|externalreply|viabot|album|groupedid)/u.test(
				k,
			)
		)
			return true
		if (nonPlainEnvelope(data, depth + 1)) return true
	}
	return false
}
function plainHistory(event: unknown, obs: SocialObservation): string | undefined {
	const body = metadataOf(event)?.content
	if (typeof body !== "string" || nonPlainEnvelope(event)) return
	if (!obs.chatId.startsWith("-") && body.trim() !== obs.text) return
	if (
		body.startsWith("[Последние сообщения группы") &&
		body
			.split(/\r?\n/u)
			.some((line) => line.endsWith("  ← триггер") && /\(reply \d+\)/iu.test(line))
	)
		return
	if (obs.text.length > 150 || /[«»"“”„\x60[\]>]|^(?:fwd|fw:|переслан|цитат)/iu.test(obs.text))
		return
	return /[\r\n]/u.test(obs.text) ? joinedMemoryText(obs.text.split(/\r?\n/u)) : obs.text
}

const ownerKey = (o: SocialObservation) => [o.chatId, o.threadId ?? "", o.senderId].join(":")
function privacyWithdrawal(text: string) {
	return text.split(/\r?\n/u).some((line) => {
		const command = socialMemoryCommand(line.replace(/^(?:ну |а |ок[, ]+|ладно[, ]+){1,2}/iu, ""))
		return command === "forget" || command === "pause" || command === "resume"
	})
}

/** Offline migration only. No plugin loading, Telegram calls, search, or LLM usage. */
export async function importSocialMemory(options: ImportSettings) {
	const { config, accountId, workspaceDir } = options
	const now = options.now ?? new Date()
	const since = now.getTime() - Math.max(1, Math.min(30, Math.floor(options.days ?? 30))) * 86400000
	const apply = options.apply === true
	const supplement = options.supplement === true
	const stats = {
		apply,
		chats: 0,
		direct: 0,
		groups: 0,
		scanned: 0,
		verified: 0,
		skipped: 0,
		unreadable: 0,
		contacts: 0,
		blocked: 0,
		notes: 0,
		supplemented: 0,
		supplementedDM: 0,
		supplementedGroup: 0,
		conversationTopics: 0,
	}
	const ids = new Set([
		...config.allowFrom.filter((id) => validId(id) && isDmAllowed(config, id)),
		...Object.keys(config.groups).filter(
			(id) => /^-[1-9]\d*$/.test(id) && isGroupChatAllowed(config, id),
		),
	])
	const db = new DatabaseSync(options.databasePath, { readOnly: true })
	let memory: Awaited<ReturnType<typeof openSocialMemory>>
	try {
		db.exec("PRAGMA query_only=ON; BEGIN")
		const query = supplement
			? (() => {
					try {
						return db.prepare(supplementQuery)
					} catch (cause) {
						throw new Error(
							"History supplement requires session_nodes.archived_at and session_transcript_active_events",
							{ cause },
						)
					}
				})()
			: db.prepare(
					"SELECT t.created_at,t.event_json,t.event_zstd FROM session_nodes n JOIN transcript_events t ON n.current_session_id=t.session_id WHERE n.session_key=? AND t.created_at>=? AND t.created_at<=? AND t.message_role='user' ORDER BY t.created_at,t.seq",
				)
		memory = await openSocialMemory({
			workspaceDir,
			accountId,
			retentionDays: options.retentionDays,
			dryRun: !apply,
			now,
		})
		for (const chatId of ids) {
			const kind = chatId.startsWith("-") ? "group" : "direct"
			const sessionKey = ["agent", "userbot", channel, kind, chatId].join(":")
			let seen = false
			const withheld = new Set<string>()
			const candidates: SocialObservation[] = []
			let damaged = false
			for (const raw of query.iterate(sessionKey, since, now.getTime())) {
				stats.scanned++
				const row = raw as unknown as HistoryRow
				let obs: SocialObservation | undefined
				let event: unknown
				try {
					const json =
						row.event_json ??
						(row.event_zstd
							? zstdDecompressSync(row.event_zstd, { maxOutputLength: 1024 * 1024 }).toString(
									"utf8",
								)
							: "")
					event = JSON.parse(json)
					obs = importObservation(event, { sessionKey, accountId, kind, chatId }, row.created_at)
				} catch {
					stats.unreadable++
					damaged = true
				}
				if (!obs || (kind === "group" && !isGroupSenderAllowed(config, chatId, obs.senderId))) {
					stats.skipped++
					continue
				}
				if (!seen) {
					seen = true
					stats.chats++
					if (kind === "direct") stats.direct++
					else stats.groups++
				}
				if (supplement) {
					if (privacyWithdrawal(obs.text)) withheld.add(ownerKey(obs))
					const text = plainHistory(event, obs)
					if (!text) {
						stats.skipped++
						continue
					}
					candidates.push({ ...obs, text })
				} else memory.observe(obs)
				stats.verified++
			}
			// Scan the entire room for withdrawals before writing any older fact.
			// An unreadable event might be one, so do not supplement that room.
			if (supplement && !damaged) {
				for (const item of candidates) {
					if (withheld.has(ownerKey(item)) || !memory.backfill(item)) continue
					stats.supplemented++
					if (kind === "direct") stats.supplementedDM++
					else stats.supplementedGroup++
				}
				if (kind === "direct") {
					const topics = memory.backfillTopics(
						candidates.filter((item) => !withheld.has(ownerKey(item))),
					)
					stats.conversationTopics += topics
					stats.supplemented += topics
					stats.supplementedDM += topics
				}
			}
		}
		db.exec("COMMIT")
	} finally {
		db.close()
	}
	const contacts = memory.contacts(now)
	stats.contacts = contacts.length
	stats.blocked = contacts.filter((c) => c.blocked).length
	stats.notes = contacts.reduce((n, c) => n + c.notes.length, 0)
	await memory.flush()
	return stats
}
