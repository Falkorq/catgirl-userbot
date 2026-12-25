import assert from "node:assert/strict"
import { describe, it } from "node:test"
import bigInt from "big-integer"
import { Api } from "telegram"

import {
	assertReactionEmojisAllowed,
	buildReactionAttempts,
	formatStickerEmojiHint,
	type InstalledSticker,
	isFileReferenceExpiredError,
	isReactionInvalidError,
	matchingReactionFallbacks,
	normalizeReactionEmoji,
	REACTION_FALLBACK_EMOJIS,
	selectInstalledSticker,
	sendReaction,
	sendReactionWithFallback,
	unsuitable,
} from "../actions.js"
import {
	isFullAccessToolContext,
	mapReactionError,
	messageActions,
	resolveOutboundReplyToId,
	TELEGRAM_USERBOT_TOOL_PROMPT_GUIDANCE,
} from "../index.js"

function stickerFixture(id: number, emoji: string): InstalledSticker {
	return {
		document: new Api.Document({
			id: bigInt(id),
			accessHash: bigInt.zero,
			fileReference: Buffer.alloc(0),
			date: 0,
			mimeType: "image/webp",
			size: bigInt.one,
			dcId: 1,
			attributes: [],
		}),
		emoji,
		setId: "set-1",
		setName: "Test Pack",
	}
}

