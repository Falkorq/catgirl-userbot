import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { it } from "node:test"
import bigInt from "big-integer"
import { finalizeInboundContext } from "openclaw/plugin-sdk/reply-runtime"
import { Api } from "telegram"
import { buildInboundMediaFacts, extractInboundMedia } from "../media.js"
import {
	extractVideoAudio,
	type FfmpegRunner,
	videoByteLimit,
	videoDurationLimitSec,
	videoFrames,
} from "../video-frames.js"
import {
	asksForFrames,
	createVideoReceipts,
	quotedVideo,
	videoImageInput,
	videoInboundInput,
	videoVisionHint,
} from "../video-vision.js"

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
		assert.deepEqual(saved, ["image/jpeg"])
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
	const sourcePeer = new Api.PeerChannel({ channelId: bigInt(12345) })
	const forwardedParent = message(52, {
		fromId: sourcePeer,
		senderId: bigInt("-10012345"),
		fwdFrom: new Api.MessageFwdHeader({ fromId: sourcePeer, channelPost: 22, date: 1 }),
		media: media(),
	})
	const addressed = {
		...params,
		parent: forwardedParent,
		ancestor: undefined,
		toSelf: false,
		addressed: true,
		allowed: (id: string) => id === "-10012345",
	}
	for (const text of ["юки лалала?", "юки ты бы это станцевала?", "ну как", "юки а это что?"])
		assert.equal(quotedVideo({ ...addressed, text }), forwardedParent)
	for (const bad of [
		{ addressed: false },
		{ text: "не смотри видео" },
		{ allowed: () => false },
		{ parent: message(52, { fwdFrom: {}, media: media() }) },
		{ parent: message(52, { media: media(), noforwards: true }) },
	])
		assert.equal(quotedVideo({ ...addressed, ...bad }), undefined)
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
	assert.equal(asksForFrames("Юки шо думаешь"), false)
	assert.equal(asksForFrames("юки шо думаешь но не смотри видео", true), false)
	assert.equal(asksForFrames("юки шоколад", true), false)
})

it("continues a clip discussion through an unquoted delivered bubble without searching adjacent messages", async () => {
	let time = 1
	const refs = createVideoReceipts(() => time)
	const room = { chatId: "-42", senderId: "7" }
	const source = message(7, { media: media() })
	const parent = message(9, { out: true, message: "вот этот момент" })
	const ask = message(10, { replyTo: { replyToMsgId: 9 } })
	const signal = new AbortController().signal
	let reads = 0
	const follow = (scope = room, request = "тебе не нравится мой эдит?", clip = source, ok = true) =>
		refs.follow(
			scope,
			ask,
			parent,
			request,
			async (id) => {
				reads++
				assert.equal(id, 7)
				return clip
			},
			() => ok,
			signal,
		)
	refs.remember(room, 9, source)
	assert.equal(await follow({ ...room, senderId: "8" }), undefined)
	assert.equal(await follow({ ...room, threadId: 99 }), undefined)
	assert.equal(await follow(room, "как дела?"), undefined)
	assert.equal(reads, 0)
	assert.equal(await follow(), source)
	assert.equal(await follow(room, undefined, message(7, { ...source, chatId: "-88" })), undefined)
	assert.equal(await follow(room, undefined, source, false), undefined)
	const changed = message(7, { media: media() })
	;(changed.media as Api.MessageMediaDocument).document!.id = bigInt(500)
	assert.equal(await follow(room, undefined, changed), undefined)
	refs.forget(room)
	assert.equal(await follow(), undefined)
	refs.remember(room, 9, source)
	time += 600000
	assert.equal(await follow(), undefined)
})

