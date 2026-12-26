import { createHash } from "node:crypto"
import { Api, type TelegramClient } from "telegram"
import { isGroupChatAllowed, isGroupSenderAllowed, type PluginConfig } from "./config.js"
import { localReplyId } from "./inbound-turns.js"
import {
	classifyProtectedTarget,
	isGroupModerationEnabled,
	MODERATION_MAX_DELETE_IDS,
} from "./moderation.js"
import { isExplicitSpamPitch } from "./moderation-review.js"
import { resolveHistoryPeer } from "./peer-cache.js"
import type { CleanupOrder } from "./spam-followup.js"

type Rule = "deleteAdminBotByReply" | "cleanSpamAfterBan"
export function moderationOptIn(cfg: PluginConfig, chatId: string, senderId: string, rule: Rule) {
	return (
		/^-100[1-9]\d*$/u.test(chatId) &&
		Object.hasOwn(cfg.groups, chatId) &&
		cfg.groups[chatId][rule] === true &&
		cfg.groups[chatId].moderation === true &&
		isGroupModerationEnabled(cfg, chatId) &&
		isGroupChatAllowed(cfg, chatId) &&
		isGroupSenderAllowed(cfg, chatId, senderId)
	)
}

type Pitch = {
	id: number
	at: number
	hash: string
	eligible: boolean
	linkedUntil?: number
	exact?: boolean
	attempted: boolean
	banSeen?: boolean
	confirmed?: boolean
	parent?: number
	edited?: number
	date: number
}
type CleanupRequest = {
	client: TelegramClient
	accountId: string
	chatId: string
	senderId: string
	messageId: number
	selfId: string
	trustedIds: readonly string[]
	stillAllowed: () => boolean
	canDelete: () => Promise<void>
	record: (id: number) => Promise<void>
	// Set only by profile moderation after EditBanned rejects a verified
	// non-participant. Allows deleting only this exact reviewed comment without
	// a ban confirmation, and never records or reports a ban.
	verifiedNonParticipant?: boolean
}
export type CleanupResult = {
	status: "unverified" | "banned" | "deleted" | "already-handled"
	deleted: number
	failed: boolean
}
const ttl = 3 * 60_000
// Extra retention is for an explicit, addressed staff follow-up only.
const followupTtl = 5 * 60_000
const exactTtl = 10 * 60_000
function fingerprint(m: Api.Message) {
	const media = m.media
	const id =
		media instanceof Api.MessageMediaPhoto
			? media.photo?.id
			: media instanceof Api.MessageMediaDocument
				? media.document?.id
				: undefined
	// Link previews can change independently of a message. Photo and document
	// identity matters, so two different pictures never match by caption alone.
	if (
		media &&
		!(media instanceof Api.MessageMediaWebPage) &&
		!(media instanceof Api.MessageMediaEmpty) &&
		!id
	)
		return
	if (!id && !m.message?.trim()) return
	return createHash("sha256")
		.update(
			JSON.stringify([
				m.message ?? "",
				id ? media?.className : "",
				id?.toString(),
				(m.entities ?? []).map((e) => [
					e.className,
					e.offset,
					e.length,
					"url" in e ? e.url : undefined,
				]),
			]),
		)
		.digest("hex")
}
function candidate(m: Api.Message, chatId: string, senderId: string) {
	return (
		m instanceof Api.Message &&
		Number.isSafeInteger(m.id) &&
		m.id > 0 &&
		!m.out &&
		!m.post &&
		!m.fwdFrom &&
		!m.viaBotId &&
		!m.groupedId &&
		!m.replyTo?.quoteText &&
		(!m.replyTo?.replyToPeerId || !!localReplyId(m)) &&
		!m.replyTo?.quote &&
		!m.replyTo?.replyFrom &&
		!m.replyTo?.replyToScheduled &&
		m.peerId instanceof Api.PeerChannel &&
		`-100${m.peerId.channelId.toString()}` === chatId &&
		m.fromId instanceof Api.PeerUser &&
		String(m.fromId.userId) === senderId &&
		!(m.sender instanceof Api.Channel) &&
		!(m.sender instanceof Api.User && (m.sender.bot || String(m.sender.id) !== senderId)) &&
		Number.isSafeInteger(m.date) &&
		m.date > 0
	)
}

