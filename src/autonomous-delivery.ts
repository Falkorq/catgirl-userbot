import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"
import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound"
import type {
	ChannelMessagingAdapter,
	ChannelOutboundAdapter,
	OpenClawConfig,
} from "openclaw/plugin-sdk/core"
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime"
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing"
import { Api, type TelegramClient } from "telegram"

import { type InstalledSticker, sendStickerDocument } from "./actions.js"
import { isChatAllowed, isGroupSenderAllowed, type PluginConfig } from "./config.js"
import { raceWithAbort } from "./lifecycle.js"
import { peerCache, resolveHistoryPeer } from "./peer-cache.js"
import type { PostCommentStore } from "./post-comment-store.js"
import {
	freshPost,
	type PostTask,
	postFingerprint,
	postOrigin,
	postSource,
	verifyPostLink,
} from "./post-comments.js"
import {
	automaticPublication,
	type Edition,
	editorSender,
	publicationFor,
	safeEdition,
	verifiedPublisher,
} from "./publications.js"
import { selectStickerRequest } from "./sticker-request.js"
import { formatTelegramTarget } from "./targets.js"

const channel = "telegram-userbot"
const agentId = "userbot"
type ResolveRoute = NonNullable<ChannelMessagingAdapter["resolveOutboundSessionRoute"]>
type PayloadContext = Parameters<NonNullable<ChannelOutboundAdapter["sendPayload"]>>[0]
type Content = { kind: "text"; text: string } | { kind: "sticker"; emoji: string }
export type AutonomousDeliveryResult = "sent" | "skipped" | "unknown" | "failed"
export interface AutonomousDelivery {
	edition?: Edition
	cfg: OpenClawConfig
	config: PluginConfig
	accountId: string
	client: TelegramClient
	chatId: string
	senderId?: string
	threadId?: number
	replyToId?: number
	signal: AbortSignal
	stillCurrent: () => boolean
	resolveRoute: ResolveRoute
	content: Content
	onTranscriptError?: () => void
}

function activeGroup(
	entity: unknown,
	chatId: string,
): Api.InputPeerChannel | Api.InputPeerChat | undefined {
	if (
		entity instanceof Api.Channel &&
		!entity.broadcast &&
		!entity.left &&
		!entity.min &&
		entity.megagroup &&
		entity.accessHash &&
		!entity.accessHash.isZero() &&
		`-100${entity.id}` === chatId
	) {
		return new Api.InputPeerChannel({ channelId: entity.id, accessHash: entity.accessHash })
	}
	if (
		entity instanceof Api.Chat &&
		!entity.left &&
		!entity.deactivated &&
		!entity.migratedTo &&
		!chatId.startsWith("-100") &&
		`-${entity.id}` === chatId
	) {
		return new Api.InputPeerChat({ chatId: entity.id })
	}
	return undefined
}

/** Separate folders avoid the first combined page starving an archived group.
 * GramJS pages in chunks of 100. Only the exact canonical ID is cached. */
export async function warmExactGroupPeer(
	client: TelegramClient,
	accountId: string,
	chatId: string,
	signal: AbortSignal,
): Promise<boolean> {
	if (!/^-[1-9]\d*$/.test(chatId) || signal.aborted) return false
	for (const folder of [0, 1]) {
		if (signal.aborted) return false
		try {
			const rows = await raceWithAbort(
				client.getDialogs({ folder, limit: 300 }),
				AbortSignal.any([signal, AbortSignal.timeout(4500)]),
			)
			if (signal.aborted) return false
			for (const row of rows) {
				const peer = activeGroup(row.entity, chatId)
				if (!peer) continue
				peerCache.set(accountId, chatId, peer)
				return true
			}
		} catch {
			/* The other folder may still be available. */
		}
	}
	return false
}

type PostGrant = { task: PostTask; store: PostCommentStore }
type DeliveryPurpose = "initiative" | "requested-review" | PostGrant

