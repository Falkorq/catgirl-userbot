import { Api, type TelegramClient } from "telegram"
import type { PluginConfig } from "./config.js"
import { localReplyId } from "./inbound-turns.js"
import { classifyProtectedTarget } from "./moderation.js"
import { resolveHistoryPeer } from "./peer-cache.js"
import { readPersonalChannel } from "./personal-channel.js"
import { type createSpamCleanup, moderationOptIn } from "./spam-cleanup.js"

export function profilePolicy(cfg: PluginConfig, chat: string, sender: string) {
	return (
		cfg.groups[chat]?.banMarkedPersonalChannel === true &&
		cfg.groups[chat].replyToChannelComments === true &&
		moderationOptIn(cfg, chat, sender, "cleanSpamAfterBan")
	)
}

type Review = {
	client: TelegramClient
	accountId: string
	chatId: string
	senderId: string
	selfId: string
	trustedIds: string[]
	message: Api.Message
	spam: ReturnType<typeof createSpamCleanup>
	allowed: () => boolean
	rights: () => Promise<void>
	record: (
		action: "ban" | "delete",
		messageId: number,
		source?: "bio" | "avatar" | "channel",
	) => Promise<void>
	avatarMarker?: (user: Api.User) => Promise<"marked" | "clear" | "unknown">
	diagnose?: (code: string) => void
}

// Per account. The only retained profile data is a short-lived negative result.
// No catch-up scan, no model-selected ID and no second attempt at an uncertain write.
export function createProfileModerator(now = Date.now) {
	const recent = new Map<string, { until: number; handled: boolean; confirmedId?: number }>()
	const busy = new Map<string, Promise<boolean>>()
	let resume = 0
	function remember(key: string, handled: boolean, duration: number, confirmedId?: number) {
		recent.delete(key)
		recent.set(key, { until: now() + duration, handled, confirmedId })
		if (recent.size > 1024) recent.delete(recent.keys().next().value!)
	}
	async function remove(p: Review, retry: boolean) {
		const { spam, chatId, senderId, message: m } = p
		if (
			!p.allowed() ||
			!spam.matches(chatId, senderId, m) ||
			!spam.linkExact(chatId, senderId, m.id)
		)
			return
		for (const wait of retry ? [0, 550, 1600] : [0]) {
			if (wait) await new Promise((resolve) => setTimeout(resolve, wait))
			if (!p.allowed()) break
			const result = await spam.cleanup({
				...p,
				messageId: m.id,
				stillAllowed: p.allowed,
				canDelete: p.rights,
				record: (id) => p.record("delete", id),
			})
			if (result.status !== "unverified") break
		}
	}
	async function review(p: Review, key: string) {
		const { client, chatId, accountId, senderId, message: m, spam } = p
		const valid = () =>
			p.allowed() && now() - m.date * 1000 < 90_000 && m.date * 1000 <= now() + 15_000
		let writing = false
		let marked = false
		let stage = "profile"
		try {
			if (!valid() || !spam.matches(chatId, senderId, m)) return false
			let evidence: "bio" | "avatar" | "channel" | undefined
			const verdict = await readPersonalChannel(client, accountId, senderId, {
				comment: { chatId, message: m },
				bio: true,
				avatar: p.avatarMarker,
				onSource: (source) => {
					evidence = source
				},
			})
			if (verdict !== "marked") {
				p.diagnose?.(verdict)
				remember(key, false, verdict === "clear" ? 5 * 60_000 : 30_000)
				return false
			}
			marked = true
			if (!valid()) {
				p.diagnose?.("expired")
				return true
			}
			stage = "peer"
			const peer = await resolveHistoryPeer(client, accountId, chatId)
			const user = await resolveHistoryPeer(client, accountId, senderId)
			if (
				!(peer instanceof Api.InputPeerChannel) ||
				!(user instanceof Api.InputPeerUser) ||
				!user.accessHash ||
				user.accessHash.isZero()
			) {
				p.diagnose?.("peer-unavailable")
				return true
			}
			stage = "rights"
			await p.rights()
			stage = "reread"
			const [live] = await client.getMessages(peer, { ids: [m.id] })
			if (
				!live ||
				live.id !== m.id ||
				!spam.matches(chatId, senderId, live) ||
				localReplyId(live) !== localReplyId(m) ||
				live.replyTo?.replyToTopId !== m.replyTo?.replyToTopId
			) {
				p.diagnose?.("changed")
				return true
			}
			stage = "participant"
			const check = await client.invoke(
				new Api.channels.GetParticipant({ channel: peer, participant: user }),
			)
			const member = check.participant
			const author = check.users.find((u) => String(u.id) === senderId)
			const isOrdinaryMember =
				(member instanceof Api.ChannelParticipant && String(member.userId) === senderId) ||
				(member instanceof Api.ChannelParticipantBanned &&
					member.peer instanceof Api.PeerUser &&
					String(member.peer.userId) === senderId &&
					member.bannedRights?.viewMessages !== true)
			if (
				!(author instanceof Api.User) ||
				author.bot ||
				author.deleted ||
				author.self ||
				author.min ||
				!isOrdinaryMember ||
				!valid()
			) {
				p.diagnose?.("not-ordinary")
				return true
			}
			// The write is bound to the two exact peers checked above. A lost acknowledgement
			// must not fall through into a second model-driven moderation turn.
			writing = true
			stage = "ban"
			await client.invoke(
				new Api.channels.EditBanned({
					channel: peer,
					participant: user,
					bannedRights: new Api.ChatBannedRights({ viewMessages: true, untilDate: 0 }),
				}),
			)
			remember(key, true, 180_000, m.id)
			p.diagnose?.("ban-confirmed")
			stage = "cleanup"
			await p.record("ban", m.id, evidence).catch(() => {})
			await remove(p, true)
			return true
		} catch (error) {
			const seconds = Number((error as { seconds?: number } | null)?.seconds)
			p.diagnose?.(seconds > 0 ? "rate-limit" : `${stage}-failed`)
			if (Number.isFinite(seconds) && seconds > 0) resume = now() + 1000 * (seconds + 1)
			if (writing) {
				remember(key, true, 30_000)
				return true
			}
			remember(key, false, 30_000)
			return marked
		}
	}
	return async (p: Review) => {
		const { chatId, senderId, message: m } = p
		if (
			!p.selfId ||
			!localReplyId(m) ||
			m.replyTo?.forumTopic ||
			m.editDate ||
			classifyProtectedTarget({ userId: senderId, selfId: p.selfId, trustedIds: p.trustedIds })
		)
			return false
		const key = [p.accountId, chatId, senderId].join(":")
		const prior = busy.get(key)
		if (prior) await prior
		const cached = recent.get(key)
		if (cached && cached.until > now()) {
			if (cached.confirmedId && cached.confirmedId !== m.id && now() - m.date * 1000 < 90_000)
				await remove(p, false)
			return cached.handled
		}
		if (prior) return prior
		if (now() < resume || busy.size >= 4) {
			p.diagnose?.(now() < resume ? "backoff" : "busy")
			return false
		}
		const run = review(p, key).finally(() => busy.delete(key))
		busy.set(key, run)
		return run
	}
}
