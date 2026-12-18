import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { TelegramClient } from "telegram"

import { resolveConfig } from "../config.js"
import { detectMarkdown, normalizeChatText, sendTextReply, splitChatTextParts } from "../handler.js"
import {
	buildInboundBody,
	buildMediaDescription,
	ensureFileExtension,
	resolveFileNameFromUrl,
	splitCaption,
	splitTextForTelegram,
} from "../media.js"

it("sends ordinary messages without a quote and preserves forum roots and explicit replies", async () => {
	const calls: unknown[] = []
	const client = {
		sendMessage: async (_peer: string, options: { replyTo?: number; topMsgId?: number }) => {
			calls.push([options.replyTo, options.topMsgId])
			return { id: 100 }
		},
	} as unknown as TelegramClient
	const config = resolveConfig({})
	await sendTextReply(client, config, "7", "мя", { applyDelay: false })
	await sendTextReply(client, config, "-42", "мя", { applyDelay: false })
	await sendTextReply(client, config, "-42", "мя", { applyDelay: false, threadId: 12 })
	await sendTextReply(client, config, "-42", "мя", {
		applyDelay: false,
		threadId: 12,
		replyToMessageId: 91,
	})
	assert.deepEqual(calls, [
		[undefined, undefined],
		[undefined, undefined],
		[12, 12],
		[91, 12],
	])
})

describe("media description", () => {
	it("describes a photo", () => {
		assert.equal(
			buildMediaDescription({
				type: "photo",
				kind: "image",
				fileId: "1",
				contentType: "image/jpeg",
			}),
			"[photo]",
		)
	})

	it("describes a document with a filename", () => {
		assert.equal(
			buildMediaDescription({
				type: "document",
				kind: "document",
				fileId: "1",
				contentType: "application/pdf",
				fileName: "report.pdf",
			}),
			"[document: report.pdf]",
		)
	})

	it("describes a voice message with duration", () => {
		assert.equal(
			buildMediaDescription({
				type: "voice",
				kind: "audio",
				fileId: "1",
				contentType: "audio/ogg",
				duration: 15,
			}),
			"[voice, 15s]",
		)
	})
})

describe("inbound body", () => {
	it("keeps plain text", () => {
		assert.equal(buildInboundBody("hello", []), "hello")
	})

	it("prefixes media only messages", () => {
		assert.equal(
			buildInboundBody("", [
				{ type: "photo", kind: "image", fileId: "1", contentType: "image/jpeg" },
			]),
			"[photo]",
		)
	})

	it("combines album media and caption", () => {
		assert.equal(
			buildInboundBody("check this out", [
				{ type: "photo", kind: "image", fileId: "1", contentType: "image/jpeg" },
				{ type: "photo", kind: "image", fileId: "2", contentType: "image/jpeg" },
			]),
			"[photo] [photo] check this out",
		)
	})
})

describe("caption and text limits", () => {
	it("keeps a short caption", () => {
		assert.deepEqual(splitCaption("hello"), { caption: "hello" })
	})

	it("moves an oversized caption to a separate text message", () => {
		const text = "x".repeat(1025)
		assert.deepEqual(splitCaption(text), { overflow: text })
	})

	it("splits long text without exceeding the limit", () => {
		const text = `${"a".repeat(2500)}\n${"b".repeat(2500)}`
		const chunks = splitTextForTelegram(text)
		assert.ok(chunks.length >= 2)
		for (const chunk of chunks) assert.ok(chunk.length <= 4000)
		assert.equal(chunks.join("\n"), text)
	})

	it("does not split surrogate pairs", () => {
		const text = `${"a".repeat(3999)}😀`
		const chunks = splitTextForTelegram(text, 4000)
		assert.equal(chunks.at(-1)?.endsWith("😀"), true)
	})
})

