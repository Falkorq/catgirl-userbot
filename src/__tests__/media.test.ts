import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { finalizeInboundContext } from "openclaw/plugin-sdk/reply-runtime"
import { Api } from "telegram"

import { buildInboundMediaFacts, extractInboundMedia, mediaFactInput } from "../media.js"

describe("inbound media extraction", () => {
	it("maps photos to image facts with a real content type and extension", () => {
		const photo = new Api.Photo({
			id: 1,
			accessHash: 0,
			fileReference: Buffer.alloc(0),
			date: 0,
			sizes: [new Api.PhotoSize({ type: "x", w: 100, h: 80, size: 1234 })],
			dcId: 2,
		})
		const message = {
			id: 5,
			media: new Api.MessageMediaPhoto({ photo }),
		} as unknown as Api.Message

		const attachment = extractInboundMedia(message)
		assert.ok(attachment)
		assert.equal(attachment.kind, "image")
		assert.equal(attachment.type, "photo")
		assert.equal(attachment.contentType, "image/jpeg")
		assert.equal(attachment.fileName, "photo-5.jpg")
		assert.equal(attachment.fileSize, 1234)
		assert.equal(attachment.width, 100)
		assert.equal(attachment.height, 80)
	})

	it("maps voice notes to audio facts with duration", () => {
		const document = new Api.Document({
			id: 2,
			accessHash: 0,
			fileReference: Buffer.alloc(0),
			date: 0,
			mimeType: "audio/ogg",
			size: 999,
			dcId: 2,
			attributes: [new Api.DocumentAttributeAudio({ voice: true, duration: 8 })],
		})
		const message = {
			id: 6,
			media: new Api.MessageMediaDocument({ document }),
		} as unknown as Api.Message

		const attachment = extractInboundMedia(message)
		assert.ok(attachment)
		assert.equal(attachment.kind, "audio")
		assert.equal(attachment.type, "voice")
		assert.equal(attachment.contentType, "audio/ogg")
		assert.equal(attachment.duration, 8)
		assert.equal(attachment.durationMs, 8000)
	})

	it("maps static stickers to sticker facts", () => {
		const document = new Api.Document({
			id: 3,
			accessHash: 0,
			fileReference: Buffer.alloc(0),
			date: 0,
			mimeType: "image/webp",
			size: 500,
			dcId: 2,
			attributes: [
				new Api.DocumentAttributeSticker({ alt: "", stickerset: new Api.InputStickerSetEmpty() }),
			],
		})
		const message = {
			id: 7,
			media: new Api.MessageMediaDocument({ document }),
		} as unknown as Api.Message

		const attachment = extractInboundMedia(message)
		assert.ok(attachment)
		assert.equal(attachment.kind, "sticker")
		assert.equal(attachment.type, "sticker")
		assert.equal(attachment.contentType, "image/webp")
	})
})

describe("inbound media facts", () => {
	it("normalizes saved files into ordered media facts", async () => {
		const attachment = {
			type: "voice" as const,
			kind: "audio" as const,
			fileId: "10",
			contentType: "audio/ogg",
			fileName: "voice-10.ogg",
			duration: 8,
			durationMs: 8000,
		}
		const input = mediaFactInput(attachment, {
			path: "C:\\Users\\test\\.openclaw\\media\\telegram-userbot\\voice-10.ogg",
			messageId: "10",
		})
		const facts = await buildInboundMediaFacts([input])

		assert.equal(facts.length, 1)
		assert.equal(facts[0].kind, "audio")
		assert.equal(facts[0].contentType, "audio/ogg")
		assert.equal(facts[0].fileName, "voice-10.ogg")
		assert.equal(facts[0].durationMs, 8000)
		assert.equal(facts[0].messageId, "10")
		assert.ok(facts[0].path?.endsWith("voice-10.ogg"))
	})

	it("keeps a type-only fact when a download is unavailable", async () => {
		const attachment = {
			type: "photo" as const,
			kind: "image" as const,
			fileId: "11",
			contentType: "image/jpeg",
			fileName: "photo-11.jpg",
		}
		const facts = await buildInboundMediaFacts([mediaFactInput(attachment, { messageId: "11" })])
		assert.equal(facts.length, 1)
		assert.equal(facts[0].kind, "image")
		assert.equal(facts[0].path, undefined)
	})

	it("keeps non-empty media after finalizeInboundContext", async () => {
		const attachment = {
			type: "photo" as const,
			kind: "image" as const,
			fileId: "12",
			contentType: "image/jpeg",
			fileName: "photo-12.jpg",
		}
		const facts = await buildInboundMediaFacts([
			mediaFactInput(attachment, {
				path: "C:\\Users\\test\\.openclaw\\media\\telegram-userbot\\photo-12.jpg",
				messageId: "12",
			}),
		])
		const context = finalizeInboundContext({ Body: "caption", media: facts }) as {
			media?: Array<{ kind?: string; contentType?: string }>
			MediaType?: string
		}
		assert.equal(context.media?.length, 1)
		assert.equal(context.media?.[0]?.kind, "image")
		assert.equal(context.media?.[0]?.contentType, "image/jpeg")
		assert.notEqual(context.MediaType, "photo")
	})
})
