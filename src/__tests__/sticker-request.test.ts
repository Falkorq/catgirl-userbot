import assert from "node:assert/strict"
import { it, type TestContext } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { invalidateStickerCache, sendStickerDocument } from "../actions.js"
import { selectStickerRequest } from "../sticker-request.js"

type SetDefinition = {
	title?: string
	setId?: string
	rows: { id: string; emoji: string }[]
	keywords?: { documentId: string; keyword: string[] }[]
	installed?: boolean
}

function fakeSetClient(t: TestContext, sets: Record<string, SetDefinition>) {
	const account = t.name
	t.after(() => invalidateStickerCache(account))
	const calls: string[] = []
	const client = {
		connected: true,
		invoke: async (req: unknown) => {
			if (req instanceof Api.messages.GetAllStickers) {
				return {
					sets: Object.entries(sets)
						.filter(([, def]) => def.installed !== false)
						.map(([shortName, def]) => ({
							id: bigInt(def.setId ?? "987654321"),
							accessHash: bigInt.one,
							title: def.title ?? shortName,
							shortName,
							count: def.rows.length,
						})),
				}
			}
			assert.ok(req instanceof Api.messages.GetStickerSet)
			assert.ok(req.stickerset instanceof Api.InputStickerSetShortName)
			const pack = req.stickerset.shortName
			const def = sets[pack]
			if (!def) throw new Error(`unexpected set ${pack}`)
			calls.push(pack)
			const setId = bigInt(def.setId ?? "987654321")
			const documents = def.rows.map(
				(row) =>
					new Api.Document({
						id: bigInt(row.id),
						mimeType: "image/webp",
						fileReference: Buffer.from([1]),
						size: bigInt(100),
						attributes: [
							new Api.DocumentAttributeSticker({
								alt: row.emoji,
								stickerset: new Api.InputStickerSetID({ id: setId, accessHash: bigInt.one }),
							}),
						],
					} as never),
			)
			return {
				set: {
					id: setId,
					title: def.title ?? pack,
					shortName: pack,
					archived: false,
					masks: false,
					emojis: false,
					channelEmojiStatus: false,
				},
				documents,
				packs: [],
				keywords: (def.keywords ?? []).map((item) => ({
					documentId: bigInt(item.documentId),
					keyword: item.keyword,
				})),
			}
		},
		sendFile: async () => ({ id: 1 }),
	} as unknown as TelegramClient
	return { client, account, calls }
}

it("matches keyword-less moods by emoji from an explicitly requested plain set", async (t) => {
	const pack = "plain_safe_pack"
	const { client, account, calls } = fakeSetClient(t, {
		[pack]: {
			title: "Plain safe pack",
			setId: "990001",
			rows: [
				{ id: "101", emoji: "🥺" },
				{ id: "102", emoji: "😐" },
				{ id: "103", emoji: "🙈" },
				{ id: "104", emoji: "👀" },
				{ id: "141", emoji: "👀" },
				{ id: "105", emoji: "👌" },
			],
		},
	})
	for (const [emoji, id] of [
		["🥺", "101"],
		["😐", "102"],
		["🙈", "103"],
		["👀", "104"],
		["👌", "105"],
	] as const) {
		const selected = await selectStickerRequest(client, account, { setName: pack, emoji }, () => 0)
		assert.equal(String(selected?.sticker.document.id), id, emoji)
		assert.equal(selected?.matchedEmoji, true, emoji)
		assert.equal(selected?.usedFallback, false, emoji)
	}
	const preferred = await selectStickerRequest(
		client,
		account,
		{ setName: pack, emoji: "👀", preferredIds: ["141"] },
		(n) => {
			assert.equal(n, 3)
			return 1
		},
	)
	assert.equal(String(preferred?.sticker.document.id), "141")
	assert.equal(preferred?.usedFallback, false)
	assert.ok(calls.length >= 1)
})

