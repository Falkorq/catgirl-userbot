import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Api, type TelegramClient } from "telegram"

import { resolveConfig } from "../config.js"
import { normalizeChatText, sendMediaReply, sendTextReply, splitChatTextParts } from "../handler.js"
import {
	buildInboundBody,
	buildMediaDescription,
	ensureFileExtension,
	resolveFileNameFromUrl,
	splitCaption,
	splitTextForTelegram,
} from "../media.js"
import { formatTelegramText } from "../telegram-format.js"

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

it("sends ranges, hyphenated links and media captions as native entities", async () => {
	const calls: Record<string, unknown>[] = []
	const send = async (_: string, o: Record<string, unknown>) => {
		calls.push(o)
		return { id: 101 }
	}
	const client = { sendMessage: send, sendFile: send } as unknown as TelegramClient
	const config = resolveConfig({})
	const raw = "**тайминг**\n- 4-10 с\n- 0:00-0:02\n[исходник](https://example.com/a-b-c/d__e_f)"
	const visible = "тайминг\n- 4-10 с\n- 0:00-0:02\nисходник"
	await sendTextReply(client, config, "7", raw, { applyDelay: false })
	await sendMediaReply(client, config, "7", Buffer.alloc(1), { applyDelay: false, caption: raw })
	assert.equal(calls.length, 2)
	for (const o of calls) {
		assert.equal(o.parseMode, false)
		assert.equal(o.message ?? o.caption, visible)
		const [bold, link] = o.formattingEntities as Api.TypeMessageEntity[]
		assert.ok(bold instanceof Api.MessageEntityBold)
		assert.ok(link instanceof Api.MessageEntityTextUrl)
		assert.equal(link.url, "https://example.com/a-b-c/d__e_f")
		assert.equal(visible.slice(link.offset, link.offset + link.length), "исходник")
	}
})
it("only falls back to literal text for known entity errors and never retries uncertain writes", async () => {
	const calls: Record<string, unknown>[] = []
	const client = {
		sendMessage: async (_: string, o: Record<string, unknown>) => {
			calls.push(o)
			if (calls.length === 1) throw Error("ENTITY_BOUNDS_INVALID")
			if (calls.length === 3) throw Error("timeout")
			return { id: 202 }
		},
	} as unknown as TelegramClient
	const send = () =>
		sendTextReply(client, resolveConfig({}), "7", "**4-10 с**", { applyDelay: false })
	await send()
	assert.equal(calls[1].message, "4-10 с")
	assert.equal(calls[1].parseMode, false)
	await assert.rejects(send, /timeout/)
	assert.equal(calls.length, 3)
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

describe("native Telegram formatting", () => {
	it("leaves unpaired markers, filenames, URLs and punctuation untouched", () => {
		for (const sample of [
			"__init__.py",
			"https://example.org/a__b__c?from=1-2&to=3-4",
			"a_b_c -1 +3 - 10-20",
			"*без пары",
			"5 * 3 * 2",
			"тайм-коды 0:10-0:22",
			"**не закрыто",
			"[пример](javascript:alert(1))",
		]) {
			assert.deepEqual(formatTelegramText(sample), { text: sample, entities: [] })
		}
	})
	it("preserves offsets around emoji, code, spoilers and balanced URLs", () => {
		const result = formatTelegramText(
			"🐾 **кот** _лапа_ ||спойлер|| \x60a__b-c\x60 [вики](https://example.org/A_(B))",
		)
		assert.equal(result.text, "🐾 кот лапа спойлер a__b-c вики")
		assert.deepEqual(
			result.entities.map((e) => result.text.slice(e.offset, e.offset + e.length)),
			["кот", "лапа", "спойлер", "a__b-c", "вики"],
		)
		assert.equal(result.entities[0].offset, 3)
		assert.equal(
			(result.entities.at(-1) as Api.MessageEntityTextUrl).url,
			"https://example.org/A_(B)",
		)
		const pre = formatTelegramText("\x60\x60\x60js\nx = 4-10\n\x60\x60\x60")
		assert.equal(pre.text, "x = 4-10\n")
		assert.equal((pre.entities[0] as Api.MessageEntityPre).language, "js")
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

it("keeps the destination in the plain fallback when Telegram rejects the link markup", async () => {
	const attempts: { message: string; parseMode?: string | false }[] = []
	const client = {
		sendMessage: async (_: string, o: { message: string }) => {
			attempts.push(o)
			if (attempts.length === 1) throw Error("ENTITY_BOUNDS_INVALID")
			return { id: 85 }
		},
	} as unknown as TelegramClient
	await sendTextReply(client, resolveConfig({}), "7", "[сайт](https://example.org/a-b-c)", {
		applyDelay: false,
	})
	assert.equal(attempts[0].message, "сайт")
	assert.match(attempts[1].message, /https:\/\/example.org\/a-b-c/)
	assert.equal(attempts[1].parseMode, false)
})
