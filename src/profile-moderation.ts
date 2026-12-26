import { Api, type TelegramClient } from "telegram"
import type { PluginConfig } from "./config.js"
import { localReplyId } from "./inbound-turns.js"
import { classifyProtectedTarget } from "./moderation.js"
import { resolveHistoryPeer } from "./peer-cache.js"
import { type PersonalChannelSource, readPersonalChannel } from "./personal-channel.js"
import type { SpamBotProfileInput } from "./spam-bots.js"
import { type CleanupResult, type createSpamCleanup, moderationOptIn } from "./spam-cleanup.js"

export function profilePolicy(cfg: PluginConfig, chat: string, sender: string) {
	return (
		cfg.groups[chat]?.banMarkedPersonalChannel === true &&
		cfg.groups[chat].replyToChannelComments === true &&
		moderationOptIn(cfg, chat, sender, "cleanSpamAfterBan")
	)
}

const MAX_ACTIVE_PROFILE_LOOKUPS = 4
const MAX_WAITING_PROFILE_LOOKUPS = 8

// Only a Telegram RPC error with code 400 and the exact USER_NOT_PARTICIPANT
// message proves that a channel commenter is outside the discussion group.
// Network, flood and other RPC failures must keep failing the review.
function isUserNotParticipant(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false
	const { code, errorMessage, message } = error as {
		code?: unknown
		errorMessage?: unknown
		message?: unknown
	}
	if (code !== 400) return false
	if (errorMessage !== undefined)
		return typeof errorMessage === "string" && errorMessage === "USER_NOT_PARTICIPANT"
	return (
		typeof message === "string" &&
		(message === "USER_NOT_PARTICIPANT" || /^400:\s*USER_NOT_PARTICIPANT(?:\s|$)/u.test(message))
	)
}

const NOT_APPLICABLE = Symbol("cached-outcome-not-applicable")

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
		source?: PersonalChannelSource,
	) => Promise<void>
	avatarMarker?: (user: Api.User) => Promise<"marked" | "clear" | "unknown">
	spamJudge?: (input: SpamBotProfileInput) => Promise<boolean>
	diagnose?: (code: string) => void
}

