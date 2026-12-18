import assert from "node:assert/strict"
import { describe, it } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { buildInboundBody, buildInboundMediaFacts, extractInboundMedia } from "../media.js"
import {
	loadAnimationImage,
	loadStickerImage,
	stickerImageInput,
	stickerMediaMessages,
	stickerVisionHint,
	withQuotedSticker,
} from "../sticker-vision.js"

const webp = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64")
const limit = 512_000
const track = new Api.DocumentAttributeVideo({ w: 512, h: 512, duration: 1 })
const emoji = new Api.DocumentAttributeSticker({
	alt: "🥱",
	stickerset: new Api.InputStickerSetEmpty(),
})
const animated = new Api.DocumentAttributeAnimated()
const chat = new Api.PeerChat({ chatId: bigInt(22) })

function sticker(
	mimeType: string,
	attributes: Api.TypeDocumentAttribute[] = [emoji],
	thumbs: Api.TypePhotoSize[] = [],
	size = webp.length,
): Api.Message {
	const document = new Api.Document({
		id: bigInt(7),
		accessHash: bigInt(1),
		dcId: 1,
		date: 0,
		mimeType,
		size: bigInt(size),
		fileReference: Buffer.alloc(0),
		attributes,
		thumbs,
	})
	return {
		id: 8,
		peerId: chat,
		media: new Api.MessageMediaDocument({ document }),
	} as unknown as Api.Message
}
function text(extra = {}): Api.Message {
	return {
		id: 9,
		peerId: chat,
		message: "что на картинке",
		replyTo: { replyToMsgId: 8 },
		...extra,
	} as unknown as Api.Message
}
function photo(message: string) {
	return text({
		id: 7,
		message,
		replyTo: undefined,
		media: new Api.MessageMediaPhoto({
			photo: new Api.Photo({
				id: bigInt(8),
				accessHash: bigInt(1),
				fileReference: Buffer.alloc(0),
				date: 0,
				dcId: 1,
				sizes: [],
			}),
		}),
	})
}
function client(downloadMedia: TelegramClient["downloadMedia"]) {
	return { downloadMedia }
}
async function facts(...ids: number[]) {
	return buildInboundMediaFacts(
		ids.map((id) => ({
			messageId: String(id),
			kind: "image",
			contentType: "image/webp",
			path: `/tmp/img-${id}.webp`,
			fileName: `sticker-${id}-preview.webp`,
		})),
	)
}

