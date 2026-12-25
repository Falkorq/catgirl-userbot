import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { finalizeInboundContext } from "openclaw/plugin-sdk/reply-runtime"
import { Api } from "telegram"

import {
	buildInboundMediaFacts,
	extractInboundMedia,
	mediaFactInput,
	splitFormattedTextForTelegram,
	splitTextForTelegram,
} from "../media.js"
import { formatTelegramText } from "../telegram-format.js"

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

describe("splitTextForTelegram", () => {
	const fenceCount = (chunk: string): number =>
		chunk.split("\n").filter((line) => line.trim().startsWith("```")).length

	it("leaves short text, short code blocks and CRLF normalization unchanged", () => {
		assert.deepEqual(splitTextForTelegram("привет"), ["привет"])
		assert.deepEqual(splitTextForTelegram("```js\nconst a = 1\n```"), ["```js\nconst a = 1\n```"])
		assert.deepEqual(splitTextForTelegram("a\r\nb"), ["a\nb"])
		assert.deepEqual(splitTextForTelegram(""), [])
	})

	it("prefers line and space boundaries outside fences", () => {
		const text = `${"a".repeat(60)} ${"b".repeat(60)}`
		assert.deepEqual(splitTextForTelegram(text, 80), ["a".repeat(60), "b".repeat(60)])
	})

	it("closes and reopens a language-tagged fence across chunks", () => {
		const lines = Array.from({ length: 40 }, (_, index) => `const value${index} = ${index}`)
		const text = `\`\`\`ts\n${lines.join("\n")}\n\`\`\``
		const limit = 120
		const chunks = splitTextForTelegram(text, limit)
		assert.ok(chunks.length > 2)
		for (const chunk of chunks) {
			assert.ok(chunk.length <= limit, `chunk exceeds limit: ${chunk.length}`)
			assert.equal(fenceCount(chunk) % 2, 0, chunk)
		}
		for (const chunk of chunks.slice(1)) assert.ok(chunk.startsWith("```ts\n"), chunk)
		for (const chunk of chunks.slice(0, -1)) assert.ok(chunk.endsWith("\n```"), chunk)
		const bodies = chunks.map((chunk) => {
			const withoutOpen = chunk.startsWith("```ts\n") ? chunk.slice("```ts\n".length) : chunk
			const close = withoutOpen.lastIndexOf("\n```")
			assert.ok(close >= 0, chunk)
			return withoutOpen.slice(0, close)
		})
		assert.deepEqual(bodies.join("\n").split("\n"), lines)
	})

	it("keeps fences balanced when a fenced block starts mid-message", () => {
		const intro = "Вот пример кода, который не помещается в одно сообщение:"
		const outro = "Готово."
		const lines = Array.from({ length: 25 }, (_, index) => `print("строка ${index}")`)
		const text = `${intro}\n\n\`\`\`python\n${lines.join("\n")}\n\`\`\`\n${outro}`
		const limit = 160
		const chunks = splitTextForTelegram(text, limit)
		assert.ok(chunks.length >= 2)
		for (const chunk of chunks) {
			assert.ok(chunk.length <= limit, `chunk exceeds limit: ${chunk.length}`)
			assert.equal(fenceCount(chunk) % 2, 0, chunk)
		}
		assert.ok(chunks[0]?.startsWith(intro))
		assert.ok(chunks.slice(1).some((chunk) => chunk.startsWith("```python\n")))
		assert.ok(chunks.at(-1)?.includes(outro))
		const combined = chunks.join("\n")
		let cursor = -1
		for (const line of lines) {
			const at = combined.indexOf(line, cursor + 1)
			assert.ok(at > cursor, line)
			cursor = at
		}
	})

	it("never reopens an empty code block at a chunk boundary", () => {
		const checkChunks = (text: string, limit: number): void => {
			const chunks = splitTextForTelegram(text, limit)
			assert.ok(chunks.length >= 2)
			for (const chunk of chunks) {
				assert.ok(chunk.length <= limit, `chunk exceeds limit: ${chunk.length}\n${chunk}`)
				assert.equal(fenceCount(chunk) % 2, 0, chunk)
				assert.ok(!formatTelegramText(chunk).text.includes("```"), chunk)
			}
		}
		const lines = Array.from({ length: 30 }, (_, index) => `const value${index} = ${index + 100}`)
		for (const limit of [120, 4096]) {
			for (let pad = limit - 55; pad <= limit - 12; pad++) {
				for (const lang of ["", "ts", "python"]) {
					const text = `${"а".repeat(pad)}\n\n\`\`\`${lang}\n${lines.join("\n")}\n\`\`\`\nГотово.`
					checkChunks(text, limit)
				}
			}
		}
		// Default-limit production reproduction: the fence opens right before the reserved boundary.
		const defaultText = `${"а".repeat(4070)}\n\n\`\`\`ts\n${lines.join("\n")}\n\`\`\`\nГотово.`
		checkChunks(defaultText, 4096)
	})

	it("hard-splits a single long code line without losing characters", () => {
		const line = "x".repeat(300)
		const text = `\`\`\`js\n${line}\n\`\`\``
		const limit = 100
		const chunks = splitTextForTelegram(text, limit)
		assert.ok(chunks.length >= 3)
		const parts: string[] = []
		for (const [index, chunk] of chunks.entries()) {
			assert.ok(chunk.length <= limit, `chunk exceeds limit: ${chunk.length}`)
			assert.equal(fenceCount(chunk), 2, chunk)
			if (index > 0) assert.ok(chunk.startsWith("```js\n"), chunk)
			assert.ok(chunk.endsWith("\n```"), chunk)
			const withoutOpen = chunk.startsWith("```js\n") ? chunk.slice("```js\n".length) : chunk
			const close = withoutOpen.lastIndexOf("\n```")
			assert.ok(close >= 0, chunk)
			parts.push(withoutOpen.slice(0, close))
		}
		assert.equal(parts.join(""), line)
	})

	it("keeps blockquote-prefixed fences closed, reopened and inside the quote", () => {
		const lines = Array.from({ length: 24 }, (_, index) => `> const value${index} = ${index}`)
		const text = `> \`\`\`js\n${lines.join("\n")}\n> \`\`\``
		const limit = 110
		const chunks = splitTextForTelegram(text, limit)
		assert.ok(chunks.length >= 2)
		for (const chunk of chunks) {
			assert.ok(chunk.length <= limit, `chunk exceeds limit: ${chunk.length}`)
			for (const line of chunk.split("\n")) assert.ok(line.startsWith("> "), chunk)
			const formatted = formatTelegramText(chunk)
			assert.equal(formatted.text.includes("```"), false, chunk)
			assert.ok(
				formatted.entities.some((entity) => entity instanceof Api.MessageEntityPre),
				chunk,
			)
		}
		const combined = chunks.join("\n")
		for (const line of lines) assert.ok(combined.includes(line), line)
	})

	it("guards overlong opening fence lines without exceeding the limit", () => {
		const text = `\`\`\`${"lang".repeat(40)}\nconst a = 1\nconst b = 2\n\`\`\``
		for (const limit of [60, 120]) {
			const chunks = splitTextForTelegram(text, limit)
			assert.ok(chunks.length >= 2)
			for (const chunk of chunks)
				assert.ok(chunk.length <= limit, `chunk exceeds limit: ${chunk.length}`)
			const joined = chunks.join("\n")
			assert.ok(joined.includes("const a = 1"))
			assert.ok(joined.includes("const b = 2"))
		}
	})

	it("never exceeds the limit at the quoted or unquoted opening-fence guard boundary", () => {
		const body = "const a = 1\nconst b = 2\nconst c = 3"
		const quotedBody = body
			.split("\n")
			.map((line) => `> ${line}`)
			.join("\n")
		for (const langLength of [49, 50, 51, 52, 53]) {
			const text = `\`\`\`${"a".repeat(langLength)}\n${body}\n\`\`\``
			const chunks = splitTextForTelegram(text, 60)
			assert.ok(chunks.length >= 1)
			for (const chunk of chunks)
				assert.ok(chunk.length <= 60, `chunk exceeds limit: ${chunk.length}\n${chunk}`)
		}
		for (const langLength of [43, 44, 45, 46, 47]) {
			const text = `> \`\`\`${"a".repeat(langLength)}\n${quotedBody}\n> \`\`\``
			const chunks = splitTextForTelegram(text, 60)
			assert.ok(chunks.length >= 1)
			for (const chunk of chunks)
				assert.ok(chunk.length <= 60, `chunk exceeds limit: ${chunk.length}\n${chunk}`)
		}
	})

	it("slices formatted entities at formatted chunk boundaries", () => {
		const text = `${"a".repeat(20)}bcd`
		const chunks = splitFormattedTextForTelegram(
			text,
			[new Api.MessageEntityBold({ offset: 18, length: 5 })],
			20,
		)
		assert.deepEqual(
			chunks.map((chunk) => chunk.text),
			["a".repeat(20), "bcd"],
		)
		assert.deepEqual(
			chunks.map((chunk) =>
				chunk.entities.map((entity) =>
					chunk.text.slice(entity.offset, entity.offset + entity.length),
				),
			),
			[["aa"], ["bcd"]],
		)
	})
})