function current(p: AutonomousDelivery, purpose: DeliveryPurpose): boolean {
	const { chatId, senderId, threadId, replyToId, config, signal } = p
	const group = chatId.startsWith("-")
	if (p.edition || senderId === editorSender) {
		const pub = publicationFor(config, chatId)
		return (
			purpose === "initiative" &&
			!!pub &&
			!!p.edition &&
			pub.style === p.edition.style &&
			senderId === editorSender &&
			automaticPublication(config, chatId) &&
			!signal.aborted &&
			p.client.connected !== false &&
			p.stillCurrent() &&
			threadId === undefined &&
			replyToId === undefined &&
			p.content.kind === "text" &&
			safeEdition(p.content.text)
		)
	}
	if (
		signal.aborted ||
		p.client.connected === false ||
		!p.stillCurrent() ||
		!/^-?[1-9]\d*$/.test(chatId) ||
		!isChatAllowed(config, chatId)
	)
		return false
	if (typeof purpose === "object") {
		const { task } = purpose
		return (
			group &&
			task.room === chatId &&
			postSource(config, chatId) === task.source &&
			senderId === undefined &&
			threadId === undefined &&
			replyToId === task.root.id &&
			task.rows[0] === task.root &&
			freshPost(task.root, config.groups[chatId].autoCommentFrom!) &&
			postOrigin(task.root, chatId, task.source)?.key === task.key &&
			p.content.kind === "text" &&
			p.content.text.length <= 180 &&
			!/[\r\n]/u.test(p.content.text)
		)
	}
	if (purpose === "requested-review") {
		return (
			!group &&
			chatId === config.prioritySenders?.reviewer &&
			config.allowFrom.includes(chatId) &&
			senderId === undefined &&
			threadId === undefined &&
			replyToId === undefined &&
			p.content.kind === "text" &&
			typeof p.content.text === "string" &&
			/^слушай, глянешь профиль @[a-z][a-z\d_]{4,31}\?$/iu.test(p.content.text)
		)
	}
	const policy = config.autonomy
	if (!policy?.enabled || !policy.chats.includes(chatId) || policy.disabledChats.includes(chatId))
		return false
	if (
		senderId !== undefined &&
		(!/^[1-9]\d*$/.test(senderId) || policy.disabledUsers.includes(senderId))
	)
		return false
	if (!group)
		return (
			config.allowFrom.includes(chatId) &&
			!policy.disabledUsers.includes(chatId) &&
			(senderId === undefined || senderId === chatId) &&
			threadId === undefined &&
			replyToId === undefined
		)
	return (
		Object.hasOwn(config.groups, chatId) &&
		(!senderId || isGroupSenderAllowed(config, chatId, senderId)) &&
		(threadId === undefined || (Number.isSafeInteger(threadId) && threadId > 0)) &&
		(replyToId === undefined || (!!senderId && Number.isSafeInteger(replyToId) && replyToId > 0))
	)
}

function sameOrigin(message: Api.Message | undefined, p: AutonomousDelivery): boolean {
	if (
		!(message instanceof Api.Message) ||
		message.id !== p.replyToId ||
		message.out ||
		message.post ||
		message.fwdFrom ||
		message.senderId?.toString() !== p.senderId
	)
		return false
	const peer = message.peerId
	const chat =
		peer instanceof Api.PeerChannel
			? `-100${peer.channelId}`
			: peer instanceof Api.PeerChat
				? `-${peer.chatId}`
				: ""
	const topic = message.replyTo?.forumTopic
		? (message.replyTo.replyToTopId ?? message.replyTo.replyToMsgId)
		: undefined
	return chat === p.chatId && topic === p.threadId
}

type Grant = {
	input: AutonomousDelivery
	purpose: DeliveryPurpose
	peer: Api.TypeInputPeer
	sticker?: InstalledSticker
	token: string
	to: string
	text: string
	started: boolean
	closed: boolean
	confirmedId?: string
}

// The queue stores an opaque nonce, never access to the live grant. After restart,
// cancellation, or even a second adapter attempt the nonce cannot authorize a send.
const active = new AsyncLocalStorage<Grant>()
function refuse(): never {
	throw new PlatformMessageNotDispatchedError("Autonomous delivery is no longer authorized", {
		cause: undefined,
		retryable: false,
	})
}
export function assertOrdinaryDelivery(): void {
	if (active.getStore()) refuse()
}

function requireCurrent(grant: Grant): void {
	if (grant.closed || grant.started || !current(grant.input, grant.purpose)) refuse()
}