describe("media file names", () => {
	it("uses the URL pathname instead of the query string", () => {
		assert.equal(
			resolveFileNameFromUrl("https://example.com/files/clip.mp4?token=secret&x=1"),
			"clip.mp4",
		)
	})

	it("adds an extension from the content type", () => {
		assert.equal(ensureFileExtension("voice", "audio/ogg"), "voice.ogg")
	})

	it("sanitizes path separators", () => {
		const safe = ensureFileExtension("../evil/file", "image/png")
		assert.equal(safe.includes("/"), false)
		assert.equal(safe.includes("\\"), false)
		assert.equal(safe.endsWith(".png"), true)
	})
})

describe("detectMarkdown", () => {
	it("ignores plain text and unpaired markers", () => {
		assert.equal(detectMarkdown("hello world"), undefined)
		assert.equal(detectMarkdown("price is $10 (20% off)"), undefined)
		assert.equal(detectMarkdown("5 * 3 = 15"), undefined)
	})

	it("detects paired formatting", () => {
		assert.equal(detectMarkdown("this is *bold*"), "md2")
		assert.equal(detectMarkdown("this is _italic_"), "md2")
		assert.equal(detectMarkdown("run `npm install`"), "md2")
		assert.equal(detectMarkdown("this is ~wrong~"), "md2")
		assert.equal(detectMarkdown("the answer is ||42||"), "md2")
	})
})

describe("chat text normalization", () => {
	it("collapses blank lines between chat paragraphs", () => {
		assert.equal(normalizeChatText("one\n\ntwo\n\n\nthree"), "one\ntwo\nthree")
	})

	it("keeps blank lines inside fenced code blocks", () => {
		const text = "before\n\n```js\nconst a = 1\n\nconst b = 2\n```\n\nafter"
		assert.equal(normalizeChatText(text), "before\n```js\nconst a = 1\n\nconst b = 2\n```\nafter")
	})

	it("trims trailing spaces and surrounding whitespace", () => {
		assert.equal(normalizeChatText("  one  \n two  \n\n"), "one\ntwo")
	})
})

describe("chat reply splitting", () => {
	it("sends each line as its own bubble", () => {
		assert.deepEqual(splitChatTextParts("one\ntwo\nthree"), ["one", "two", "three"])
	})

	it("keeps a numbered recommendation list with its introduction and closing line", () => {
		for (const suffix of [".", ")"]) {
			const items = Array.from({ length: 15 }, (_, i) => `${i + 1}${suffix} Аниме ${i + 1}`)
			const text = ["Вот моя подборка", ...items, "Начни с первого"].join("\n")
			assert.deepEqual(splitChatTextParts(text), [text])
		}
	})

	it("keeps bulleted lists in one bubble", () => {
		for (const marker of ["-", "•"]) {
			const text = `${marker} Первый\n${marker} Второй`
			assert.deepEqual(splitChatTextParts(text), [text])
		}
	})

	it("ignores an isolated marker, decimals and list-like lines inside code", () => {
		const code = "```yaml\n- first\n- second\n```"
		const parts = ["1.2 версия", "2.0 версия", "- да", code]
		assert.deepEqual(splitChatTextParts(parts.join("\n")), parts)
	})

	it("leaves oversized lists to Telegram's length splitter", () => {
		const text = `1. ${"а".repeat(2200)}\n2. ${"б".repeat(2200)}`
		const parts = splitChatTextParts(text)
		assert.deepEqual(parts, [text])
		const chunks = parts.flatMap((part) => splitTextForTelegram(part))
		assert.equal(chunks.length, 2)
		assert.equal(chunks.join("\n"), text)
	})

	it("keeps a fenced code block together", () => {
		const parts = splitChatTextParts("before\n```js\nconst a = 1\n\nconst b = 2\n```\nafter")
		assert.deepEqual(parts, ["before", "```js\nconst a = 1\n\nconst b = 2\n```", "after"])
	})

	it("merges the tail when there are too many parts", () => {
		assert.deepEqual(splitChatTextParts("1\n2\n3\n4\n5\n6", 4), ["1", "2", "3", "4\n5\n6"])
	})
})
