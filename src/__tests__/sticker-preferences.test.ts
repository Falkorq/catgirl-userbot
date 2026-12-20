import assert from "node:assert/strict"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, type TestContext } from "node:test"
import bigInt from "big-integer"
import { Api } from "telegram"
import { openStickerPreferences, type StickerPreferenceScope } from "../sticker-preferences.js"

const scope: StickerPreferenceScope = { chatId: "7", senderId: "7" }

async function fixture(t: TestContext) {
	const workspaceDir = await mkdtemp(join(tmpdir(), "yuki-sticker-preferences-"))
	t.after(() => rm(workspaceDir, { recursive: true, force: true }))
	return { workspaceDir, accountId: "account" }
}

it("keeps frequent sticker document IDs per person and survives a restart", async (t) => {
	const options = await fixture(t)
	let at = 1_000
	const first = await openStickerPreferences({ ...options, now: () => at })
	first.observe(scope, "101", "laugh", at)
	at += 100
	first.observe(scope, "101", "laugh", at)
	first.observe(scope, "202", "sleep", at)
	await first.flush()
	assert.deepEqual(first.preferredIds(scope, "laugh"), ["101"])
	assert.deepEqual(first.preferredIds({ chatId: "-10042", senderId: "7" }, "laugh"), [])

	const second = await openStickerPreferences({ ...options, now: () => at })
	assert.deepEqual(second.preferredIds(scope, "laugh"), ["101"])
	assert.deepEqual(second.preferredIds(scope, "sleep"), [])
})

it("expires old preferences and bounds each contact", async (t) => {
	const options = await fixture(t)
	let at = 10_000
	const store = await openStickerPreferences({ ...options, now: () => at })
	for (let i = 0; i < 20; i++) {
		store.observe(scope, String(i + 1), "laugh", at)
		store.observe(scope, String(i + 1), "laugh", at + 1)
	}
	assert.equal(store.contacts(at)[0]?.stickers.length, 12)
	at += 91 * 86_400_000
	assert.deepEqual(store.preferredIds(scope, "laugh"), [])
	await store.flush()
	assert.doesNotMatch(
		await readFile(join(options.workspaceDir, ".yuki", "stickers", ""), "utf8").catch(() => ""),
		/secret/u,
	)
})

const stamp = Date.UTC(2026, 11, 18)
function incoming(id: number, extras: Record<string, unknown> = {}): Api.Message {
	return {
		id,
		chatId: "7",
		senderId: "7",
		date: stamp / 1000 - 300 + id,
		message: "",
		media: new Api.MessageMediaDocument({
			document: new Api.Document({
				id: bigInt(777),
				mimeType: "image/webp",
				fileReference: Buffer.from("do not retain"),
				attributes: [new Api.DocumentAttributeSticker({ alt: "😂" } as never)],
			} as never),
		}),
		...extras,
	} as unknown as Api.Message
}
const allowed = ({ senderId }: StickerPreferenceScope) => senderId === "7"
const baseImport = { allowed, signal: new AbortController().signal }

it("imports recent permitted sticker IDs once, merges live overlap and stores no historical texts or files", async (t) => {
	const opts = { ...(await fixture(t)), now: () => stamp }
	const s = await openStickerPreferences(opts)
	s.observe(scope, "777", "laugh", stamp - 293000, 7)
	const observed: number[] = []
	const result = await s.backfill("7", {
		...baseImport,
		onExchange: (q) => observed.push(q.messageId!),
		page: async () => [
			incoming(10, { out: true, message: "old claim", media: undefined }),
			incoming(9, { message: "private phrase", media: undefined }),
			incoming(8, { viaBotId: bigInt(10) }),
			incoming(7),
			incoming(6),
			incoming(6),
			incoming(5, { senderId: "8" }),
			incoming(4, { out: true }),
			incoming(3, { fwdFrom: {} }),
			incoming(2, { date: stamp / 1000 - 31 * 86400 }),
		],
	})
	assert.equal(result, 1)
	assert.deepEqual(observed, [9])
	assert.equal(s.contacts()[0].stickers[0].count, 2)
	assert.deepEqual(s.preferredIds(scope, "laugh"), ["777"])
	const restored = await openStickerPreferences(opts)
	assert.equal(
		await restored.backfill("7", {
			...baseImport,
			page: async () => assert.fail("no second scan"),
		}),
		0,
	)
	assert.equal(restored.observe(scope, "777", "laugh", stamp, 7), false)
	const path = join(opts.workspaceDir, ".yuki", "stickers")
	const file = await readFile(join(path, (await readdir(path))[0]), "utf8")
	assert.doesNotMatch(file, /private phrase|old claim|do not retain|fileReference|image\/webp/u)
})

