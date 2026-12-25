import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import type { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound"
import { buildChannelOutboundSessionRoute, type OpenClawConfig } from "openclaw/plugin-sdk/core"
import { Api, type TelegramClient } from "telegram"

import { invalidateStickerCache } from "../actions.js"
import {
	type AutonomousDelivery,
	assertOrdinaryDelivery,
	deliverAutonomousPayload,
	sendAutonomousMessage,
	sendPostComment,
	sendRequestedReview,
	warmExactGroupPeer,
} from "../autonomous-delivery.js"
import { resolveConfig } from "../config.js"
import { peerCache } from "../peer-cache.js"
import { drawings } from "../sticker-drawings.js"
import { parseTelegramTarget } from "../targets.js"

type Batch = Parameters<typeof sendDurableMessageBatch>[0]
type Payload = Parameters<typeof deliverAutonomousPayload>[0]
const channel = "telegram-userbot"
const group = "-10042"
const accountId = "autonomous-test"
const hash = bigInt(123)
const chat = (overrides = {}) =>
	new Api.Channel({
		id: bigInt(42),
		megagroup: true,
		forum: true,
		accessHash: hash,
		...overrides,
	} as never)
const peer = new Api.InputPeerChannel({ channelId: bigInt(42), accessHash: hash })
const member = new Api.InputPeerUser({ userId: bigInt(7), accessHash: hash })
const parent = (overrides = {}) =>
	Object.create(
		Api.Message.prototype,
		Object.getOwnPropertyDescriptors({
			id: 56,
			date: Math.floor(Date.now() / 1000) - 7200,
			senderId: 7,
			peerId: new Api.PeerChannel({ channelId: bigInt(42) }),
			replyTo: { forumTopic: true, replyToMsgId: 25 },
			...overrides,
		}),
	)

function setup(groupChat = false) {
	peerCache.clear(accountId)
	invalidateStickerCache(accountId)
	const cfg: OpenClawConfig = {
		agents: { entries: { userbot: {}, main: {} } },
		bindings: [{ agentId: "userbot", match: { channel, accountId } }],
		session: { dmScope: "per-channel-peer" },
	}
	const sent: Array<{ peer: unknown; options: Record<string, unknown> }> = []
	const transmit = async (peer: unknown, options: Record<string, unknown>) => {
		sent.push({ peer, options })
		return { id: 123 }
	}
	const client = {
		connected: true,
		getInputEntity: async () => (groupChat ? peer : member),
		getEntity: async () => (groupChat ? chat() : new Api.User({ id: bigInt(7) })),
		getMessages: async () => [parent()],
		invoke: async (req: unknown) => {
			if (req instanceof Api.messages.GetAllStickers)
				return { sets: [{ id: bigInt(1), title: "cats", accessHash: hash }] }
			if (req instanceof Api.messages.GetStickerSet)
				return {
					documents: [
						new Api.Document({
							id: bigInt(5),
							attributes: [new Api.DocumentAttributeSticker({ alt: "😹" } as never)],
						} as never),
					],
				}
			assert.fail("unexpected provider call")
		},
		sendMessage: transmit,
		sendFile: transmit,
	} as unknown as TelegramClient
	const config = resolveConfig({
		autonomy: { enabled: true, chats: ["7", group] },
		allowFrom: ["7"],
		groups: { [group]: { allowFrom: ["7"] } },
	})
	const controller = new AbortController()
	const p: AutonomousDelivery = {
		cfg,
		accountId,
		config,
		client,
		chatId: groupChat ? group : "7",
		senderId: "7",
		threadId: groupChat ? 25 : undefined,
		signal: controller.signal,
		stillCurrent: () => true,
		content: { kind: "text", text: "ну как там твой кот" },
		resolveRoute: ({ cfg, agentId, target, threadId }) => {
			const dest = parseTelegramTarget(target)!
			return buildChannelOutboundSessionRoute({
				cfg,
				channel,
				accountId,
				agentId,
				peer: { kind: dest.chatType, id: dest.chatId },
				from: target,
				to: target,
				chatType: dest.chatType,
				threadId: threadId ?? undefined,
			})
		},
	}
	return { p, sent, controller }
}

function payload(b: Batch): Payload {
	const payload = b.payloads[0]
	return {
		cfg: b.cfg,
		accountId: b.accountId,
		to: b.to,
		text: payload.text!,
		payload,
		threadId: b.threadId,
		replyToId: b.replyToId,
		signal: b.signal,
		assertDirectAdapterHandoff: b.assertDirectAdapterHandoff,
	}
}
const send: typeof sendDurableMessageBatch = async (b) => {
	const result = await deliverAutonomousPayload(payload(b))
	assert.ok(result)
	return {
		status: "sent",
		results: [result],
		receipt: { parts: [], platformMessageIds: [result.messageId], sentAt: Date.now() },
	}
}
const noBatch: typeof sendDurableMessageBatch = async () => assert.fail("no durable batch expected")

it("binds a standalone channel publication to the verified broadcast, new-post check, role and original grant", async () => {
	const { p, sent } = setup(true)
	p.config.publications = [{ id: group, handle: "my_edits", style: "main", automatic: true }]
	delete p.config.groups[group]
	p.senderId = "channel-editor"
	p.threadId = undefined
	p.edition = { style: "main", topic: "редактор", tail: 56 }
	p.content = { kind: "text", text: "ещё один кадр и в бит" }
	const fake = p.client as unknown as { getEntity: () => Promise<Api.Channel> }
	fake.getEntity = async () =>
		chat({
			broadcast: true,
			megagroup: false,
			username: "my_edits",
			adminRights: new Api.ChatAdminRights({ postMessages: true }),
		})
	assert.equal(await sendAutonomousMessage(p, send), "sent")
	assert.equal(sent.length, 1)
	p.edition.tail = 57
	assert.equal(await sendAutonomousMessage(p, noBatch), "skipped")
	p.edition.tail = 56
	fake.getEntity = async () =>
		chat({
			broadcast: true,
			megagroup: false,
			username: "my_edits",
			adminRights: new Api.ChatAdminRights({ deleteMessages: true }),
		})
	assert.equal(await sendAutonomousMessage(p, noBatch), "skipped")
	p.senderId = "7"
	assert.equal(await sendAutonomousMessage(p, noBatch), "skipped")
	assert.equal(sent.length, 1)
})
function discussion() {
	const fixture = setup(true)
	const { p } = fixture
	const date = Math.floor(Date.now() / 1000)
	const source = "-10084"
	const sender = new Api.PeerChannel({ channelId: bigInt(84) })
	const root = new Api.Message({
		id: 56,
		date,
		peerId: new Api.PeerChannel({ channelId: bigInt(42) }),
		fromId: sender,
		fwdFrom: new Api.MessageFwdHeader({ fromId: sender, channelPost: 99, date }),
		message: "фото кота",
	})
	p.config.groups[group] = {
		allowFrom: ["*"],
		replyToChannelComments: true,
		autoCommentChannelId: source,
		autoCommentFrom: date - 60,
	}
	delete p.senderId
	delete p.threadId
	p.replyToId = root.id
	const remote = { linked: 84, rows: [root], replies: [] as Api.Message[] }
	Object.assign(p.client, {
		invoke: async (request: unknown) => {
			assert.ok(request instanceof Api.channels.GetFullChannel)
			return {
				fullChat: new Api.ChannelFull({
					id: bigInt(42),
					linkedChatId: bigInt(remote.linked),
				} as never),
				chats: [chat()],
			}
		},
	})
	p.client.getMessages = async (target, options) => {
		assert.equal(target, peer)
		if (options?.ids) {
			assert.deepEqual(options.ids, [56])
			return remote.rows as never
		}
		assert.equal(options?.replyTo, 56)
		return remote.replies as never
	}
	const ledger = new Map<string, number | undefined>()
	const grant: Parameters<typeof sendPostComment>[1] = {
		task: { room: group, source, key: "-10042:-10084:post-99", root, rows: [root] },
		store: {
			has: (key) => ledger.has(key),
			async claim(key) {
				if (ledger.has(key)) return false
				ledger.set(key, undefined)
				return true
			},
			async finish(key, id) {
				assert.ok(ledger.has(key))
				ledger.set(key, id)
			},
			async flush() {},
			async pendingRetries() {
				return []
			},
			async saveRetry() {},
			async deleteRetry() {},
		},
	}
	return { ...fixture, remote, grant, ledger }
}

it("replies once to the linked discussion copy, never the source post or an unrelated comment", async () => {
	const { p, remote, grant, sent, ledger } = discussion()
	remote.replies = [
		parent({ out: false, replyTo: { replyToMsgId: 56 } }),
		parent({ out: true, replyTo: { replyToMsgId: 57 } }),
	]
	const result = await sendPostComment(p, grant, async (b) => {
		assert.equal(b.to, "group:-10042")
		assert.equal(b.replyToId, "56")
		assert.equal(b.threadId, undefined)
		assert.equal(b.session?.policyKey, "agent:userbot:telegram-userbot:group:-10042")
		assert.equal(b.transcriptRoute?.sessionKey, b.session.policyKey)
		assert.equal(b.durability, "required")
		assert.equal(b.deliveryRetryOwner, "caller")
		assert.equal(ledger.has(grant.task.key), false)
		await assert.rejects(deliverAutonomousPayload({ ...payload(b), replyToId: "99" }))
		await assert.rejects(deliverAutonomousPayload({ ...payload(b), to: "group:-10084" }))
		assert.equal(ledger.has(grant.task.key), false)
		return send(b)
	})
	assert.equal(result, "sent")
	assert.equal(ledger.get(grant.task.key), 123)
	assert.equal(await sendPostComment(p, grant, noBatch), "skipped")
	assert.equal(sent.length, 1)
	assert.equal(sent[0].peer, peer)
	assert.equal(sent[0].options.replyTo, 56)
	assert.equal(sent[0].options.topMsgId, undefined)
})

it("requires an unmodified linked post, a valid group policy and no separate requester", async () => {
	const { p, grant, remote, sent, ledger } = discussion()
	for (const patch of [
		{ senderId: "7" },
		{ threadId: 25 },
		{ replyToId: 99 },
		{ chatId: grant.task.source },
		{ content: { kind: "sticker" as const, emoji: "😹" } },
		{ content: { kind: "text" as const, text: "а\nб" } },
	]) {
		assert.equal(await sendPostComment({ ...p, ...patch }, grant, noBatch), "skipped")
	}
	p.config.autonomy.enabled = false
	assert.equal(await sendPostComment(p, grant, noBatch), "skipped")
	p.config.autonomy.enabled = true
	p.config.autonomy.disabledChats = [group]
	assert.equal(await sendPostComment(p, grant, noBatch), "skipped")
	p.config.autonomy.disabledChats = []
	remote.linked = 85
	assert.equal(await sendPostComment(p, grant, noBatch), "skipped")
	remote.linked = 84
	remote.rows = [parent({ ...grant.task.root, message: "изменённый пост" })]
	assert.equal(await sendPostComment(p, grant, noBatch), "skipped")
	remote.rows = []
	assert.equal(await sendPostComment(p, grant, noBatch), "skipped")
	assert.equal(ledger.size, 0)
	assert.equal(sent.length, 0)
})

it("suppresses an existing manual reply even if that reply later disappears", async () => {
	const { p, grant, remote, sent, ledger } = discussion()
	remote.replies = [parent({ out: true, replyTo: { replyToMsgId: 56 } })]
	assert.equal(await sendPostComment(p, grant, noBatch), "skipped")
	assert.ok(ledger.has(grant.task.key))
	remote.replies = []
	assert.equal(await sendPostComment(p, grant, noBatch), "skipped")
	assert.equal(sent.length, 0)
})

it("checks discussion authorization again at the final Telegram handoff", async () => {
	const { p, grant, sent, ledger } = discussion()
	let dispatched = false
	const outcome = await sendPostComment(p, grant, async (b) => {
		await assert.rejects(
			deliverAutonomousPayload({
				...payload(b),
				onPlatformSendDispatch: async () => {
					dispatched = true
					p.config.groups[group].autoCommentChannelId = "-10085"
				},
			}),
		)
		return { status: "failed", error: new Error("authorization changed") }
	})
	assert.equal(dispatched, true)
	assert.equal(outcome, "skipped")
	assert.equal(sent.length, 0)
	assert.equal(ledger.size, 0)
})

it("can retry a rejected queue entry until Telegram dispatch actually begins", async () => {
	const { p, grant, ledger, sent } = discussion()
	assert.equal(
		await sendPostComment(p, grant, async () => ({
			status: "failed",
			stage: "queue",
			error: new Error("outbox unavailable"),
		})),
		"failed",
	)
	assert.equal(ledger.size, 0)
	assert.equal(sent.length, 0)
	const transmit = p.client.sendMessage.bind(p.client)
	let claimedBeforeSend = false
	p.client.sendMessage = async (...args) => {
		claimedBeforeSend = ledger.has(grant.task.key)
		return transmit(...args)
	}
	assert.equal(await sendPostComment(p, grant, send), "sent")
	assert.equal(claimedBeforeSend, true)
	assert.equal(ledger.get(grant.task.key), 123)
	assert.equal(sent.length, 1)
})

it("admits just one Telegram dispatch when two durable deliveries race for the same post", async () => {
	const { p, grant, ledger, sent } = discussion()
	const ready = Promise.withResolvers<void>()
	let count = 0
	const simultaneous: typeof sendDurableMessageBatch = async (b) => {
		if (++count === 2) ready.resolve()
		await ready.promise
		return send(b)
	}
	const results = await Promise.all([
		sendPostComment(p, grant, simultaneous),
		sendPostComment(p, grant, simultaneous),
	])
	assert.equal(results.filter((result) => result === "sent").length, 1)
	assert.equal(ledger.get(grant.task.key), 123)
	assert.equal(sent.length, 1)
})

it("never retries uncertain comments or confirms a receipt pointing outside the discussion", async () => {
	for (const outcome of ["timeout", "wrong peer", "wrong thread"]) {
		const { p, grant, ledger } = discussion()
		let attempts = 0
		p.client.sendMessage = async () => {
			attempts++
			if (outcome === "timeout") throw new Error("unknown transport outcome")
			return parent({
				id: 58,
				peerId: new Api.PeerChannel({ channelId: bigInt(outcome === "wrong peer" ? 84 : 42) }),
				replyTo: { replyToMsgId: outcome === "wrong thread" ? 99 : 56 },
			})
		}
		assert.equal(await sendPostComment(p, grant, send), "unknown")
		assert.ok(ledger.has(grant.task.key))
		assert.equal(ledger.get(grant.task.key), undefined)
		assert.equal(await sendPostComment(p, grant, noBatch), "skipped")
		assert.equal(attempts, 1)
	}
})

const reviewText = "слушай, глянешь профиль @Test_7?"
function review() {
	const fixture = setup()
	const { p } = fixture
	p.config = resolveConfig({
		prioritySenders: { owner: "8", reviewer: "7" },
		allowFrom: ["7", "8"],
	})
	delete p.senderId
	p.content = { kind: "text", text: reviewText }
	return fixture
}

it("delivers a requested review once to Reviewer's DM with its own transcript even during a conversation", async () => {
	const { p, sent } = review()
	let reads = 0
	p.client.getMessages = async () => {
		reads++
		return [parent({ date: Math.floor(Date.now() / 1000) })] as never
	}
	assert.equal(p.config.autonomy.enabled, false)
	let queued: Payload | undefined
	const outcome = await sendRequestedReview(p, async (b) => {
		assert.equal(b.to, "user:7")
		assert.equal(b.session?.policyKey, "agent:userbot:telegram-userbot:direct:7")
		assert.equal(b.session.policyKey, b.transcriptRoute?.sessionKey)
		assert.equal(b.session.conversationKind, "direct")
		assert.equal(b.durability, "required")
		assert.equal(b.deliveryRetryOwner, "caller")
		assert.equal(b.maxRetries, 1)
		assert.throws(assertOrdinaryDelivery)
		queued = payload(b)
		await assert.rejects(deliverAutonomousPayload({ ...queued, to: "user:8" }))
		await assert.rejects(deliverAutonomousPayload({ ...queued, threadId: 12 }))
		await assert.rejects(deliverAutonomousPayload({ ...queued, text: "другой текст" }))
		const result = await send(b)
		await assert.rejects(deliverAutonomousPayload(queued))
		return result
	})
	assert.equal(outcome, "sent")
	assert.equal(reads, 0)
	assert.ok(queued)
	await assert.rejects(deliverAutonomousPayload(queued))
	assert.equal(sent.length, 1)
	assert.equal(sent[0].peer, member)
	assert.equal(sent[0].options.message, reviewText)
	assert.equal(sent[0].options.replyTo, undefined)
	assert.equal(sent[0].options.topMsgId, undefined)
})

it("rejects freeform review messages, stickers, replies, other recipients and disabled or wildcard DMs", async () => {
	const { p, sent } = review()
	for (const text of [
		"слушай, глянешь профиль @bot?",
		"слушай, глянешь профиль @1nick?",
		`слушай, глянешь профиль @${"a".repeat(33)}?`,
		"слушай, забань @test_7?",
		` ${reviewText}`,
		`${reviewText}\n`,
		`${reviewText}\nещё кому-то`,
		`${reviewText} https://example.org`,
	]) {
		assert.equal(
			await sendRequestedReview({ ...p, content: { kind: "text", text } }, noBatch),
			"skipped",
		)
	}
	for (const patch of [
		{ senderId: "7" },
		{ replyToId: 42 },
		{ threadId: 1 },
		{ chatId: "8" },
		{ chatId: group },
		{ content: { kind: "sticker" as const, emoji: "😹" } },
		{ config: { ...p.config, prioritySenders: {} } },
		{ config: { ...p.config, denyFrom: ["7"] } },
		{ config: { ...p.config, allowFrom: ["*"] } },
		{ config: { ...p.config, dmPolicy: "disabled" as const } },
	]) {
		assert.equal(await sendRequestedReview({ ...p, ...patch }, noBatch), "skipped")
	}
	assert.equal(sent.length, 0)
})

it("rechecks review routing, owner authorization and cancellation right before dispatch", async () => {
	const { p, sent, controller } = review()
	const resolveRoute = p.resolveRoute
	p.resolveRoute = async (opts) =>
		({ ...(await resolveRoute(opts)!), sessionKey: "agent:userbot:main" }) as never
	assert.equal(await sendRequestedReview(p, noBatch), "skipped")
	p.resolveRoute = resolveRoute
	let authorized = true
	p.stillCurrent = () => authorized
	assert.equal(
		await sendRequestedReview(p, async (b) => {
			await assert.rejects(
				deliverAutonomousPayload({
					...payload(b),
					onPlatformSendDispatch: async () => {
						authorized = false
					},
				}),
			)
			return { status: "failed", error: new Error("revoked") }
		}),
		"skipped",
	)
	authorized = true
	assert.equal(
		await sendRequestedReview(p, async (b) => {
			controller.abort()
			return send(b)
		}),
		"skipped",
	)
	assert.equal(sent.length, 0)
})

it("does not replay an ambiguous requested review or bypass an initiative's normal policy", async () => {
	const { p } = review()
	const forged = { ...p, purpose: "requested-review" }
	assert.equal(await sendAutonomousMessage(forged, noBatch), "skipped")
	p.config.autonomy.enabled = true
	p.config.autonomy.chats = ["7"]
	p.client.getMessages = async () => [parent({ date: Math.floor(Date.now() / 1000) })] as never
	assert.equal(await sendAutonomousMessage(forged, noBatch), "skipped")
	let attempts = 0
	p.client.sendMessage = async () => {
		attempts++
		throw new Error("transport timeout")
	}
	let queued: Payload | undefined
	assert.equal(
		await sendRequestedReview(p, async (b) => {
			queued = payload(b)
			await assert.rejects(deliverAutonomousPayload(queued), /transport timeout/)
			await assert.rejects(deliverAutonomousPayload(queued))
			return { status: "failed", error: new Error("offline") }
		}),
		"unknown",
	)
	assert.ok(queued)
	await assert.rejects(deliverAutonomousPayload(queued))
	assert.equal(attempts, 1)
})

it("rechecks the latest Telegram timestamp before sending, including other devices", async () => {
	for (const out of [true, false]) {
		const { p, sent } = setup()
		p.client.getMessages = async () =>
			[parent({ date: Math.floor(Date.now() / 1000), out })] as never
		assert.equal(await sendAutonomousMessage(p, noBatch), "skipped")
		p.client.getMessages = async () => {
			throw new Error("offline")
		}
		assert.equal(await sendAutonomousMessage(p, noBatch), "skipped")
		assert.equal(sent.length, 0)
		p.client.getMessages = async () => [] as never
		assert.equal(await sendAutonomousMessage(p, send), "sent")
	}
})

it("routes a single confirmed DM through durable delivery and records destination history", async () => {
	const { p, sent } = setup()
	let saved: Payload | undefined
	assert.equal(
		await sendAutonomousMessage(p, async (b) => {
			assert.equal(b.session?.key, undefined)
			assert.equal(b.session?.policyKey, "agent:userbot:telegram-userbot:direct:7")
			assert.equal(b.session.policyKey, b.transcriptRoute?.sessionKey)
			assert.equal(b.session.conversationKind, "direct")
			assert.equal(b.durability, "required")
			assert.equal(b.deliveryRetryOwner, "caller")
			assert.equal(b.maxRetries, 1)
			assert.equal(b.retryAmbiguousFinalText, undefined)
			assert.throws(assertOrdinaryDelivery)
			saved = payload(b)
			const result = await send(b)
			await assert.rejects(deliverAutonomousPayload(saved))
			return result
		}),
		"sent",
	)
	assert.equal(sent.length, 1)
	assert.equal(sent[0].peer, member)
	assert.equal(sent[0].options.message, "ну как там твой кот")
	assert.equal(sent[0].options.replyTo, undefined)
	assert.ok(saved)
	await assert.rejects(deliverAutonomousPayload(saved))
	assert.equal(await deliverAutonomousPayload({ ...saved, payload: { text: "test" } }), undefined)
	assert.doesNotThrow(assertOrdinaryDelivery)
})

it("uses the original group speaker and forum root for an addressed follow-up", async () => {
	const { p, sent } = setup(true)
	p.replyToId = 56
	assert.equal(
		await sendAutonomousMessage(p, async (b) => {
			assert.equal(b.transcriptRoute?.threadId, 25)
			assert.equal(b.transcriptRoute?.sessionKey, "agent:userbot:telegram-userbot:group:-10042")
			assert.equal(b.replyToId, "56")
			return send(b)
		}),
		"sent",
	)
	assert.equal(sent[0].peer, peer)
	assert.equal(sent[0].options.topMsgId, 25)
	assert.equal(sent[0].options.replyTo, 56)
})

it("refuses a missing, out-of-scope, forwarded or ambiguous anchor", async () => {
	const { p, sent } = setup(true)
	p.replyToId = 56
	for (const rows of [
		[],
		[parent(), parent()],
		[parent({ id: 55 })],
		[parent({ senderId: 8 })],
		[parent({ fwdFrom: {} })],
		[parent({ out: true })],
		[parent({ replyTo: { forumTopic: true, replyToMsgId: 99 } })],
		[parent({ peerId: new Api.PeerChat({ chatId: bigInt(42) }) })],
	]) {
		p.client.getMessages = async () => rows as never
		assert.equal(await sendAutonomousMessage(p, noBatch), "skipped")
	}
	assert.equal(sent.length, 0)
})

it("uses a reviewed joke drawing on the approved topic without consulting the installed packs", async () => {
	const { p, sent } = setup(true)
	p.content = { kind: "sticker", emoji: "😹" }
	const calls: string[] = []
	Object.assign(p.client, {
		invoke: async (req: unknown) => {
			assert.ok(
				req instanceof Api.messages.GetStickerSet &&
					req.stickerset instanceof Api.InputStickerSetShortName,
			)
			const pack = req.stickerset.shortName
			calls.push(pack)
			const rows = drawings.filter((d) => d.pack === pack)
			return {
				set: { id: bigInt(rows[0].setId), title: pack },
				documents: rows.map(
					(d) =>
						new Api.Document({
							id: bigInt(d.id),
							attributes: [new Api.DocumentAttributeSticker({ alt: "🌟" } as never)],
						} as never),
				),
			}
		},
	})
	assert.equal(await sendAutonomousMessage(p, send), "sent")
	assert.equal(sent.length, 1)
	const doc = sent[0].options.file
	assert.ok(doc instanceof Api.Document)
	assert.equal(sent[0].options.replyTo, 25)
	assert.equal(sent[0].options.topMsgId, 25)
	assert.equal(calls.length, 1)
	assert.ok(
		drawings.some((d) => d.id === String(doc.id) && d.mood === "laugh" && d.pack === calls[0]),
	)
})

it("sends a matching installed sticker through the same grant and never substitutes another one", async () => {
	const { p, sent } = setup(true)
	p.content = { kind: "sticker", emoji: "🤔" }
	assert.equal(await sendAutonomousMessage(p, noBatch), "skipped")
	p.content = { kind: "sticker", emoji: "😹" }
	assert.equal(await sendAutonomousMessage(p, send), "sent")
	assert.equal(sent.length, 1)
	assert.ok(sent[0].options.file instanceof Api.Document)
	assert.equal(sent[0].options.replyTo, 25)
	assert.equal(sent[0].options.topMsgId, 25)
	assert.equal(sent[0].options.message, undefined)
})

it("does not deliver through wildcard membership, disabled users, an unrelated session or an inaccessible group", async () => {
	const { p, sent } = setup()
	const route = p.resolveRoute
	p.resolveRoute = async (opts) =>
		({ ...(await route(opts)!), sessionKey: "agent:userbot:main" }) as never
	assert.equal(await sendAutonomousMessage(p, noBatch), "skipped")
	p.resolveRoute = route
	p.config.autonomy.disabledUsers.push("7")
	assert.equal(await sendAutonomousMessage(p, noBatch), "skipped")
	p.config.autonomy.disabledUsers = []
	p.config.allowFrom = ["*"]
	assert.equal(await sendAutonomousMessage(p, noBatch), "skipped")
	assert.equal(sent.length, 0)
	const g = setup(true)
	for (const flags of [{ left: true }, { broadcast: true }, { min: true }, { id: bigInt(88) }]) {
		Object.assign(g.p.client, { getEntity: async () => chat(flags) })
		assert.equal(await sendAutonomousMessage(g.p, noBatch), "skipped")
	}
	g.p.config.autonomy.enabled = false
	assert.equal(await sendAutonomousMessage(g.p, noBatch), "skipped")
	assert.equal(g.sent.length, 0)
})

it("blocks a changed target, missing nonce, changed text and last-moment revocation", async () => {
	const { p, sent } = setup()
	assert.equal(
		await sendAutonomousMessage(p, async (b) => {
			const ctx = payload(b)
			await assert.rejects(deliverAutonomousPayload({ ...ctx, to: "user:8" }))
			await assert.rejects(deliverAutonomousPayload({ ...ctx, text: "replacement" }))
			await assert.rejects(deliverAutonomousPayload({ ...ctx, payload: { text: ctx.text } }))
			await assert.rejects(
				deliverAutonomousPayload({
					...ctx,
					onPlatformSendDispatch: async () => {
						p.stillCurrent = () => false
					},
				}),
			)
			return { status: "failed", error: new Error("blocked") }
		}),
		"skipped",
	)
	assert.equal(sent.length, 0)
})

it("skips an unavailable destination but reports a failure in the durable queue", async () => {
	const missing = setup()
	Object.assign(missing.p.client, {
		getEntity: async () => {
			throw new Error("peer unavailable")
		},
	})
	assert.equal(await sendAutonomousMessage(missing.p, noBatch), "skipped")
	const other = setup()
	assert.equal(
		await sendAutonomousMessage(other.p, async () => ({
			status: "failed",
			stage: "queue",
			error: new Error("outbox unavailable"),
		})),
		"failed",
	)
	assert.equal(missing.sent.length + other.sent.length, 0)
})

it("aborts before I/O, and treats ambiguous platform results as consumed without a resend", async () => {
	const { p, sent, controller } = setup()
	const stopped = await sendAutonomousMessage(p, async (b) => {
		controller.abort()
		return send(b)
	})
	assert.equal(stopped, "skipped")
	assert.equal(sent.length, 0)
	const g = setup()
	let attempts = 0
	g.p.client.sendMessage = async () => {
		attempts++
		throw new Error("transport timeout")
	}
	assert.equal(await sendAutonomousMessage(g.p, send), "unknown")
	assert.equal(attempts, 1)
	const other = setup()
	assert.equal(
		await sendAutonomousMessage(other.p, async (b) => {
			await send(b)
			throw new Error("post-send failure")
		}),
		"unknown",
	)
	assert.equal(other.sent.length, 1)
})

it("recovers only a matching accessible group from the archive, with bounded folder scans", async () => {
	const { p, controller } = setup(true)
	const calls: number[] = []
	p.client.getDialogs = async (opts = {}) => {
		assert.equal(opts.limit, 300)
		calls.push(opts.folder!)
		return (
			opts.folder === 0
				? [
						{ entity: new Api.User({ id: bigInt(42) }) },
						{ entity: chat({ left: true }) },
						{ entity: chat({ broadcast: true }) },
					]
				: [{ entity: chat() }]
		) as never
	}
	assert.equal(await warmExactGroupPeer(p.client, p.accountId, group, p.signal), true)
	assert.deepEqual(calls, [0, 1])
	assert.ok(peerCache.get(accountId, group) instanceof Api.InputPeerChannel)
	assert.equal(peerCache.get(accountId, "42"), undefined)
	controller.abort()
	assert.equal(await warmExactGroupPeer(p.client, p.accountId, group, p.signal), false)
	assert.deepEqual(calls, [0, 1])
	peerCache.clear(accountId)
})