// One ledger per running account. Only live evidence, never a history search.
// Keep IDs and digests so a changed message, even another ad, cannot be swept up.
export function createSpamCleanup(now = Date.now) {
	const rows = new Map<string, Pitch[]>()
	const reports = new Map<
		string,
		{ at: number; senderId: string; count: number; failed: boolean }
	>()
	const key = (chat: string, author: string) => [chat, author].join(":")
	const observed = (k: string, age = ttl) =>
		(rows.get(k) ?? []).filter((s) => now() >= s.at && now() - s.at < age)
	const active = (k: string, age = ttl) =>
		observed(k, exactTtl).filter(
			(s) => s.eligible && (now() - s.at < age || (s.exact && age === ttl)),
		)
	// A verified staff conversation may have lasted longer than the ad window.
	// Only the original live row is unlocked, never its neighbours or later copies.
	function linkExact(chatId: string, senderId: string, id: number) {
		const row = observed(key(chatId, senderId), exactTtl).find((r) => r.id === id)
		if (
			!row ||
			row.attempted ||
			row.edited ||
			now() - row.date * 1000 >= exactTtl ||
			row.date * 1000 > now() + 15000
		)
			return false
		row.eligible = true
		row.exact = true
		row.banSeen = true
		return true
	}
	function observe(chatId: string, senderId: string, m: Api.Message) {
		if (!candidate(m, chatId, senderId)) return
		const k = key(chatId, senderId)
		const digest = fingerprint(m)
		if (!digest) return
		const items = observed(k, exactTtl)
		if (items.some((s) => s.id === m.id)) return
		const linkedUntil = items.find(
			(s) => s.hash === digest && (s.linkedUntil ?? 0) > now(),
		)?.linkedUntil
		const eligible = !!linkedUntil || isExplicitSpamPitch(m.message ?? "")
		rows.delete(k)
		rows.set(k, [
			...items.slice(-49),
			{
				id: m.id,
				at: now(),
				date: m.date,
				parent: m.replyTo?.forumTopic ? undefined : localReplyId(m),
				edited: m.editDate,
				hash: digest,
				eligible,
				linkedUntil,
				attempted: false,
			},
		])
		if (rows.size > 128) rows.delete(rows.keys().next().value!)
	}
	// An unrecognized message is inert until Yuki actually bans its author
	// on that live turn. A name-only ban can use known ads, never a guess.
	function afterBan(
		chatId: string,
		senderId: string,
		anchorId: number | undefined,
		fresh: boolean,
		alreadyDeleted?: number,
	) {
		const k = key(chatId, senderId)
		const batch = observed(k)
		const anchor = fresh && anchorId ? batch.find((s) => s.id === anchorId) : undefined
		if (anchor) {
			for (const row of batch)
				if (row.hash === anchor.hash && (row.id === anchor.id || !row.edited)) {
					row.eligible = true
					row.linkedUntil = now() + ttl
				}
		}
		if (alreadyDeleted !== undefined) {
			const removed = batch.find((s) => s.id === alreadyDeleted)
			if (removed) removed.attempted = true
		}
		markBan(chatId, senderId)
		return active(k).find((x) => !x.attempted)?.id
	}
	function identical(chatId: string, senderId: string, ids: number[]) {
		if (ids.length < 2) return false
		const batch = observed(key(chatId, senderId))
		const first = batch.find((s) => s.id === ids[0])
		return !!first && ids.every((id) => batch.some((s) => s.id === id && s.hash === first.hash))
	}
	function has(chatId: string, senderId: string, messageId: number) {
		return active(key(chatId, senderId)).some((x) => x.id === messageId)
	}
	function matches(chatId: string, senderId: string, m: Api.Message) {
		const row = observed(key(chatId, senderId)).find((s) => s.id === m.id)
		return (
			!!row &&
			!row.edited &&
			!m.editDate &&
			!row.attempted &&
			candidate(m, chatId, senderId) &&
			row.hash === fingerprint(m) &&
			row.date === m.date &&
			row.parent === localReplyId(m)
		)
	}
	// A successful action only consumes the copies already in the queue.
	// It never authorizes a delete. That requires a fresh Telegram check below.
	function markBan(chatId: string, senderId: string) {
		for (const row of active(key(chatId, senderId))) row.banSeen = true
	}
	function banSeen(chatId: string, senderId: string, id: number) {
		return active(key(chatId, senderId)).some((x) => x.id === id && x.banSeen)
	}
	function recent(chatId: string) {
		const r = reports.get(chatId)
		if (!r || now() - r.at >= ttl) return
		return `В этой группе недавно подтверждена блокировка одного участника. Число удалённых сообщений с подтверждением: ${r.count}. Повтор объявления не означает новый бан.${r.failed ? " Полную очистку подтвердить не удалось." : ""}`
	}
	function followup(chatId: string, order: CleanupOrder) {
		if (!order.current() || !order.anchor) return
		const candidates: { senderId: string; row: Pitch }[] = []
		for (const k of rows.keys()) {
			if (!k.startsWith(`${chatId}:`)) continue
			for (const row of active(k, followupTtl)) {
				if (row.id < order.before) candidates.push({ senderId: k.slice(chatId.length + 1), row })
			}
		}
		const last = candidates.find((x) => x.row.id === order.anchor)
		if (
			!last ||
			candidates.length < 2 ||
			candidates.length > MODERATION_MAX_DELETE_IDS ||
			!candidates.some((x) => x.row.banSeen) ||
			candidates.some(
				(x) =>
					x.senderId !== last.senderId ||
					x.row.hash !== last.row.hash ||
					!x.row.parent ||
					x.row.parent >= x.row.id ||
					x.row.edited ||
					!Number.isSafeInteger(x.row.date) ||
					now() - x.row.date * 1000 >= followupTtl ||
					x.row.date * 1000 > now() + 15000,
			) ||
			new Set(candidates.map((x) => x.row.parent)).size < 2
		)
			return
		const batch = candidates.map((x) => x.row)
		const remaining = batch.find((x) => !x.attempted)
		return {
			senderId: last.senderId,
			messageId: remaining?.id ?? last.row.id,
			ids: batch.map((x) => x.id),
			total: batch.length,
			confirmed: batch.filter((x) => x.confirmed).length,
		}
	}
	async function cleanup(p: CleanupRequest, order?: CleanupOrder): Promise<CleanupResult> {
		const skip: CleanupResult = { status: "unverified", deleted: 0, failed: false }
		const k = key(p.chatId, p.senderId)
		const age = order ? followupTtl : ttl
		const scope = order ? followup(p.chatId, order) : undefined
		if (order && (!scope || scope.senderId !== p.senderId || !scope.ids.includes(p.messageId)))
			return skip
		const trigger = active(k, age).find((x) => x.id === p.messageId)
		if (
			!trigger ||
			!p.selfId ||
			!p.stillAllowed() ||
			classifyProtectedTarget({
				userId: p.senderId,
				selfId: p.selfId,
				trustedIds: p.trustedIds,
			})
		)
			return skip
		if (trigger.attempted) return { status: "already-handled", deleted: 0, failed: false }
		if (scope && scope.messageId !== p.messageId) return skip
		let authorized = false
		let unbanned = false
		let deleted = 0
		let failed = false
		try {
			const peer = await resolveHistoryPeer(p.client, p.accountId, p.chatId)
			if (!(peer instanceof Api.InputPeerChannel)) return skip
			const sender = await resolveHistoryPeer(p.client, p.accountId, p.senderId)
			if (!(sender instanceof Api.InputPeerUser)) return skip
			if (p.verifiedNonParticipant) {
				// The caller already verified the marked profile and live comment,
				// and EditBanned rejected the ban with USER_NOT_PARTICIPANT. There
				// is no ban to re-verify, so only the exact reviewed comment is
				// eligible and no ban report is recorded below.
				authorized = true
				unbanned = true
			} else {
				const check = await p.client.invoke(
					new Api.channels.GetParticipant({ channel: peer, participant: sender }),
				)
				const role = check.participant
				if (
					!(role instanceof Api.ChannelParticipantBanned) ||
					!(role.peer instanceof Api.PeerUser) ||
					String(role.peer.userId) !== p.senderId ||
					!role.bannedRights?.viewMessages ||
					(role.bannedRights.untilDate > 0 && role.bannedRights.untilDate * 1000 <= now())
				)
					return skip
				const user = check.users.find((u) => u instanceof Api.User && String(u.id) === p.senderId)
				if (!(user instanceof Api.User) || user.bot || user.deleted || user.min || user.self)
					return skip
				authorized = true
				markBan(p.chatId, p.senderId)
			}
			await p.canDelete()
			const targets = active(k, age).filter(
				(x) =>
					!x.attempted &&
					(!scope || scope.ids.includes(x.id)) &&
					(!unbanned || x.id === p.messageId),
			)
			for (let i = 0; i < targets.length; i += MODERATION_MAX_DELETE_IDS) {
				const batch = targets.slice(i, i + MODERATION_MAX_DELETE_IDS)
				const current = await p.client.getMessages(peer, { ids: batch.map((x) => x.id) })
				const checked = batch.filter((x) =>
					current.some(
						(m) =>
							m?.id === x.id &&
							candidate(m, p.chatId, p.senderId) &&
							fingerprint(m) === x.hash &&
							m.date === x.date &&
							m.editDate === x.edited &&
							(!(scope || x.exact) || (!m.replyTo?.forumTopic && localReplyId(m) === x.parent)),
					),
				)
				const ready = checked.filter(
					(x) =>
						!x.attempted &&
						now() - x.at < (x.exact && !order ? exactTtl : age) &&
						(!x.exact || now() - x.date * 1000 < exactTtl),
				)
				if (ready.length < batch.length && batch.some((x) => !x.attempted && !ready.includes(x)))
					failed = true
				if (!ready.length) continue
				if (
					!p.stillAllowed() ||
					(order &&
						(!order.current() || followup(p.chatId, order)?.ids.join(",") !== scope?.ids.join(",")))
				)
					throw Error("policy changed")
				for (const x of ready) x.attempted = true
				const result = await p.client.deleteMessages(
					peer,
					ready.map((x) => x.id),
					{ revoke: true },
				)
				if (
					result.length !== 1 ||
					!(result[0] instanceof Api.messages.AffectedMessages) ||
					result[0].ptsCount <= 0
				)
					throw Error("unconfirmed deletion")
				// GramJS getMessages maps MessageEmpty and failed/unchanged reads to
				// the same undefined slot. Only a matching raw tombstone is a receipt.
				const after = await p.client.invoke(
					new Api.channels.GetMessages({
						channel: peer,
						id: ready.map((x) => new Api.InputMessageID({ id: x.id })),
					}),
				)
				if (!("messages" in after) || after.messages.length !== ready.length)
					throw Error("incomplete readback")
				for (const [j, x] of ready.entries()) {
					const row = after.messages[j]
					if (
						!(row instanceof Api.MessageEmpty) ||
						row.id !== x.id ||
						(row.peerId &&
							(!(row.peerId instanceof Api.PeerChannel) ||
								!row.peerId.channelId.equals(peer.channelId)))
					) {
						failed = true
						continue
					}
					x.confirmed = true
					deleted++
					await p.record(x.id).catch(() => {})
				}
			}
		} catch {
			if (!authorized) return skip
			failed = true
		}
		if (!unbanned) {
			const prev = reports.get(p.chatId)
			const same = prev && prev.senderId === p.senderId && now() - prev.at < ttl
			reports.set(p.chatId, {
				at: now(),
				senderId: p.senderId,
				count: (same ? prev.count : 0) + deleted,
				failed: failed || !!(same && prev.failed),
			})
		}
		return { status: unbanned ? "deleted" : "banned", deleted, failed }
	}
	return {
		observe,
		has,
		recent,
		cleanup,
		markBan,
		banSeen,
		followup,
		afterBan,
		identical,
		linkExact,
		matches,
	}
}