describe("telegram-userbot message actions", () => {
	it("ignores a secondary tag when the main expression or metadata contradicts it", () => {
		const alias = (id: number, emoji: string, keywords: string[] = []) => ({
			...stickerFixture(id, emoji),
			aliases: ["🤭"],
			keywords,
		})
		const wrong = [alias(1, "😘"), alias(2, "😴"), alias(3, "😐", ["поцелуй"])]
		assert.equal(selectInstalledSticker(wrong, { emoji: "🤭" }), undefined)
		const good = alias(4, "😼")
		assert.equal(selectInstalledSticker([...wrong, good], { emoji: "🤭" })?.sticker, good)
	})
	it("advertises the rich action surface", () => {
		const discovery = messageActions.describeMessageTool({
			cfg: {},
			accountId: "default",
			currentChannelId: "user:1",
			currentChannelProvider: "telegram-userbot",
		})
		assert.ok(discovery)
		for (const action of [
			"send",
			"react",
			"reactions",
			"emoji-list",
			"sticker",
			"sticker-search",
			"read",
			"search",
			"channel-list",
			"channel-info",
			"set-presence",
			"edit",
			"delete",
			"download-file",
		]) {
			assert.ok(discovery.actions?.includes(action as never), action)
		}
		const schema = Array.isArray(discovery.schema) ? discovery.schema : [discovery.schema]
		const properties = Object.assign({}, ...schema.map((part) => part?.properties ?? {}))
		for (const property of [
			"chat",
			"emoji",
			"messageId",
			"remove",
			"addToExisting",
			"stickerSet",
			"index",
			"recent",
			"limit",
			"before",
			"query",
			"minDate",
			"maxDate",
			"installed",
			"state",
		]) {
			assert.ok(property in properties, property)
		}
	})

	it("leaves generic send to the core outbound path", () => {
		assert.equal(messageActions.supportsAction?.({ action: "send" }), false)
		for (const action of [
			"react",
			"reactions",
			"emoji-list",
			"sticker",
			"sticker-search",
			"read",
			"search",
			"channel-list",
			"channel-info",
			"set-presence",
			"edit",
			"delete",
			"download-file",
		]) {
			assert.equal(messageActions.supportsAction?.({ action: action as never }), true, action)
		}
	})

	it("detects expired sticker file references", () => {
		assert.equal(isFileReferenceExpiredError(new Error("FILE_REFERENCE_EXPIRED")), true)
		assert.equal(isFileReferenceExpiredError(new Error("FILE_REFERENCE_INVALID")), true)
		assert.equal(isFileReferenceExpiredError(new Error("FLOOD_WAIT_5")), false)
	})

	it("gives full-tool access to direct owner, priority staff and explicit allowlist only", () => {
		const channel = "telegram-userbot"
		const cfg = {
			commands: {
				allowFrom: {
					[channel]: [
						"6851862358",
						"857932412",
						"803489862",
						"6640457762",
						"989655080",
						"8551147932",
					],
				},
			},
			channels: {
				[channel]: {
					prioritySenders: {
						owner: "6851862358",
						reviewer: "857932412",
						moderator: "803489862",
					},
					fullAccessFrom: ["989655080"],
					allowFrom: ["*"],
				},
			},
		} as Parameters<typeof isFullAccessToolContext>[1]
		const direct = (sender: string) => ({
			agentId: "userbot",
			requesterSenderId: sender,
			sessionKey: `agent:userbot:telegram-userbot:direct:${sender}`,
		})
		for (const staff of ["6851862358", "857932412", "803489862", "989655080"]) {
			assert.equal(isFullAccessToolContext(direct(staff), cfg), true, staff)
		}
		for (const extra of ["6640457762", "8551147932", "555"]) {
			assert.equal(isFullAccessToolContext(direct(extra), cfg), false, extra)
			assert.equal(
				isFullAccessToolContext({ ...direct(extra), senderIsOwner: true }, cfg),
				false,
				extra,
			)
		}
		assert.equal(
			isFullAccessToolContext(
				{ agentId: "userbot", requesterSenderId: "6851862358", sessionKey: "group:-1" },
				cfg,
			),
			false,
		)
		assert.equal(
			isFullAccessToolContext(
				{ agentId: "userbot", sessionKey: "agent:userbot:telegram-userbot:group:-1" },
				cfg,
			),
			false,
		)
		assert.equal(
			isFullAccessToolContext({ agentId: "userbot", sessionKey: "agent:userbot:main" }, cfg),
			true,
		)
		assert.equal(
			isFullAccessToolContext(
				{ agentId: "userbot", senderIsOwner: true, sessionKey: "group:-1" },
				cfg,
			),
			false,
		)
		assert.equal(isFullAccessToolContext({ agentId: "main", senderIsOwner: true }, cfg), false)
	})

	it("does not treat a wildcard fullAccessFrom entry as full account access", () => {
		const cfg = {
			commands: { allowFrom: { "telegram-userbot": ["555"] } },
			channels: {
				"telegram-userbot": {
					allowFrom: ["*"],
					fullAccessFrom: ["*"],
				},
			},
		} as Parameters<typeof isFullAccessToolContext>[1]
		assert.equal(
			isFullAccessToolContext(
				{
					agentId: "userbot",
					requesterSenderId: "555",
					sessionKey: "agent:userbot:telegram-userbot:direct:555",
				},
				cfg,
			),
			false,
		)
	})

	it("keeps a chat-only DM out of account tools even with inherited owner metadata", () => {
		const cfg = {
			commands: { allowFrom: { "telegram-userbot": ["111"] } },
			channels: {
				"telegram-userbot": {
					allowFrom: ["111", "1112"],
					prioritySenders: { owner: "111" },
				},
			},
		} as Parameters<typeof isFullAccessToolContext>[1]
		const guest = { agentId: "userbot", sessionKey: "agent:userbot:telegram-userbot:direct:1112" }
		for (const requesterSenderId of ["1112", "111", undefined]) {
			assert.equal(
				isFullAccessToolContext({ ...guest, requesterSenderId, senderIsOwner: true }, cfg),
				false,
			)
		}
		assert.equal(
			isFullAccessToolContext(
				{ ...guest, sessionKey: "agent:userbot:telegram-userbot:user:1112" },
				cfg,
			),
			false,
		)
		assert.equal(
			isFullAccessToolContext(
				{ ...guest, sessionKey: "agent:userbot:telegram-userbot:direct:111" },
				cfg,
			),
			true,
		)
	})

	it("guides full vs moderation tool surfaces and protected users in prompt guidance", () => {
		assert.match(TELEGRAM_USERBOT_TOOL_PROMPT_GUIDANCE, /restricted to moderation/)
		assert.match(TELEGRAM_USERBOT_TOOL_PROMPT_GUIDANCE, /confirm=true/)
		assert.match(TELEGRAM_USERBOT_TOOL_PROMPT_GUIDANCE, /all trusted IDs/)
		assert.match(
			TELEGRAM_USERBOT_TOOL_PROMPT_GUIDANCE,
			/Never replace a reaction with a random sticker/,
		)
		assert.match(TELEGRAM_USERBOT_TOOL_PROMPT_GUIDANCE, /Never claim a user was warned/)
		assert.match(
			TELEGRAM_USERBOT_TOOL_PROMPT_GUIDANCE,
			/Jokes and playful banter .* are not violations/,
		)
		assert.match(TELEGRAM_USERBOT_TOOL_PROMPT_GUIDANCE, /manual review/)
		assert.match(TELEGRAM_USERBOT_TOOL_PROMPT_GUIDANCE, /omit chatId\/userId/)
	})

	it("falls back to the trigger message id, not the quoted parent, for replies", () => {
		assert.equal(
			resolveOutboundReplyToId({ replyToId: "77" }, { MessageSid: "100", MessageSidFull: "101" }),
			"77",
		)
		assert.equal(resolveOutboundReplyToId({}, { MessageSid: "100", MessageSidFull: "101" }), "101")
		assert.equal(resolveOutboundReplyToId({}, { MessageSid: "100" }), "100")
		const ctxWithQuote = {
			MessageSid: "100",
			MessageSidFull: "101",
			ReplyToId: "55",
		}
		assert.equal(resolveOutboundReplyToId({}, ctxWithQuote), "101")
	})
})

