import assert from "node:assert/strict"
import { describe, it } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"

import {
	installedStickerCatalog,
	invalidateStickerCache,
	listStickerEmoji,
	pickInstalledStickerForRequest,
	selectInstalledSticker,
} from "../actions.js"

const accessHash = bigInt(567)
const reference = new Api.InputStickerSetID({ id: bigInt.one, accessHash })
const pack = (id: number, extra: object = {}) => ({
	id: bigInt(id),
	accessHash,
	title: "pack",
	count: 1,
	...extra,
})
function doc(n: number, alt = "😸", extra: object = {}) {
	return new Api.Document({
		id: bigInt(n),
		accessHash,
		fileReference: Buffer.from([1]),
		date: 1,
		size: bigInt.one,
		dcId: 1,
		mimeType: "image/webp",
		attributes: [new Api.DocumentAttributeSticker({ alt, stickerset: reference })],
		...extra,
	})
}
function mock(sets: unknown[], load: (id: string) => unknown) {
	const requested: string[] = []
	const other: string[] = []
	const client = {
		invoke: async (rpc: unknown) => {
			if (rpc instanceof Api.messages.GetAllStickers) {
				requested.push("installed")
				return { sets }
			}
			if (
				rpc instanceof Api.messages.GetStickerSet &&
				rpc.stickerset instanceof Api.InputStickerSetID
			) {
				const id = String(rpc.stickerset.id)
				requested.push(id)
				return load(id)
			}
			other.push("unexpected request")
			throw new Error("unexpected provider call")
		},
		downloadMedia: async () => other.push("download"),
		sendFile: async () => other.push("send"),
	} as unknown as TelegramClient
	return { client, requested, other }
}

