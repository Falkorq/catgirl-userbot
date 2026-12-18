import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, it } from "node:test"
import { pathToFileURL } from "node:url"

import { loadWebMediaRaw } from "openclaw/plugin-sdk/web-media"

let allowedDir: string
let outsideDir: string
let allowedFile: string
let outsideFile: string
let largeFile: string

before(async () => {
	allowedDir = await mkdtemp(join(tmpdir(), "userbot-allowed-"))
	outsideDir = await mkdtemp(join(tmpdir(), "userbot-outside-"))
	allowedFile = join(allowedDir, "allowed.txt")
	outsideFile = join(outsideDir, "secret.txt")
	largeFile = join(allowedDir, "large.bin")
	await writeFile(allowedFile, "hello")
	await writeFile(outsideFile, "secret")
	await writeFile(largeFile, Buffer.alloc(2048, 1))
})

after(async () => {
	await rm(allowedDir, { recursive: true, force: true })
	await rm(outsideDir, { recursive: true, force: true })
})

describe("outbound media security", () => {
	it("loads a file inside the allowed roots", async () => {
		const media = await loadWebMediaRaw(allowedFile, {
			localRoots: [allowedDir],
			maxBytes: 1024,
			optimizeImages: false,
		})
		assert.equal(media.buffer.toString(), "hello")
	})

	it("rejects a local file outside the allowed roots", async () => {
		await assert.rejects(
			loadWebMediaRaw(outsideFile, {
				localRoots: [allowedDir],
				maxBytes: 1024,
				optimizeImages: false,
			}),
		)
	})

	it("rejects a file:// URL outside the allowed roots", async () => {
		await assert.rejects(
			loadWebMediaRaw(pathToFileURL(outsideFile).href, {
				localRoots: [allowedDir],
				maxBytes: 1024,
				optimizeImages: false,
			}),
		)
	})

	it("rejects an oversized local file", async () => {
		await assert.rejects(
			loadWebMediaRaw(largeFile, {
				localRoots: [allowedDir],
				maxBytes: 8,
				optimizeImages: false,
			}),
		)
	})

	it("rejects loopback and private URLs", async () => {
		await assert.rejects(
			loadWebMediaRaw("http://127.0.0.1:9/secret", {
				maxBytes: 1024,
				optimizeImages: false,
			}),
		)
		await assert.rejects(
			loadWebMediaRaw("http://192.168.1.1/secret", {
				maxBytes: 1024,
				optimizeImages: false,
			}),
		)
	})
})
