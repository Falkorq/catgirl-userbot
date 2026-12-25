import assert from "node:assert/strict"
import { it } from "node:test"
import type { TelegramClient } from "telegram"
import { resolveConfig } from "../config.js"
import { sendMediaParts } from "../index.js"
import { splitCaption } from "../media.js"

const config = resolveConfig({ replyDelaySec: 0 })
const media = { buffer: Buffer.from([1, 2, 3]), fileName: "post.jpg" }
const base = {
	chatId: "-1001",
	peer: "-1001",
	media,
	silent: true,
	applyDelay: false,
} as const

it("reports the sent media and overflow text parts before a later caption part fails", async () => {
	const overflow = "а".repeat(4100)
	const captionPlan = splitCaption(overflow)
	assert.equal(captionPlan.caption, undefined)
	assert.ok(captionPlan.overflow)
	const sent: string[] = []
	let textCalls = 0
	const client = {
		sendFile: async () => {
			sent.push("media")
			return { id: 100 }
		},
		sendMessage: async () => {
			textCalls++
			if (textCalls === 2) throw Error("FLOOD_WAIT_5")
			sent.push("text-1")
			return { id: 200 }
		},
	} as unknown as TelegramClient
	const parts: Array<{ kind: string; messageId: string; text: string }> = []
	await assert.rejects(
		sendMediaParts(client, config, {
			...base,
			captionPlan,
			onPart: (part) => {
				parts.push({ kind: part.kind, messageId: part.result.messageId, text: part.text })
				sent.push(`reported-${part.kind}`)
			},
		}),
		/FLOOD_WAIT|Telegram|send/i,
	)
	assert.deepEqual(
		parts.map((part) => [part.kind, part.messageId]),
		[
			["media", "100"],
			["text", "200"],
		],
	)
	assert.equal(parts[0]!.text, "")
	assert.ok(parts[1]!.text.length > 0 && parts[1]!.text.length < overflow.length)
	assert.equal(textCalls, 2)
	assert.deepEqual(sent.slice(0, 4), ["media", "reported-media", "text-1", "reported-text"])
})

it("reports every overflow chunk and the media receipt on complete delivery", async () => {
	const overflow = "б".repeat(4100)
	const captionPlan = splitCaption(overflow)
	let nextId = 200
	const client = {
		sendFile: async () => ({ id: 100 }),
		sendMessage: async () => ({ id: nextId++ }),
	} as unknown as TelegramClient
	const parts: Array<{ kind: string; messageId: string; text: string }> = []
	const result = await sendMediaParts(client, config, {
		...base,
		captionPlan,
		onPart: (part) => {
			parts.push({ kind: part.kind, messageId: part.result.messageId, text: part.text })
		},
	})
	assert.equal(result.messageId, "100")
	assert.equal(parts[0]?.kind, "media")
	const chunks = parts.slice(1)
	assert.ok(chunks.length >= 2)
	assert.ok(chunks.every((part) => part.kind === "text"))
	assert.equal(chunks.map((part) => part.text).join(""), overflow)
	assert.deepEqual(
		parts.map((part) => part.messageId),
		["100", ...chunks.map((_, index) => String(200 + index))],
	)
})

it("formats a fitting caption and does not report a part when the media send fails", async () => {
	const formatted: Record<string, unknown>[] = []
	const client = {
		sendFile: async (_peer: unknown, options: Record<string, unknown>) => {
			formatted.push(options)
			return { id: 100 }
		},
	} as unknown as TelegramClient
	const parts: string[] = []
	const captionPlan = splitCaption("**привет**")
	const result = await sendMediaParts(client, config, {
		...base,
		captionPlan,
		onPart: (part) => parts.push(`${part.kind}:${part.result.messageId}`),
	})
	assert.equal(result.messageId, "100")
	assert.equal(formatted[0]?.caption, "привет")
	assert.equal(formatted[0]?.parseMode, false)
	assert.deepEqual(
		((formatted[0]?.formattingEntities ?? []) as Array<{ className: string }>).map(
			(e) => e.className,
		),
		["MessageEntityBold"],
	)
	assert.deepEqual(parts, ["media:100"])

	let reported = false
	const failing = {
		sendFile: async () => {
			throw Error("CHAT_WRITE_FORBIDDEN")
		},
	} as unknown as TelegramClient
	await assert.rejects(
		sendMediaParts(failing, config, {
			...base,
			captionPlan: splitCaption("коротко"),
			onPart: () => {
				reported = true
			},
		}),
	)
	assert.equal(reported, false)
})