it("answers a short question about the clip and follows the original speaker through both intervening replies", () => {
	const clip = message(7, { media: media(), senderId: bigInt(91) })
	const ask = message(8, { replyTo: { replyToMsgId: 7 }, message: "юки это кто" })
	const answer = message(9, { replyTo: { replyToMsgId: 8 }, senderId: bigInt(99), out: true })
	const follow = message(10, { replyTo: { replyToMsgId: 9 } })
	const opts = {
		messages: [follow],
		parent: answer,
		ancestor: ask,
		original: clip,
		addressed: true,
		toSelf: true,
		text: "нет, посмотри видео",
		allowed: (id: string) => id === "91",
	}
	for (const text of [
		"юки это кто",
		"Юки, кто это",
		"а это что",
		"кто слева на экране",
		"Юки шо думаешь",
		"ну шо скажешь",
		"юки, що думаєш",
		"что тут происходит",
	]) {
		assert.equal(
			quotedVideo({
				...opts,
				parent: clip,
				messages: [ask],
				ancestor: undefined,
				original: undefined,
				text,
				toSelf: false,
			}),
			clip,
		)
	}
	assert.equal(quotedVideo(opts), clip)
	for (const change of [
		{ toSelf: false },
		{ messages: [message(10, { senderId: bigInt(8), replyTo: { replyToMsgId: 9 } })] },
		{ ancestor: message(8, { fwdFrom: {}, replyTo: { replyToMsgId: 7 } }) },
		{ original: message(6, { media: media(), senderId: bigInt(91) }) },
		{ original: message(7, { media: media(), senderId: bigInt(91), viaBotId: bigInt(9) }) },
		{ original: message(7, { media: media(), senderId: bigInt(91), noforwards: true }) },
		{
			parent: message(9, {
				replyTo: { replyToMsgId: 8 },
				senderId: bigInt(99),
				out: true,
				noforwards: true,
			}),
		},
		{ messages: [message(10, { replyTo: { replyToMsgId: 9, quoteText: "отрывок" } })] },
		{ original: message(7, { media: media(), senderId: bigInt(91), chatId: "-52" }) },
		{ text: "не смотри видео" },
		{ allowed: () => false },
	])
		assert.equal(quotedVideo({ ...opts, ...change }), undefined)
})

const fakeJpeg = Buffer.concat([
	Buffer.from([0xff, 0xd8]),
	Buffer.alloc(160),
	Buffer.from([0xff, 0xd9]),
])
const fakeWav = Buffer.alloc(64)
fakeWav.write("RIFF", 0, "latin1")
fakeWav.writeUInt32LE(56, 4)
fakeWav.write("WAVE", 8, "latin1")
function mp4Bytes() {
	const data = Buffer.alloc(64)
	data.write("ftyp", 4, "latin1")
	return data
}
function webmBytes() {
	const data = Buffer.alloc(64)
	data[0] = 0x1a
	data[1] = 0x45
	data[2] = 0xdf
	data[3] = 0xa3
	return data
}

it("keeps video originals only when configured and never exposes them as facts", async () => {
	const { input, saved } = setup(message(7, { media: media() }))
	const result = await videoInboundInput({ ...input, keepOriginal: true })
	assert.ok(result.image)
	assert.equal(result.downloaded, true)
	assert.deepEqual(saved, ["video/mp4", "image/jpeg"])
	assert.doesNotMatch(JSON.stringify(result.image), /\.mp4|video\/mp4/u)
})

it("extracts speech audio alongside frames and keeps the collage if extraction fails", async () => {
	const { input, saved } = setup(message(7, { media: media() }))
	let extractedFrom: Buffer | undefined
	const result = await videoInboundInput({
		...input,
		audio: async (data) => {
			extractedFrom = data
			return { status: "extracted", data: fakeWav, contentType: "audio/wav" }
		},
	})
	assert.equal(extractedFrom, clip)
	assert.equal(result.audio?.status, "extracted")
	assert.ok(result.image)
	assert.deepEqual(saved, ["image/jpeg"])
	const failed = await videoInboundInput({
		...input,
		audio: async () => ({ status: "failed" }),
	})
	assert.equal(failed.audio?.status, "failed")
	assert.ok(failed.image)
})

it("attempts collages for WebM and MKV clips instead of treating them as thumbnail-only", async () => {
	for (const mime of ["video/webm", "video/x-matroska", "video/mkv"]) {
		const m = message(7, { media: media([track], true, clip.length, mime) })
		const { input, saved, downloads } = setup(m)
		const result = await videoInboundInput({
			...input,
			decode: async (data) => {
				assert.equal(data, clip)
				return Buffer.from("fake-decoded-image")
			},
		})
		assert.ok(result.image, mime)
		assert.equal(result.image.contentType, "image/jpeg", mime)
		assert.equal(downloads.length, 1, mime)
		assert.deepEqual(saved, ["image/jpeg"], mime)
	}
})