it("preserves index handling and refuses unsafe pack names and tags", async (t) => {
	const pack = "plain_safe_pack"
	const { client, account } = fakeSetClient(t, {
		[pack]: {
			title: "Plain safe pack",
			rows: [
				{ id: "101", emoji: "🥺" },
				{ id: "102", emoji: "😐" },
			],
		},
		unsafe_pack: {
			title: "Флирт и nsfw",
			rows: [{ id: "201", emoji: "🥺" }],
		},
		tagged_pack: {
			title: "Tagged pack",
			rows: [{ id: "301", emoji: "🥺" }],
			keywords: [{ documentId: "301", keyword: ["nsfw"] }],
		},
	})
	const indexed = await selectStickerRequest(
		client,
		account,
		{ setName: pack, index: 1, emoji: "🥺" },
		() => 0,
	)
	assert.equal(String(indexed?.sticker.document.id), "102")
	assert.equal(indexed?.matchedEmoji, true)
	await assert.rejects(
		selectStickerRequest(client, account, { setName: pack, index: 2, emoji: "🥺" }),
		/out of range/,
	)
	assert.equal(
		await selectStickerRequest(client, account, { setName: "unsafe_pack", emoji: "🥺" }),
		undefined,
	)
	assert.equal(
		await selectStickerRequest(client, account, { setName: "tagged_pack", emoji: "🥺" }),
		undefined,
	)
})

it("still refuses unreviewed stickers from the reviewed memes pack", async (t) => {
	const { client, account } = fakeSetClient(t, {
		Tjanka3_by_fStikBot: {
			title: "Tjanka3_by_fStikBot",
			setId: "7575727285366423545",
			rows: [
				{ id: "5319169536983856462", emoji: "😹" },
				{ id: "999000111", emoji: "🙈" },
			],
		},
	})
	assert.equal(
		await selectStickerRequest(client, account, { setName: "Tjanka3_by_fStikBot", emoji: "😹" }),
		undefined,
	)
	assert.equal(
		await selectStickerRequest(client, account, { setName: "Tjanka3_by_fStikBot", emoji: "🙈" }),
		undefined,
	)
})

it("restricts explicit public sets to installed or reviewed packs unless explicitly allowed", async (t) => {
	const { client, account, calls } = fakeSetClient(t, {
		public_pack: {
			title: "Public pack",
			rows: [{ id: "501", emoji: "🙂" }],
			installed: false,
		},
		installed_pack: {
			title: "Installed pack",
			rows: [{ id: "502", emoji: "🙂" }],
			installed: true,
		},
	})
	assert.equal(
		await selectStickerRequest(client, account, { setName: "public_pack", emoji: "🙂" }),
		undefined,
	)
	assert.deepEqual(calls, [])
	const installed = await selectStickerRequest(
		client,
		account,
		{ setName: "installed_pack", emoji: "🙂" },
		() => 0,
	)
	assert.equal(String(installed?.sticker.document.id), "502")
	assert.deepEqual(calls, ["installed_pack"])
	const ownerAsked = await selectStickerRequest(
		client,
		account,
		{ setName: "public_pack", emoji: "🙂", allowUnreviewedSet: true },
		() => 0,
	)
	assert.equal(String(ownerAsked?.sticker.document.id), "501")
	assert.deepEqual(calls, ["installed_pack", "public_pack"])
})

it("keeps recent constraints for a keyword-less mood on a reviewed set", async (t) => {
	const pack = "Vanillabyankhaubivaet_by_fStikBot"
	const { client, account } = fakeSetClient(t, {
		[pack]: {
			title: pack,
			setId: "4095707760082025849",
			rows: [
				{ id: "6006067135556620638", emoji: "😐" },
				{ id: "6007972069516514396", emoji: "😐" },
			],
		},
	})
	const first = await selectStickerRequest(client, account, { setName: pack, emoji: "😐" }, () => 0)
	assert.ok(first)
	await sendStickerDocument(client, "7", first.sticker)
	const second = await selectStickerRequest(
		client,
		account,
		{ setName: pack, emoji: "😐" },
		() => 0,
	)
	assert.ok(second)
	assert.notEqual(String(second.sticker.document.id), String(first.sticker.document.id))
})
