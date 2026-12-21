import assert from "node:assert/strict"
import { it } from "node:test"
import { assertOutboundMedia, InvalidMediaContent, requestsVideoFile } from "../outbound-media.js"

const page = Buffer.from("\uFEFF\n  <!-- cached -->\n<!DOCTYPE html><html><title>Login</title>")
const mp4 = Buffer.from("000000186674797069736f6d0000020069736f6d61766331", "hex")
const webm = Buffer.from("1a45dfa39f4286810142f7810142f2810442f381084282847765626d", "hex")

it("blocks a web page masquerading as a third video, even with no extension or a misleading MIME", () => {
	for (const [contentType, fileName, buffer] of [
		["application/octet-stream", "attachment.bin", page],
		["video/mp4", "clip.mp4", page],
		["text/html; charset=UTF-8", "video.mp4", mp4],
		["application/octet-stream", "clip.bin", Buffer.from("<HTML lang='ru'>")],
		["application/octet-stream", "page.dat", Buffer.from("\uFEFF<html>", "utf16le")],
		["application/octet-stream", "image.jpg", Buffer.from("<head><title>Unavailable</title>")],
		["text/plain", "file", Buffer.from("<?xml version='1.0'?><html>sorry")],
	] as const) {
		assert.throws(
			() =>
				assertOutboundMedia(
					{ buffer, fileName, contentType },
					"https://example.invalid/watch?token=redacted",
				),
			(error: unknown) =>
				error instanceof InvalidMediaContent &&
				error.kind === "page" &&
				!error.message.includes("token"),
		)
	}
})
it("checks actual MP4 and WebM headers, not only the name suggested by the server", () => {
	for (const buffer of [mp4, webm])
		assert.doesNotThrow(() =>
			assertOutboundMedia(
				{ buffer, fileName: "download.bin", contentType: "application/octet-stream" },
				"clip",
				true,
			),
		)
	for (const buffer of [
		Buffer.alloc(64),
		Buffer.from("not media"),
		Buffer.from('{"error":"unavailable"}'),
		Buffer.from("0000001866747970617669660000020069736f6d61766331", "hex"),
		mp4.subarray(0, 12),
	]) {
		const file = { buffer, fileName: "download.bin", contentType: "application/octet-stream" }
		for (const attempt of [
			() => assertOutboundMedia(file, "https://example.invalid/foo.mp4?download=1"),
			() => assertOutboundMedia(file, "clip", true),
			() => assertOutboundMedia({ ...file, contentType: "video/webm" }, "clip"),
			() => assertOutboundMedia({ ...file, fileName: "clip.mov" }, "clip"),
		])
			assert.throws(
				attempt,
				(error: unknown) => error instanceof InvalidMediaContent && error.kind === "video",
			)
	}
})
it("still allows a real local document or a photo, and distinguishes requests about clips", () => {
	assert.doesNotThrow(() =>
		assertOutboundMedia(
			{ fileName: "report.html", buffer: page, contentType: "text/html" },
			"/work/report.html",
		),
	)
	assert.throws(() =>
		assertOutboundMedia(
			{ fileName: "report.html", buffer: page },
			"https://example.invalid/report.html",
		),
	)
	assert.throws(() =>
		assertOutboundMedia({ fileName: "report.html", buffer: page }, "/work/report.html", true),
	)
	assert.doesNotThrow(() =>
		assertOutboundMedia(
			{ fileName: "notes.txt", buffer: Buffer.from("notes about <html>") },
			"file.txt",
		),
	)
	assert.doesNotThrow(() =>
		assertOutboundMedia(
			{ fileName: "photo.jpg", buffer: Buffer.from([255, 216, 255]) },
			"photo.jpg",
		),
	)
	for (const text of ["скинь третье видео", "Юки, пришли ролик", "отправь тот клип", "send video"])
		assert.equal(requestsVideoFile(text), true, text)
	for (const text of [
		"что думаешь про видео",
		"пришли кадр из ролика",
		"скинь обложку видео",
		"найди музыку из видео",
		"дай ссылку на видео",
		"скинь фото",
		"покажи скрин из видео",
	])
		assert.equal(requestsVideoFile(text), false, text)
})