it("decodes WebM/MKV collages through the Matroska demuxer and keeps MP4 safe options", async () => {
	for (const [container, codec] of [
		["webm", "vp9"],
		["mkv", "h264"],
		["mp4", "h264"],
	] as const) {
		const data = container === "mp4" ? mp4Bytes() : webmBytes()
		const calls: Array<{ program: string; args: string[] }> = []
		const runner: FfmpegRunner = async (program, args) => {
			calls.push({ program, args })
			if (program === "ffprobe")
				return Buffer.from(
					JSON.stringify({
						streams: [{ codec_name: codec, width: 320, height: 180 }],
						format: { duration: "12.5" },
					}),
				)
			return fakeJpeg
		}
		const frames = await videoFrames(data, { run: runner })
		assert.deepEqual(frames, fakeJpeg, container)
		assert.equal(calls.length, 2)
		assert.equal(calls[0]!.program, "ffprobe")
		assert.equal(calls[1]!.program, "ffmpeg")
		const probe = calls[0]!.args
		const format = probe[probe.indexOf("-f") + 1]
		if (container === "mp4") {
			assert.equal(format, "mov")
			assert.ok(probe.includes("-enable_drefs"))
		} else {
			assert.equal(format, "matroska")
			assert.equal(probe.includes("-enable_drefs"), false)
		}
	}
	const tooLong = await videoFrames(webmBytes(), {
		run: async (program) =>
			program === "ffprobe"
				? Buffer.from(
						JSON.stringify({
							streams: [{ codec_name: "vp9", width: 320, height: 180, duration: "301" }],
							format: { duration: "301" },
						}),
					)
				: fakeJpeg,
	})
	assert.equal(tooLong, undefined)
})

it("extracts a bounded mono WAV audio track with a private temp file and cleanup", async () => {
	const calls: Array<{ program: string; args: string[]; maxBuffer?: number }> = []
	let inputPath = ""
	let inputExisted = false
	const runner: FfmpegRunner = async (program, args, _timeout, maxBuffer) => {
		calls.push({ program, args, maxBuffer })
		if (program === "ffprobe") {
			inputPath = args.at(-1)!
			inputExisted = existsSync(inputPath)
			return Buffer.from(
				JSON.stringify({
					streams: [{ codec_name: "aac", channels: 2, sample_rate: 48000, duration: "42.5" }],
					format: { duration: "42.5" },
				}),
			)
		}
		assert.ok(existsSync(inputPath))
		await writeFile(args.at(-1)!, fakeWav)
		return Buffer.alloc(0)
	}
	const result = await extractVideoAudio(mp4Bytes(), { run: runner })
	assert.deepEqual(result, { status: "extracted", data: fakeWav, contentType: "audio/wav" })
	assert.equal(inputExisted, true)
	assert.equal(existsSync(inputPath), false)
	const outputPath = calls.at(-1)!.args.at(-1)!
	assert.ok(outputPath.endsWith("audio.wav"))
	assert.equal(existsSync(outputPath), false)
	const probe = calls[0]!
	assert.equal(probe.program, "ffprobe")
	assert.equal(probe.args[probe.args.indexOf("-f") + 1], "mov")
	assert.ok(probe.args.includes("-protocol_whitelist"))
	const ffmpeg = calls[1]!
	assert.equal(ffmpeg.program, "ffmpeg")
	assert.equal(ffmpeg.args[ffmpeg.args.indexOf("-map") + 1], "0:a:0")
	assert.ok(ffmpeg.args.includes("-vn"))
	assert.equal(ffmpeg.args[ffmpeg.args.indexOf("-t") + 1], String(videoDurationLimitSec))
	assert.equal(ffmpeg.args[ffmpeg.args.indexOf("-ac") + 1], "1")
	assert.equal(ffmpeg.args[ffmpeg.args.indexOf("-ar") + 1], "16000")
	assert.ok((ffmpeg.maxBuffer ?? 0) > fakeWav.length)
	calls.length = 0
	const webm = await extractVideoAudio(webmBytes(), {
		run: async (program, args) => {
			calls.push({ program, args })
			if (program === "ffprobe")
				return Buffer.from(JSON.stringify({ streams: [{ codec_name: "opus", duration: "5" }] }))
			await writeFile(args.at(-1)!, fakeWav)
			return Buffer.alloc(0)
		},
	})
	assert.equal(webm.status, "extracted")
	assert.equal(calls[0]!.args[calls[0]!.args.indexOf("-f") + 1], "matroska")
})