describe("reaction fallback", () => {
	it("does not turn grief or disapproval into a positive reaction", () => {
		for (const emoji of ["😭", "💔", "😡", "👎", "🕊️", "🤔"])
			assert.deepEqual(matchingReactionFallbacks([emoji]), [])
		for (const emoji of ["❤", "💜", "💛", "💚", "💙", "🧡", "🩷", "🩵"])
			assert.deepEqual(matchingReactionFallbacks([emoji]), [], emoji)
		assert.deepEqual(matchingReactionFallbacks(["😹"]), ["😂"])
		assert.deepEqual(matchingReactionFallbacks(["😹", "😭"]), [])
	})
	it("enforces persona boundaries on explicit reactions and fallbacks", async () => {
		for (const emoji of [
			"❤",
			"❤️",
			"💋",
			"😘",
			"🥰",
			"😻",
			"💕",
			"💜",
			"💛",
			"💚",
			"💙",
			"🧡",
			"🩷",
			"🩵",
		])
			assert.throws(() => assertReactionEmojisAllowed([emoji]), /not allowed/u, emoji)
		for (const emoji of ["🔥", "👍", "😂", "😹", "😼"])
			assert.doesNotThrow(() => assertReactionEmojisAllowed([emoji]), emoji)
		assert.equal(unsuitable.test("❤"), true)
		let calls = 0
		const client = {
			invoke: async () => {
				calls += 1
			},
		}
		await assert.rejects(sendReaction(client as never, {} as never, 1, "❤"), /not allowed/u)
		assert.equal(calls, 0)
		await sendReaction(client as never, {} as never, 1, "🔥")
		assert.equal(calls, 1)
		const sent: string[][] = []
		const result = await sendReactionWithFallback({
			emojis: ["🔥"],
			fallbacks: ["❤", "👍"],
			send: async (emojis) => {
				sent.push(emojis)
				if (emojis[0] !== "👍") throw new Error("REACTION_INVALID")
			},
		})
		assert.equal(result.ok, true)
		assert.deepEqual(sent, [["🔥"], ["👍"]])
	})
	it("normalizes variation selectors and builds requested + fallback attempts", () => {
		assert.equal(normalizeReactionEmoji("❤️"), "❤")
		assert.equal(normalizeReactionEmoji(" 🔥 "), "🔥")
		const attempts = buildReactionAttempts(["❤️"], ["👍", "❤", "🔥"])
		assert.deepEqual(attempts, [
			{ emojis: ["❤"], fallback: false },
			{ emojis: ["👍"], fallback: true },
			{ emojis: ["🔥"], fallback: true },
		])
	})

	it("retries a fallback emoji after REACTION_INVALID and reports the substitute", async () => {
		const sent: string[][] = []
		const result = await sendReactionWithFallback({
			emojis: ["💜"],
			addToExisting: true,
			fallbacks: ["👍", "🔥"],
			send: async (emojis) => {
				sent.push(emojis)
				if (emojis[0] !== "🔥") throw new Error("REACTION_INVALID")
			},
		})
		assert.equal(result.ok, true)
		if (result.ok) {
			assert.deepEqual(result.emojis, ["🔥"])
			assert.equal(result.usedFallback, true)
			assert.deepEqual(result.requestedEmojis, ["💜"])
			assert.deepEqual(result.tried, ["💜", "👍", "🔥"])
		}
		assert.deepEqual(sent, [["💜"], ["👍"], ["🔥"]])
	})

	it("reports exhaustion when every fallback is rejected", async () => {
		const result = await sendReactionWithFallback({
			emojis: ["💜"],
			send: async () => {
				throw new Error("REACTION_INVALID")
			},
		})
		assert.equal(result.ok, false)
		if (!result.ok) {
			assert.equal(result.tried.length, 1 + REACTION_FALLBACK_EMOJIS.length)
			assert.equal(isReactionInvalidError(result.error), true)
		}
	})

	it("stops immediately on non-REACTION_INVALID errors", async () => {
		let calls = 0
		const result = await sendReactionWithFallback({
			emojis: ["❤"],
			send: async () => {
				calls += 1
				throw new Error("CHAT_WRITE_FORBIDDEN")
			},
		})
		assert.equal(calls, 1)
		assert.equal(result.ok, false)
		if (!result.ok) {
			assert.equal(result.tried.length, 1)
		}
	})

	it("maps reaction errors with a sticker fallback hint", () => {
		const invalid = mapReactionError(new Error("REACTION_INVALID"), { suggestSticker: true })
		assert.match(invalid.message, /action=sticker emoji=/)
		assert.doesNotMatch(invalid.message, /recent=true/)
		assert.match(invalid.message, /does not allow this reaction/)
		const missing = mapReactionError(new Error("MESSAGE_ID_INVALID"))
		assert.match(missing.message, /does not exist/)
	})
})