it("stops historical preferences at a withdrawal and never resurrects them after restart", async (t) => {
	const opts = { ...(await fixture(t)), now: () => stamp }
	const s = await openStickerPreferences(opts)
	await s.backfill("7", {
		...baseImport,
		page: async () => [
			incoming(6),
			incoming(5, { message: "забудь", media: undefined }),
			incoming(4),
			incoming(3),
		],
	})
	assert.equal(s.contacts()[0].stickers[0].count, 1)
	s.forget(scope)
	await s.flush()
	assert.deepEqual((await openStickerPreferences(opts)).contacts(), [])
})

it("rejects a wrong peer, retries a failed room, and stops after eight bounded pages", async (t) => {
	const s = await openStickerPreferences({ ...(await fixture(t)), now: () => stamp })
	await assert.rejects(
		s.backfill("7", {
			...baseImport,
			page: async () => [incoming(5), incoming(4, { chatId: "8" })],
		}),
	)
	assert.deepEqual(s.contacts(), [])
	await assert.rejects(
		s.backfill("7", {
			...baseImport,
			page: async () => {
				throw Error("offline")
			},
		}),
	)
	let reads = 0
	await s.backfill("7", {
		...baseImport,
		page: async (offset, limit) => {
			assert.equal(limit, 100)
			reads++
			return Array.from({ length: 100 }, (_, i) =>
				incoming((offset || 1001) - 1 - i, { date: stamp / 1000 - 1000 }),
			)
		},
	})
	assert.equal(reads, 8)
	assert.equal(s.contacts()[0].stickers[0].count, 100)
})

it("requires a real outgoing reply to link a group topic, and skips other members and opted out contacts", async (t) => {
	const s = await openStickerPreferences({ ...(await fixture(t)), now: () => stamp })
	const observed: number[] = []
	const m = (n: number, opts = {}) => incoming(n, { chatId: "-42", ...opts })
	await s.backfill("-42", {
		...baseImport,
		onExchange: (q) => observed.push(q.messageId!),
		page: async () => [
			m(19, { out: true, message: "ответ", replyTo: { replyToMsgId: 15 } }),
			m(18, { senderId: "8" }),
			m(17, { senderId: "8" }),
			m(16, { message: "не мне", media: undefined }),
			m(15, { message: "твоя любимая игра", media: undefined }),
			m(14, { message: "не запоминай", media: undefined }),
			m(13),
			m(12),
		],
	})
	assert.deepEqual(s.contacts(), [])
	assert.deepEqual(observed, [])
})

it("checks parent and answer across pages, ignoring service entries, quoted strangers and unrelated parents", async (t) => {
	const s = await openStickerPreferences({ ...(await fixture(t)), now: () => stamp })
	const seen: number[] = []
	const m = (id: number, patch = {}) =>
		incoming(id, { chatId: "-42", media: undefined, message: "тема", ...patch })
	const reply = (id: number, to: number, out = false) =>
		m(id, { out, replyTo: { replyToMsgId: to } })
	await s.backfill("-42", {
		...baseImport,
		page: async (offset) => {
			if (offset) return [m(10, { out: true }), m(9, { senderId: "8" })]
			return [
				reply(150, 149, true),
				reply(149, 10),
				reply(148, 147, true),
				reply(147, 9),
				reply(146, 145, true),
				reply(145, 8),
				new Api.MessageService({ id: 144 } as never) as unknown as Api.Message,
				...Array.from({ length: 93 }, (_, i) => m(143 - i, { senderId: "8" })),
			]
		},
		onExchange: (q) => {
			assert.equal(q.isReplyToSelf, true)
			seen.push(q.messageId!)
		},
	})
	assert.deepEqual(seen, [149])
})

it("a service notification cannot link two adjacent private messages", async (t) => {
	const s = await openStickerPreferences({ ...(await fixture(t)), now: () => stamp })
	await s.backfill("7", {
		...baseImport,
		page: async () => [
			incoming(12, { out: true, message: "ответ", media: undefined }),
			new Api.MessageService({ id: 11 } as never) as unknown as Api.Message,
			incoming(10, { message: "прошлая тема", media: undefined }),
		],
		onExchange: () => assert.fail("not an adjacent reply"),
	})
})

it("remembers Yuki's most recent checked drawing per mood across restarts without sharing contacts", async (t) => {
	const options = await fixture(t)
	let at = 1000
	const open = () => openStickerPreferences({ ...options, now: () => at })
	const a = await open()
	a.noteDrawing("5474483311118135349")
	a.noteDrawing("unknown")
	await a.flush()
	const b = await open()
	assert.equal(b.lastDrawing("play"), "5474483311118135349")
	assert.equal(b.lastDrawing("cheer"), undefined)
	assert.deepEqual(b.contacts(at), [])
	at += 86400000
	assert.equal(b.lastDrawing("play"), undefined)
})
