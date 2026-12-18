import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import { finalizeInboundContext } from "openclaw/plugin-sdk/reply-runtime"
import { Api } from "telegram"
import { buildInboundMediaFacts, extractInboundMedia } from "../media.js"
import { videoByteLimit, videoFrames } from "../video-frames.js"
import { asksForFrames, quotedVideo, videoImageInput, videoVisionHint } from "../video-vision.js"

const clip = Buffer.alloc(64)
const preview = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64")
const track = new Api.DocumentAttributeVideo({ w: 320, h: 180, duration: 60 })
function message(id: number, opts = {}): Api.Message {
	return { id, chatId: "-42", senderId: bigInt(7), ...opts } as unknown as Api.Message
}
function media(
	attributes: Api.TypeDocumentAttribute[] = [track],
	thumb = false,
	size = clip.length,
	mimeType = "video/mp4",
) {
	const document = new Api.Document({
		id: bigInt(3),
		accessHash: bigInt.one,
		fileReference: Buffer.alloc(0),
		dcId: 2,
		date: 1,
		mimeType,
		size: bigInt(size),
		attributes,
		thumbs: thumb ? [new Api.PhotoCachedSize({ type: "m", w: 96, h: 96, bytes: preview })] : [],
	})
	return new Api.MessageMediaDocument({ document })
}
function setup(m: Api.Message) {
	const downloads: number[] = [],
		saved: string[] = []
	const input: Parameters<typeof videoImageInput>[0] = {
		client: {
			async downloadMedia() {
				downloads.push(m.id)
				return clip
			},
		},
		message: m,
		subdir: "test",
		maxBytes: videoByteLimit,
		media: {
			async saveMediaBuffer(data, type, _dir, _max, name) {
				saved.push(type!)
				return { id: "test", size: data.length, path: `/test/${name}` }
			},
		},
		decode: async (b) => {
			assert.equal(b, clip)
			return Buffer.from("fake-decoded-image")
		},
	}
	return { input, downloads, saved }
}
it("presents a JPEG contact sheet to OpenClaw, not an MP4 document, even for an upload as file", async () => {
	for (const attributes of [[track], []]) {
		const m = message(7, { media: media(attributes) })
		const { input, saved } = setup(m)
		assert.equal(extractInboundMedia(m)?.type, "video")
		const image = await videoImageInput(input)
		assert.ok(image)
		const facts = await buildInboundMediaFacts([image])
		const ctx = finalizeInboundContext({ Body: "тест", media: facts })
		assert.deepEqual(saved, ["video/mp4", "image/jpeg"])
		assert.equal(ctx.media?.length, 1)
		assert.equal(ctx.media?.[0].kind, "image")
		assert.equal(ctx.media?.[0].contentType, "image/jpeg")
		assert.doesNotMatch(JSON.stringify(ctx), /\.mp4|video\/mp4/u)
		assert.match(videoVisionHint([m], facts)!, /коллаж 3×3/u)
	}
})
it("does not archive another copy of the original on a follow-up", async () => {
	const { input, saved } = setup(message(8, { media: media() }))
	assert.ok(await videoImageInput({ ...input, quoted: true }))
	assert.deepEqual(saved, ["image/jpeg"])
})

it("uses the checked Telegram thumbnail for a failed decode or over-limit clip and labels it honestly", async () => {
	for (const size of [clip.length, videoByteLimit + 1, 0]) {
		const m = message(7, { media: media([track], true, size) })
		const { input, downloads } = setup(m)
		const image = await videoImageInput({
			...input,
			decode: async () => {
				throw Error("broken")
			},
		})
		assert.ok(image)
		assert.equal(image.contentType, "image/webp")
		assert.equal(downloads.length, size === clip.length ? 1 : 0)
		const facts = await buildInboundMediaFacts([image])
		assert.match(videoVisionHint([m], facts, m)!, /из ветки.*только обложка/u)
	}
})
it("keeps a text turn when no image is available and never decodes incomplete downloads", async () => {
	const m = message(8, { media: media([track], false, clip.length + 1) })
	const { input, saved } = setup(m)
	assert.equal(await videoImageInput(input), undefined)
	assert.deepEqual(saved, [])
	assert.match(videoVisionHint([m], [])!, /кадры не получены/u)
	assert.equal(
		await videoImageInput({
			...input,
			client: {
				downloadMedia: async () => {
					throw Error("unavailable")
				},
			},
		}),
		undefined,
	)
	assert.equal(await videoFrames(clip), undefined)
	assert.equal(await videoFrames(Buffer.alloc(videoByteLimit + 1)), undefined)
})
it("leaves stickers, GIFs and voice on their existing paths and respects the album budget", async () => {
	for (const attachment of [
		media([track, new Api.DocumentAttributeAnimated()]),
		media([
			track,
			new Api.DocumentAttributeSticker({ alt: "", stickerset: new Api.InputStickerSetEmpty() }),
		]),
		media([new Api.DocumentAttributeAudio({ voice: true, duration: 5 })], false, 64, "audio/ogg"),
	]) {
		const m = message(7, { media: attachment })
		const { input, downloads } = setup(m)
		assert.equal(await videoImageInput(input), undefined)
		assert.equal(videoVisionHint([m], []), undefined)
		assert.equal(downloads.length, 0)
	}
	const { input, downloads } = setup(message(7, { media: media([track], true) }))
	assert.equal((await videoImageInput({ ...input, previewOnly: true }))?.contentType, "image/webp")
	assert.equal(downloads.length, 0)
})
it("only follows a verified direct quote or a reply via Yuki to the same local video", () => {
	const source = message(50, { media: media() })
	const parent = message(52, { out: true, replyTo: { replyToMsgId: 50 } })
	const current = message(53, { replyTo: { replyToMsgId: 52 } })
	const params = {
		messages: [current],
		parent,
		ancestor: source,
		toSelf: true,
		text: "через коллаж посмотри",
		allowed: (id: string) => id === "7",
	}
	assert.equal(quotedVideo(params), source)
	assert.equal(
		quotedVideo({
			...params,
			messages: [message(54, { replyTo: { replyToMsgId: 50 } })],
			parent: source,
			toSelf: false,
		}),
		source,
	)
	for (const change of [
		{ toSelf: false },
		{ allowed: () => false },
		{ text: "спасибо" },
		{ text: "не смотри видео" },
		{ ancestor: undefined },
		{ ancestor: message(50, { media: media(), chatId: "-777" }) },
		{ ancestor: message(50, { media: media(), fwdFrom: {} }) },
		{ ancestor: message(51, { media: media() }) },
		{ ancestor: message(50, { media: media(), replyTo: { forumTopic: true, replyToTopId: 4 } }) },
		{ messages: [message(55, { replyTo: { replyToPeerId: { channelId: 2 }, replyToMsgId: 52 } })] },
		{ messages: [message(55, { media: media(), replyTo: { replyToMsgId: 52 } })] },
		{ messages: [message(55)] },
	])
		assert.equal(quotedVideo({ ...params, ...change }), undefined)
	assert.equal(asksForFrames("юки глянь по кадрам"), true)
})