// Per account. The only retained profile data is a short-lived negative result.
// No catch-up scan, no model-selected ID and no second attempt at an uncertain write.
export function createProfileModerator(now = Date.now) {
	const recent = new Map<
		string,
		{ until: number; handled: boolean; confirmedId?: number; onlyForId?: number }
	>()
	const busy = new Map<string, Promise<boolean>>()
	const waiters: Array<() => void> = []
	let active = 0
	let resume = 0
	function remember(
		key: string,
		handled: boolean,
		duration: number,
		confirmedId?: number,
		onlyForId?: number,
	) {
		recent.delete(key)
		recent.set(key, {
			until: now() + duration,
			handled,
			confirmedId,
			onlyForId,
		})
		if (recent.size > 1024) recent.delete(recent.keys().next().value!)
	}
	async function acquire() {
		while (active >= MAX_ACTIVE_PROFILE_LOOKUPS) {
			if (waiters.length >= MAX_WAITING_PROFILE_LOOKUPS) return false
			await new Promise<void>((resolve) => waiters.push(resolve))
		}
		active++
		return true
	}
	function release() {
		active--
		const next = waiters.shift()
		if (next) next()
	}
	async function remove(
		p: Review,
		retry: boolean,
		verifiedNonParticipant = false,
		source?: PersonalChannelSource,
	): Promise<CleanupResult | undefined> {
		const { spam, chatId, senderId, message: m } = p
		if (
			!p.allowed() ||
			!spam.matches(chatId, senderId, m) ||
			!spam.linkExact(chatId, senderId, m.id)
		)
			return
		let result: CleanupResult | undefined
		for (const wait of retry ? [0, 550, 1600] : [0]) {
			if (wait) await new Promise((resolve) => setTimeout(resolve, wait))
			if (!p.allowed()) break
			result = await spam.cleanup({
				...p,
				messageId: m.id,
				stillAllowed: p.allowed,
				canDelete: p.rights,
				record: (id) => p.record("delete", id, source),
				...(verifiedNonParticipant ? { verifiedNonParticipant: true } : {}),
			})
			if (result.status !== "unverified") break
		}
		return result
	}
	async function cachedOutcome(
		p: Review,
		key: string,
	): Promise<boolean | undefined | typeof NOT_APPLICABLE> {
		const cached = recent.get(key)
		if (!cached || cached.until <= now()) return
		// A delete-only outcome belongs to that exact comment; another comment
		// from the same non-participant must fall through to its own review.
		if (cached.onlyForId !== undefined && cached.onlyForId !== p.message.id) return NOT_APPLICABLE
		if (
			cached.confirmedId &&
			cached.confirmedId !== p.message.id &&
			now() - p.message.date * 1000 < 90_000
		)
			await remove(p, false)
		return cached.handled
	}
	async function afterPrior(p: Review, key: string, prior: Promise<boolean>) {
		const outcome = await prior
		const cached = await cachedOutcome(p, key)
		if (cached === NOT_APPLICABLE) return
		return cached ?? outcome
	}
	async function review(p: Review, key: string) {
		const { client, chatId, accountId, senderId, message: m, spam } = p
		const valid = () =>
			p.allowed() && now() - m.date * 1000 < 90_000 && m.date * 1000 <= now() + 15_000
		let confirmed = false
		let stage = "profile"
		try {
			if (!valid() || !spam.matches(chatId, senderId, m)) return false
			let evidence: PersonalChannelSource | undefined
			const spamJudge = p.spamJudge
			const verdict = await readPersonalChannel(client, accountId, senderId, {
				comment: { chatId, message: m },
				bio: true,
				avatar: p.avatarMarker,
				spamJudge: spamJudge ? async (input) => (valid() ? spamJudge(input) : false) : undefined,
				diagnose: p.diagnose,
				onSource: (source) => {
					evidence = source
				},
			})
			if (verdict !== "marked") {
				p.diagnose?.(verdict)
				remember(key, false, verdict === "clear" ? 5 * 60_000 : 30_000)
				return false
			}
			if (!valid()) {
				p.diagnose?.("expired")
				return false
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
			let check: Api.channels.ChannelParticipant | undefined
			try {
				check = await client.invoke(
					new Api.channels.GetParticipant({ channel: peer, participant: user }),
				)
			} catch (error) {
				if (!isUserNotParticipant(error)) throw error
			}
			if (check) {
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
					!isOrdinaryMember
				) {
					p.diagnose?.("not-ordinary")
					return true
				}
			}
			if (!valid()) {
				p.diagnose?.("expired")
				return false
			}
			// The write is bound to the two exact peers checked above.
			stage = "ban"
			let rejected = false
			try {
				await client.invoke(
					new Api.channels.EditBanned({
						channel: peer,
						participant: user,
						bannedRights: new Api.ChatBannedRights({ viewMessages: true, untilDate: 0 }),
					}),
				)
			} catch (error) {
				if (!isUserNotParticipant(error)) throw error
				rejected = true
			}
			if (rejected) {
				// A non-member cannot be banned, but the marked profile and live
				// comment are verified. Delete only that comment without recording,
				// reporting or caching a ban, and do not retry an uncertain write.
				p.diagnose?.("ban-rejected")
				stage = "cleanup"
				const result = await remove(p, false, true, evidence)
				if (result?.status === "deleted" && result.deleted > 0 && !result.failed) {
					remember(key, true, 180_000, undefined, m.id)
					return true
				}
				remember(key, false, 30_000)
				return false
			}
			remember(key, true, 180_000, m.id)
			confirmed = true
			p.diagnose?.("ban-confirmed")
			stage = "cleanup"
			await p.record("ban", m.id, evidence).catch(() => {})
			await remove(p, true)
			return true
		} catch (error) {
			const seconds = Number((error as { seconds?: number } | null)?.seconds)
			p.diagnose?.(seconds > 0 ? "rate-limit" : `${stage}-failed`)
			if (Number.isFinite(seconds) && seconds > 0) resume = now() + 1000 * (seconds + 1)
			if (confirmed) return true
			// A transient read/reread failure or an unconfirmed write must not
			// swallow the comment as handled: it still gets a normal turn. The
			// short negative cache avoids retrying an uncertain write immediately.
			remember(key, false, 30_000)
			return false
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
		if (prior) {
			const outcome = await afterPrior(p, key, prior)
			if (outcome !== undefined) return outcome
		}
		const cachedBefore = await cachedOutcome(p, key)
		if (cachedBefore !== undefined && cachedBefore !== NOT_APPLICABLE) return cachedBefore
		if (now() < resume) {
			p.diagnose?.("backoff")
			return false
		}
		if (!(await acquire())) {
			p.diagnose?.("busy")
			return false
		}
		try {
			const raced = busy.get(key)
			if (raced) {
				const outcome = await afterPrior(p, key, raced)
				if (outcome !== undefined) return outcome
			}
			const cachedAfter = await cachedOutcome(p, key)
			if (cachedAfter !== undefined && cachedAfter !== NOT_APPLICABLE) return cachedAfter
			const racedAgain = busy.get(key)
			if (racedAgain) {
				const outcome = await afterPrior(p, key, racedAgain)
				if (outcome !== undefined) return outcome
			}
			if (now() < resume) {
				p.diagnose?.("backoff")
				return false
			}
			const run = review(p, key)
			busy.set(key, run)
			try {
				return await run
			} finally {
				if (busy.get(key) === run) busy.delete(key)
			}
		} finally {
			release()
		}
	}
}