it("reports why a video has no transcribable audio", async () => {
	assert.deepEqual(await extractVideoAudio(Buffer.alloc(64)), { status: "unsupported" })
	assert.deepEqual(await extractVideoAudio(Buffer.alloc(videoByteLimit + 1)), {
		status: "too-large",
	})
	assert.deepEqual(
		await extractVideoAudio(mp4Bytes(), {
			run: async (program) =>
				program === "ffprobe" ? Buffer.from(JSON.stringify({ streams: [] })) : fakeWav,
		}),
		{ status: "no-audio" },
	)
	assert.deepEqual(
		await extractVideoAudio(mp4Bytes(), {
			run: async (program) =>
				program === "ffprobe"
					? Buffer.from(
							JSON.stringify({
								streams: [{ codec_name: "aac", duration: String(videoDurationLimitSec + 1) }],
								format: { duration: String(videoDurationLimitSec + 1) },
							}),
						)
					: fakeWav,
		}),
		{ status: "too-long" },
	)
	assert.deepEqual(
		await extractVideoAudio(mp4Bytes(), {
			run: async () => {
				throw new Error("ffmpeg missing")
			},
		}),
		{ status: "failed" },
	)
})

it("explains video size, duration and audio status explicitly in the model hint", async () => {
	const thumbnailOnly = async (m: Api.Message, maxBytes = videoByteLimit) =>
		videoInboundInput({
			client: {
				downloadMedia: async () => {
					throw new Error("must not download over-limit video")
				},
			},
			message: m,
			media: {
				saveMediaBuffer: async (_data, _type, _dir, _max, name) => ({
					id: "x",
					size: 1,
					path: `/test/${name}`,
				}),
			},
			maxBytes,
			subdir: "test",
		})
	const big = message(9, { media: media([track], true, videoByteLimit + 1) })
	const bigResult = await thumbnailOnly(big)
	const bigFacts = await buildInboundMediaFacts(bigResult.image ? [bigResult.image] : [])
	const bigHint = videoVisionHint([big], bigFacts, undefined, {
		audio: [
			{
				source: "video",
				messageId: "9",
				durationSec: 60,
				status: "unavailable",
				detail: "модель распознавания речи не настроена",
			},
		],
	})
	assert.match(bigHint!, /только обложка/u)
	assert.match(bigHint!, /файл больше 25 МБ/u)
	assert.match(bigHint!, /звук не расшифрован: модель распознавания речи не настроена/u)

	const longTrack = new Api.DocumentAttributeVideo({ w: 320, h: 180, duration: 301 })
	const long = message(10, { media: media([longTrack], true, 100) })
	const longResult = await thumbnailOnly(long)
	const longFacts = await buildInboundMediaFacts(longResult.image ? [longResult.image] : [])
	assert.match(videoVisionHint([long], longFacts)!, /длительность больше 300 с/u)

	const limited = message(11, { media: media([track], true, 12 * 1024 * 1024) })
	const limitedResult = await thumbnailOnly(limited, 10 * 1024 * 1024)
	const limitedFacts = await buildInboundMediaFacts(
		limitedResult.image ? [limitedResult.image] : [],
	)
	assert.match(
		videoVisionHint([limited], limitedFacts, undefined, { maxBytes: 10 * 1024 * 1024 })!,
		/файл больше 10 МБ/u,
	)

	const small = message(12, { media: media([track], true, 100) })
	const smallResult = await thumbnailOnly(small)
	const smallFacts = await buildInboundMediaFacts(smallResult.image ? [smallResult.image] : [])
	assert.match(
		videoVisionHint([small], smallFacts, undefined, {
			audio: [{ source: "video", messageId: "12", durationSec: 60, status: "transcribed" }],
		})!,
		/звук расшифрован/u,
	)
	assert.match(
		videoVisionHint([small], smallFacts, undefined, {
			audio: [{ source: "video", messageId: "12", durationSec: 60, status: "no-audio" }],
		})!,
		/звуковой дорожки нет/u,
	)
})