describe("sticker selection and hints", () => {
	const stickers = [stickerFixture(1, "😂"), stickerFixture(2, "❤"), stickerFixture(3, "😭")]

	it("matches requested emoji (ignoring variation selectors) without fallback", () => {
		const selected = selectInstalledSticker(stickers, {
			emoji: "❤️",
			pickIndex: () => 0,
		})
		assert.equal(selected?.sticker.document.id.toString(), "2")
		assert.equal(selected?.matchedEmoji, true)
		assert.equal(selected?.usedFallback, false)
	})

	it("falls back to any installed sticker only when requested emoji has no match", () => {
		const fallback = selectInstalledSticker(stickers, {
			emoji: "🔥",
			pickIndex: () => 0,
			fallbackToAny: true,
		})
		assert.equal(fallback?.sticker.document.id.toString(), "1")
		assert.equal(fallback?.matchedEmoji, false)
		assert.equal(fallback?.usedFallback, true)

		const noFallback = selectInstalledSticker(stickers, {
			emoji: "🔥",
			pickIndex: () => 0,
			fallbackToAny: false,
		})
		assert.equal(noFallback, undefined)
	})

	it("prefers stickers that were not used recently", () => {
		const selected = selectInstalledSticker(stickers, {
			emoji: "😂",
			recentIds: new Set(["1"]),
			pickIndex: () => 0,
			fallbackToAny: true,
		})
		assert.equal(selected?.sticker.document.id.toString(), "1")
		const poolWithTwo = [...stickers, stickerFixture(4, "😂")]
		const fresh = selectInstalledSticker(poolWithTwo, {
			emoji: "😂",
			recentIds: new Set(["1"]),
			pickIndex: () => 0,
		})
		assert.equal(fresh?.sticker.document.id.toString(), "4")
		assert.equal(selectInstalledSticker([], { emoji: "❤" }), undefined)
	})

	it("formats short sticker hints instead of a long emoji dump", () => {
		const emojis = ["😂", "😂", "❤", "😭", "🔥", "👍", "🥰", "🎉", "💩"]
		const hint = formatStickerEmojiHint(emojis, 6)
		assert.match(hint, /send nothing/)
		assert.doesNotMatch(hint, /recent=true|without emoji/)
		assert.match(hint, /😂 ❤ 😭 🔥 👍 🥰/)
		assert.doesNotMatch(hint, /🎉|💩/)
		const empty = formatStickerEmojiHint([])
		assert.match(empty, /No sticker packs are installed/)
	})
})