/** First branch of the plugin's native sendPayload. Unrelated messages fall through. */
export async function deliverAutonomousPayload(ctx: PayloadContext) {
	const data = ctx.payload.channelData?.[channel]
	const marker =
		data && typeof data === "object" && Object.hasOwn(data, "initiative")
			? (data as { initiative: unknown }).initiative
			: undefined
	const grant = active.getStore()
	if (!grant && marker === undefined) return
	if (!grant || marker !== grant.token) refuse()
	const p = grant.input
	requireCurrent(grant)
	if (
		ctx.signal?.aborted ||
		ctx.accountId !== p.accountId ||
		ctx.to !== grant.to ||
		ctx.text !== grant.text ||
		ctx.payload.text !== grant.text ||
		ctx.mediaUrl ||
		ctx.payload.mediaUrl ||
		ctx.payload.mediaUrls?.length ||
		String(ctx.threadId ?? "") !== String(p.threadId ?? "") ||
		String(ctx.replyToId ?? "") !== String(p.replyToId ?? "")
	)
		refuse()
	await ctx.onPlatformSendDispatch?.()
	ctx.assertDirectAdapterHandoff?.()
	if (ctx.signal?.aborted) refuse()
	requireCurrent(grant)
	if (typeof grant.purpose === "object") {
		// The SDK may reject a batch before any Telegram handoff. Claim only
		// here, and retain the claim even if the network result is unknown.
		if (!(await grant.purpose.store.claim(grant.purpose.task.key))) refuse()
		if (ctx.signal?.aborted) refuse()
		requireCurrent(grant)
	}
	grant.started = true
	const sent = grant.sticker
		? await sendStickerDocument(p.client, grant.peer, grant.sticker, {
				threadId: p.threadId,
				replyToMessageId: p.replyToId,
				silent: ctx.silent,
			})
		: await p.client.sendMessage(grant.peer, {
				message: grant.text,
				parseMode: false,
				linkPreview: false,
				replyTo: p.replyToId ?? p.threadId,
				topMsgId: p.threadId,
				silent: ctx.silent,
			})
	if (!Number.isSafeInteger(sent?.id) || sent.id <= 0)
		throw new Error("Unconfirmed autonomous delivery")
	if (
		p.edition &&
		sent.peerId &&
		(!(sent.peerId instanceof Api.PeerChannel) || `-100${sent.peerId.channelId}` !== p.chatId)
	)
		throw Error("Unconfirmed publication target")
	if (typeof grant.purpose === "object") {
		if (
			sent.peerId &&
			(!(sent.peerId instanceof Api.PeerChannel) || `-100${sent.peerId.channelId}` !== p.chatId)
		)
			throw new Error("Unexpected comment destination")
		if (sent.replyTo && sent.replyTo.replyToMsgId !== p.replyToId)
			throw new Error("Unexpected comment thread")
		await grant.purpose.store.finish(grant.purpose.task.key, sent.id)
	}
	grant.confirmedId = String(sent.id)
	return { channel, messageId: grant.confirmedId, chatId: p.chatId, timestamp: Date.now() }
}

export async function sendAutonomousMessage(
	p: AutonomousDelivery,
	sendBatch: typeof sendDurableMessageBatch = sendDurableMessageBatch,
): Promise<AutonomousDeliveryResult> {
	return sendChecked(p, "initiative", sendBatch)
}

// An explicit owner request is admitted only by the trusted profile handoff.
// The purpose never comes from a model, payload or queued channel metadata.
export async function sendRequestedReview(
	p: AutonomousDelivery,
	sendBatch: typeof sendDurableMessageBatch = sendDurableMessageBatch,
): Promise<AutonomousDeliveryResult> {
	return sendChecked(p, "requested-review", sendBatch)
}

/** Only a locally verified discussion root may use the post-specific delivery path. */
export async function sendPostComment(
	p: AutonomousDelivery,
	grant: PostGrant,
	sendBatch: typeof sendDurableMessageBatch = sendDurableMessageBatch,
): Promise<AutonomousDeliveryResult> {
	return sendChecked(p, grant, sendBatch)
}