describe("sticker image evidence", () => {
	it("distinguishes a checked crying drawing from a misleading yawn tag and unrelated stickers", () => {
		const source = sticker("image/webp")
		const doc = (source.media as Api.MessageMediaDocument).document as Api.Document
		doc.id = bigInt("5361816479173996633")
		const known = stickerVisionHint([source], undefined, [])!
		assert.match(known, /плачет и трёт глаза/)
		assert.doesNotMatch(known, /🥱|зева/)
		doc.id = bigInt("5361816479173996634")
		assert.doesNotMatch(stickerVisionHint([source], undefined, [])!, /плачет/)
	})
	it("shows a real Telegram GIF frame, with no download of the animation or attribution to the sender", async () => {
		const cached = new Api.PhotoCachedSize({ type: "m", w: 128, h: 128, bytes: webp })
		for (const source of [
			sticker("video/mp4", [animated, track], [cached]),
			sticker("video/mp4", [track, animated], [cached]),
			sticker("image/gif", [], [cached]),
		]) {
			const attachment = extractInboundMedia(source)!
			assert.ok(attachment.animation)
			assert.equal(buildInboundBody("", [attachment]), "[GIF]")
			const input = await stickerImageInput({
				client: client(async () => assert.fail("should use the embedded frame")),
				message: source,
				maxBytes: limit,
				subdir: "test",
				media: {
					async saveMediaBuffer(data, type) {
						assert.deepEqual(data, webp)
						assert.equal(type, "image/webp")
						return { id: "preview", size: data.length, path: "/tmp/preview.webp" }
					},
				},
			})
			assert.ok(input)
			assert.equal(input.fileName, "gif-8-preview.webp")
			const hint = stickerVisionHint([source], undefined, await buildInboundMediaFacts([input]))
			assert.match(hint!, /Входящий GIF \(изображение 1, один кадр\)/u)
			assert.match(hint!, /Не додумывай движение/u)
			assert.deepEqual(stickerMediaMessages([source], undefined, false), [])
			assert.deepEqual(stickerMediaMessages([text()], source, true), [text(), source])
			assert.deepEqual(stickerMediaMessages([text({ peerId: undefined })], source, true).length, 1)
		}
	})
	it("decodes a bounded original only when needed and does not invent a missing frame", async () => {
		let calls = 0
		const source = sticker("video/mp4", [animated, track])
		const reader = client(async () => {
			calls++
			return webp
		})
		const image = await loadAnimationImage(reader, source, limit, async (data) => data)
		assert.equal(image?.fileName, "gif-8-preview.webp")
		assert.equal(
			await loadAnimationImage(reader, source, limit, async () => Buffer.from("invalid")),
			undefined,
		)
		for (const media of [
			sticker("video/mp4", [track]),
			sticker("image/gif", [animated], [], limit + 1),
			sticker("video/webm", [animated, track, emoji]),
		])
			assert.equal(await loadAnimationImage(reader, media, limit), undefined)
		assert.equal(calls, 2)
		assert.match(stickerVisionHint([source], undefined, [])!, /кадр недоступен/u)
	})
	it("saves a validated picture once under the scoped media root and ties it to the parent message", async () => {
		const message = sticker("image/webp")
		const subdir = "telegram-userbot/main/-22"
		const params = { client: client(async () => webp), message, subdir, maxBytes: limit }
		let saves = 0
		const input = await stickerImageInput({
			...params,
			media: {
				async saveMediaBuffer(buffer, type, dir, max, name) {
					saves++
					assert.deepEqual(
						[buffer, type, dir, max, name],
						[webp, "image/webp", subdir, limit, "sticker-8.webp"],
					)
					return { id: "demo", size: buffer.length, path: "/tmp/demo.webp" }
				},
			},
		})
		assert.ok(input)
		assert.equal(saves, 1)
		const saved = await buildInboundMediaFacts([input])
		assert.equal(saved[0].kind, "image")
		assert.equal(saved[0].messageId, "8")
		assert.match(stickerVisionHint([text()], message, saved)!, /Стикер в цитате \(изображение 1\)/)
		assert.equal(
			await stickerImageInput({
				...params,
				media: {
					async saveMediaBuffer() {
						throw Error("failed to save")
					},
				},
			}),
			undefined,
		)
	})
	it("keeps stickers distinct from GIFs regardless of video attribute order and hides pack metadata", () => {
		for (const attributes of [
			[emoji, track, animated],
			[animated, track, emoji],
			[track, emoji, animated],
		]) {
			const a = extractInboundMedia(
				sticker("video/webm", [
					...attributes,
					new Api.DocumentAttributeFilename({ fileName: "🙀 произвольный текст.webm" }),
				]),
			)
			assert.ok(a)
			assert.equal(a.type, "sticker")
			assert.equal(a.fileName, "sticker-8.webm")
			assert.equal(buildInboundBody("", [a]), "[sticker]")
		}
		assert.equal(extractInboundMedia(sticker("video/webm", [track, animated]))?.type, "video")
		assert.equal(
			extractInboundMedia(sticker("application/x-tgsticker", [emoji, animated]))?.fileName,
			"sticker-8.tgs",
		)
	})
	it("passes the actual WebP bytes without using the assigned emoji as a description", async () => {
		const source = sticker("image/webp")
		const view = await loadStickerImage(
			client(async (m, opts) => {
				assert.equal(m, source)
				assert.equal(opts, undefined)
				return webp
			}),
			source,
			limit,
		)
		assert.equal(view?.data, webp)
		assert.equal(view?.contentType, "image/webp")
		assert.equal(view?.fileName, "sticker-8.webp")
		const hint = stickerVisionHint([source], undefined, await facts(8))
		assert.match(hint!, /Входящий стикер \(изображение 1/)
		assert.doesNotMatch(hint!, /🥱|зев|плач/iu)
		assert.match(hint!, /отправителю/)
	})
	it("selects only a Telegram raster frame for TGS and WebM, rejecting path outlines and oversized thumbs", async () => {
		const small = new Api.PhotoSize({ type: "s", w: 64, h: 32, size: 50 })
		const best = new Api.PhotoSize({ type: "m", w: 256, h: 256, size: 500 })
		const oversized = new Api.PhotoSize({ type: "x", w: 320, h: 320, size: limit + 1 })
		const outline = new Api.PhotoPathSize({ type: "j", bytes: Buffer.alloc(8) })
		for (const mime of ["video/webm", "application/x-tgsticker"]) {
			let calls = 0
			const result = await loadStickerImage(
				client(async (_msg, opts) => {
					calls++
					assert.equal(opts?.thumb, best)
					return webp
				}),
				sticker(mime, [emoji, animated], [small, best, oversized, outline], limit + 50),
				limit,
			)
			assert.equal(calls, 1)
			assert.equal(result?.fileName, "sticker-8-preview.webp")
			assert.equal(result?.data, webp)
		}
	})
	it("uses an embedded thumbnail without a network call when the full sticker is unavailable", async () => {
		const cached = new Api.PhotoCachedSize({ type: "m", w: 256, h: 256, bytes: webp })
		let downloads = 0
		const cl = client(async () => {
			downloads++
			throw Error("missing")
		})
		const view = await loadStickerImage(cl, sticker("image/webp", [emoji], [cached]), limit)
		assert.equal(view?.data, webp)
		assert.equal(downloads, 1)
		assert.equal(
			(await loadStickerImage(cl, sticker("video/webm", [emoji], [cached]), limit))?.data,
			webp,
		)
		assert.equal(downloads, 1)
	})
	it("does not turn filenames, invalid bytes, oversized files or animation data into visual evidence", async () => {
		const source = sticker("image/webp")
		for (const fake of [
			"/tmp/sticker.webp",
			Buffer.from("not an image"),
			Buffer.alloc(limit + 1),
			undefined,
		]) {
			assert.equal(
				await loadStickerImage(
					client(async () => fake),
					source,
					limit,
				),
				undefined,
			)
		}
		let downloads = 0
		const cl = client(async () => {
			downloads++
			return webp
		})
		for (const m of [
			sticker("image/webp", [emoji], [], limit + 1),
			sticker("application/x-tgsticker"),
			sticker("video/webm"),
			sticker("video/webm", [track]),
			sticker("image/webp", [emoji], [], 0),
		]) {
			assert.equal(await loadStickerImage(cl, m, limit), undefined)
		}
		assert.equal(downloads, 0)
		const hint = stickerVisionHint([source], undefined, [])
		assert.match(hint!, /картинки нет/)
		assert.match(hint!, /не угадывай эмоцию/)
		assert.doesNotMatch(hint!, /🥱/)
	})
})

describe("where a sticker came from", () => {
	it("keeps the current turn untouched and adds just its local parent to media", async () => {
		const source = sticker("image/webp")
		const original = [text()]
		assert.deepEqual(withQuotedSticker(original, source), [...original, source])
		assert.equal(original.length, 1)
		assert.match(
			stickerVisionHint(original, source, await facts(8))!,
			/Стикер в цитате \(изображение 1, один кадр\)/,
		)
		assert.equal(withQuotedSticker(original, photo("hi")), original)
	})
	it("refuses adjacent, external, future, unbound or cross-topic parents", () => {
		const source = sticker("image/webp")
		const other = new Api.PeerChat({ chatId: bigInt(23) })
		for (const current of [
			text({ replyTo: undefined }),
			text({ peerId: other }),
			text({ id: 7 }),
			text({ peerId: undefined }),
			text({ replyTo: { replyToMsgId: 8, replyToPeerId: other } }),
			text({ replyTo: { forumTopic: true, replyToMsgId: 8, replyToTopId: 2 } }),
			text({ replyTo: { replyToMsgId: 6 } }),
		]) {
			const original = [current]
			assert.equal(withQuotedSticker(original, source), original)
			assert.equal(stickerVisionHint(original, source, []), undefined)
		}
	})
	it("never sends background stickers to vision and keeps a screenshot as its own image", async () => {
		const stickerMsg = sticker("image/webp")
		const screen = photo("а эта штука давно появилась?")
		const messages = [screen, stickerMsg]
		assert.deepEqual(stickerMediaMessages(messages, undefined, false), [screen])
		assert.deepEqual(stickerMediaMessages([text()], stickerMsg, false), [text()])
		assert.deepEqual(stickerMediaMessages([text()], stickerMsg, true), [text(), stickerMsg])
		const mixed = stickerVisionHint(messages, undefined, await facts(7, 8))
		assert.match(mixed!, /Фото \(изображение 1/)
		assert.match(mixed!, /Входящий стикер \(изображение 2/)
		assert.match(mixed!, /скриншотом/)
		assert.match(mixed!, /дату/)
		const background = stickerVisionHint(messages, undefined, await facts(7))
		assert.match(background!, /Входящий стикер \(картинки нет\)/)
		assert.match(stickerVisionHint([screen], undefined, await facts(7))!, /уточни/)
		assert.equal(stickerVisionHint([photo("вот кот")], undefined, []), undefined)
	})
})