describe("installed sticker metadata", () => {
	it("indexes multiple emoji and per-document keywords without fetching or sending media", async () => {
		const premium = doc(10, "😺", {
			mimeType: "application/x-tgsticker",
			videoThumbs: [new Api.VideoSize({ type: "f", w: 512, h: 512, size: 1 })],
		})
		const { client, requested, other } = mock([pack(1)], () => ({
			set: pack(1),
			documents: [premium, doc(11, ""), doc(12, "👩‍💻")],
			packs: [
				new Api.StickerPack({ emoticon: "❤️", documents: [bigInt(10), bigInt(999)] }),
				new Api.StickerPack({ emoticon: "💛", documents: [bigInt(11), bigInt(10)] }),
				new Api.StickerPack({ emoticon: "❤😹", documents: [bigInt(10)] }),
				new Api.StickerPack({ emoticon: "ignored", documents: [bigInt(10)] }),
			],
			keywords: [
				new Api.StickerKeyword({
					documentId: bigInt(10),
					keyword: [
						" Привет ",
						"привет",
						"Happy cat",
						"мяу",
						"https://example.org",
						"@channel",
						"длинная фраза в четыре слова",
						"a".repeat(64),
					],
				}),
				new Api.StickerKeyword({ documentId: bigInt(999), keyword: ["неизвестный"] }),
			],
		}))
		const account = "cat-metadata"
		const stickers = await installedStickerCatalog(client, account)
		assert.equal(stickers.length, 3)
		assert.equal(stickers[0].document, premium)
		const effect = stickers[0].document.videoThumbs?.[0]
		assert.ok(effect instanceof Api.VideoSize && effect.type === "f")
		assert.equal(stickers[0].emoji, "😺")
		assert.deepEqual(stickers[0].aliases, ["❤", "💛", "😹"])
		assert.deepEqual(stickers[0].keywords, ["привет", "happy cat", "мяу"])
		assert.deepEqual(stickers[1].keywords, [])
		assert.equal(stickers[1].emoji, "💛")
		assert.equal(stickers[2].emoji, "👩‍💻")
		assert.deepEqual(await listStickerEmoji(client, account), ["😺", "❤", "💛", "😹", "👩‍💻"])
		const hit = await pickInstalledStickerForRequest(client, account, "❤️")
		assert.equal(hit?.matchedEmoji, true)
		assert.equal(hit?.usedFallback, false)
		assert.equal(hit?.sticker.document, premium)
		assert.equal(
			selectInstalledSticker(stickers, {
				emoji: "💛",
				recentIds: new Set(["10"]),
			})?.sticker.document.id.toString(),
			"11",
		)
		assert.equal(selectInstalledSticker(stickers, { emoji: "😡" }), undefined)
		assert.deepEqual(requested, ["installed", "1"])
		assert.deepEqual(other, [])
	})

	it("rejects archived sets, masks, emoji sets, empty or incompatible documents and foreign set IDs", async () => {
		const sticker = new Api.DocumentAttributeSticker({ alt: "😺", stickerset: reference })
		const mask = new Api.DocumentAttributeSticker({ alt: "😸", stickerset: reference, mask: true })
		const custom = new Api.DocumentAttributeCustomEmoji({ alt: "😸", stickerset: reference })
		const { client, requested } = mock(
			[
				pack(2, { masks: true }),
				pack(3, { emojis: true }),
				pack(4, { archived: true }),
				pack(5, { count: 0 }),
				pack(6),
				pack(7),
				pack(8),
				pack(1),
				pack(1),
			],
			(id) => {
				if (id === "6") throw new Error("STICKERSET_INVALID")
				if (id === "7") return { set: pack(1), documents: [doc(37)] }
				if (id === "8") return { set: pack(8, { archived: true }), documents: [doc(38)] }
				return {
					set: pack(1),
					documents: [
						new Api.DocumentEmpty({ id: bigInt(9) }),
						doc(10, "", { attributes: [mask] }),
						doc(11, "", { attributes: [sticker, custom] }),
						doc(12, "", { attributes: [] }),
						doc(13, "", { mimeType: "audio/ogg" }),
						doc(14, "", { fileReference: Buffer.alloc(0) }),
						doc(15, "", {
							attributes: [
								new Api.DocumentAttributeSticker({
									alt: "😺",
									stickerset: new Api.InputStickerSetID({ id: bigInt(2), accessHash }),
								}),
							],
						}),
						doc(16, "😹", { mimeType: "video/webm" }),
						doc(16),
						doc(17),
					],
				}
			},
		)
		const list = await installedStickerCatalog(client, "cat-filter")
		assert.deepEqual(
			list.map((x) => String(x.document.id)),
			["16", "17"],
		)
		assert.equal(list[0].emoji, "😹")
		assert.deepEqual(requested, ["installed", "6", "7", "8", "1"])
	})

	it("coalesces concurrent requests, isolates accounts and discards an invalidated late result", async () => {
		const account = "cat-invalidation"
		const gate = Promise.withResolvers<unknown>()
		const old = mock([pack(1)], () => gate.promise)
		const fresh = mock([pack(1)], () => ({ documents: [doc(99)] }))
		const first = installedStickerCatalog(old.client, account)
		const second = installedStickerCatalog(old.client, account)
		await new Promise<void>((resolve) => setImmediate(resolve))
		assert.deepEqual(old.requested, ["installed", "1"])
		invalidateStickerCache(account)
		const now = await installedStickerCatalog(fresh.client, account)
		gate.resolve({ documents: [doc(10)] })
		assert.deepEqual(await Promise.all([first, second]), [[], []])
		assert.equal(await installedStickerCatalog(fresh.client, account), now)
		assert.deepEqual(fresh.requested, ["installed", "1"])
		const other = await installedStickerCatalog(old.client, "cat-different")
		assert.equal(String(other[0].document.id), "10")
		assert.equal(String(now[0].document.id), "99")
	})

	it("bounds request volume and stops fetching on flood limits", async () => {
		const sets = Array.from({ length: 120 }, (_, i) => pack(i + 1))
		const normal = mock(sets, () => ({ documents: [] }))
		await installedStickerCatalog(normal.client, "cat-cap")
		assert.equal(normal.requested.length, 25)
		const throttled = mock(sets, () => {
			throw new Error("FLOOD_WAIT_37")
		})
		await installedStickerCatalog(throttled.client, "cat-flood")
		await installedStickerCatalog(throttled.client, "cat-flood")
		assert.deepEqual(throttled.requested, ["installed", "1"])
	})

	it("times out a stalled metadata request and uses a short negative cache", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 })
		const { client, requested } = mock([pack(1), pack(2)], () => new Promise(() => {}))
		const lookup = installedStickerCatalog(client, "cat-timeout")
		await new Promise<void>((resolve) => setImmediate(resolve))
		t.mock.timers.tick(6000)
		assert.deepEqual(await lookup, [])
		assert.deepEqual(await installedStickerCatalog(client, "cat-timeout"), [])
		assert.deepEqual(requested, ["installed", "1"])
		t.mock.timers.tick(60001)
		const recovery = mock([pack(1)], () => ({ documents: [doc(10)] }))
		assert.equal((await installedStickerCatalog(recovery.client, "cat-timeout")).length, 1)
		t.mock.timers.tick(15 * 60 * 1000)
		await installedStickerCatalog(recovery.client, "cat-timeout")
		assert.deepEqual(recovery.requested, ["installed", "1", "installed", "1"])
	})

	it("limits the per-document alias and keyword index even for duplicate rows", async () => {
		const { client } = mock([pack(1)], () => ({
			documents: [doc(10)],
			packs: Array.from({ length: 40 }, (_, i) => ({
				emoticon: String.fromCodePoint(0x1f600 + i),
				documents: [bigInt(10)],
			})),
			keywords: Array.from({ length: 48 }, (_, i) => ({
				documentId: bigInt(10),
				keyword: [`привет${i}`],
			})),
		}))
		const [row] = await installedStickerCatalog(client, "cat-tags")
		assert.equal(row.aliases?.length, 12)
		assert.equal(row.keywords?.length, 16)
	})
})