async function sendChecked(
	p: AutonomousDelivery,
	purpose: DeliveryPurpose,
	sendBatch: typeof sendDurableMessageBatch,
): Promise<AutonomousDeliveryResult> {
	let grant: Grant | undefined
	try {
		if (!current(p, purpose)) return "skipped"
		const { cfg, accountId, chatId, threadId, client, signal, content } = p
		const group = chatId.startsWith("-")
		const kind = group ? "group" : "direct"
		const to = formatTelegramTarget(chatId, kind)
		const text = content.kind === "text" ? content.text.trim() : `[стикер ${content.emoji}]`
		if (
			!text ||
			text.length > 1000 ||
			text.includes("\0") ||
			/^(?:\/|<silence>|NO_REPLY$)|\[\[/iu.test(text) ||
			(content.kind === "sticker" && (!content.emoji.trim() || content.emoji.length > 20))
		)
			return "skipped"
		const inbound = resolveAgentRoute({ cfg, accountId, channel, peer: { kind, id: chatId } })
		if (
			inbound.agentId !== agentId ||
			inbound.accountId !== accountId ||
			inbound.sessionKey === inbound.mainSessionKey
		)
			return "skipped"
		const route = await p.resolveRoute({ cfg, agentId, accountId, target: to, threadId })
		if (
			!route ||
			route.sessionKey !== inbound.sessionKey ||
			route.chatType !== kind ||
			route.to !== to ||
			route.peer.kind !== kind ||
			route.peer.id !== chatId ||
			String(route.threadId ?? "") !== String(threadId ?? "") ||
			!current(p, purpose)
		)
			return "skipped"
		const preflight = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
		// One unavailable destination should not disable the entire account. Failures
		// after durable admission are handled separately and are never retried here.
		const peer = await raceWithAbort(
			resolveHistoryPeer(client, accountId, chatId),
			preflight,
		).catch(() => undefined)
		if (!peer || !current(p, purpose)) return "skipped"
		const entity = await raceWithAbort(client.getEntity(peer), preflight).catch(() => undefined)
		if (
			p.edition
				? !verifiedPublisher(entity, publicationFor(p.config, chatId)!)
				: group
					? !activeGroup(entity, chatId) ||
						(threadId !== undefined && !(entity instanceof Api.Channel && entity.forum))
					: !(entity instanceof Api.User) ||
						entity.bot ||
						entity.self ||
						entity.deleted ||
						entity.min ||
						String(entity.id) !== chatId
		)
			return "skipped"
		if (!current(p, purpose)) return "skipped"
		let sticker: InstalledSticker | undefined
		if (content.kind === "sticker") {
			const match = await raceWithAbort(
				selectStickerRequest(client, accountId, { emoji: content.emoji }),
				preflight,
			).catch(() => undefined)
			if (!match?.matchedEmoji || match.usedFallback || !current(p, purpose)) return "skipped"
			sticker = match.sticker
		}
		if (typeof purpose === "object") {
			const { task, store } = purpose
			if (
				store.has(task.key) ||
				!(await verifyPostLink(client, peer, chatId, task.source, preflight))
			)
				return "skipped"
			const ids = task.rows.map((m) => m.id)
			if (!ids.length || ids.length > 10 || !current(p, purpose)) return "skipped"
			const rows = await raceWithAbort(client.getMessages(peer, { ids }), preflight)
			if (
				rows.length !== ids.length ||
				rows.some(
					(m, i) => !m || m.id !== ids[i] || postOrigin(m, chatId, task.source)?.key !== task.key,
				) ||
				postFingerprint(rows) !== postFingerprint(task.rows)
			)
				return "skipped"
			// A reply already sent manually (or from another device) also counts.
			const replies = await raceWithAbort(
				client.getMessages(peer, { replyTo: task.root.id, limit: 500 }),
				preflight,
			)
			if (replies.some((m) => m?.out && ids.includes(m.replyTo?.replyToMsgId ?? 0))) {
				await store.claim(task.key)
				return "skipped"
			}
			if (!current(p, purpose) || preflight.aborted || store.has(task.key)) return "skipped"
		} else if (p.replyToId !== undefined) {
			const rows = await raceWithAbort(
				client.getMessages(peer, { ids: [p.replyToId] }),
				preflight,
			).catch(() => undefined)
			if (rows?.length !== 1 || !sameOrigin(rows[0], p)) return "skipped"
		}
		// Check Telegram itself as well as local arrival counters. An outgoing
		// message from another device or a delayed update also breaks the silence.
		if (purpose === "initiative") {
			const tail = await raceWithAbort(client.getMessages(peer, { limit: 1 }), preflight).catch(
				() => undefined,
			)
			if (!tail || tail.length > 1) return "skipped"
			if (p.edition && (tail[0]?.id ?? 0) !== p.edition.tail) return "skipped"
			if (tail.length) {
				const seconds = tail[0]?.date
				if (
					!Number.isSafeInteger(seconds) ||
					seconds <= 0 ||
					Date.now() - seconds * 1000 < 3_600_000
				)
					return "skipped"
			}
		}
		if (!current(p, purpose)) return "skipped"
		const ticket: Grant = {
			input: p,
			purpose,
			peer,
			sticker,
			token: randomUUID(),
			to,
			text,
			started: false,
			closed: false,
		}
		grant = ticket
		const result = await active.run(ticket, () =>
			sendBatch({
				cfg,
				channel,
				accountId,
				to,
				threadId,
				signal,
				payloads: [{ text, channelData: { [channel]: { initiative: ticket.token } } }],
				replyToId: p.replyToId?.toString(),
				transcriptRoute: route,
				session: { policyKey: route.sessionKey, agentId, conversationKind: kind },
				durability: "required",
				deliveryRetryOwner: "caller",
				// Zero selects the SDK default. Use its smallest budget and reject
				// all recovery attempts that lack the original unconsumed grant.
				maxRetries: 1,
				assertDirectAdapterHandoff: () => requireCurrent(ticket),
				withDirectAdapterHandoff: (run) => active.run(ticket, run),
				onTranscriptDiagnostic: () => p.onTranscriptError?.(),
			}),
		)
		if (
			result.status === "sent" &&
			ticket.confirmedId &&
			result.results.some((r) => r.messageId === ticket.confirmedId)
		)
			return "sent"
		if (ticket.started || result.status === "sent" || result.status === "partial_failed")
			return "unknown"
		return result.status === "suppressed" || !current(p, purpose) ? "skipped" : "failed"
	} catch {
		if (grant?.started) return "unknown"
		return p.signal.aborted ? "skipped" : "failed"
	} finally {
		if (grant) grant.closed = true
	}
}
