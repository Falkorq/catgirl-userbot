import assert from "node:assert/strict"
import { it, type TestContext } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { invalidateStickerCache } from "../actions.js"
import { createDeclineReplies } from "../decline-reply.js"
import { peerCache } from "../peer-cache.js"
import { drawings } from "../sticker-drawings.js"

function setup(t: TestContext) {
	const accountId = t.name
	const input = new Api.InputPeerChannel({ channelId: bigInt(777), accessHash: bigInt.one })
	const events: string[] = []
	const state = { now: 0, allowed: true, fail: "", missing: false }
	const client = {
		getInputEntity: async () => input,
		invoke: async (request: Api.messages.GetStickerSet) => {
			assert.ok(request.stickerset instanceof Api.InputStickerSetShortName)
			const pack = request.stickerset.shortName
			const items = drawings.filter((d) => d.pack === pack)
			events.push("read")
			return {
				set: { id: bigInt(items[0].setId), title: pack, shortName: pack },
				documents: state.missing
					? []
					: items.map(
							(d) =>
								new Api.Document({
									id: bigInt(d.id),
									fileReference: Buffer.from([1]),
									mimeType: "image/webp",
									attributes: [
										new Api.DocumentAttributeSticker({
											alt: "😐",
											stickerset: new Api.InputStickerSetID({
												id: bigInt(d.setId),
												accessHash: bigInt.one,
											}),
										}),
									],
								} as never),
						),
			}
		},
		sendFile: async (
			peer: unknown,
			opts: { file: Api.Document; replyTo: number; topMsgId: number },
		) => {
			assert.equal(peer, input)
			assert.equal(opts.replyTo, 27)
			assert.equal(opts.topMsgId, 11)
			assert.ok(drawings.some((d) => d.id === String(opts.file.id) && d.mood === "deadpan"))
			events.push(String(opts.file.id))
			if (state.fail) {
				const error = state.fail
				state.fail = ""
				throw Error(error)
			}
			return { id: 29 }
		},
	} as unknown as TelegramClient
	const controller = new AbortController()
	const p = {
		client,
		accountId,
		chatId: "-100777",
		senderId: "17",
		threadId: 11,
		messageId: 27,
		signal: controller.signal,
		current: () => state.allowed,
		sendText: async (text: string) => {
			events.push(text)
			return "28"
		},
	}
	const run = createDeclineReplies(() => state.now, 0)
	t.after(() => {
		controller.abort()
		peerCache.clear(accountId)
		invalidateStickerCache(accountId)
	})
	return { p, run, events, state, controller }
}
it("sends a single text then one reviewed sticker in the original topic even for concurrent duplicates", async (t) => {
	const { p, run, events, state } = setup(t)
	const [first, second] = await Promise.all([run(p), run(p)])
	assert.ok(first?.stickerId)
	assert.equal(second, undefined)
	assert.deepEqual(events, ["не", "read", first.stickerId])
	for (let i = 0; i < 5; i++) {
		state.now += 31000
		assert.ok((await run(p))?.stickerId)
	}
	assert.equal(events.filter((x) => x === "не").length, 6)
	assert.equal(events.filter((x) => /^\d+$/u.test(x)).length, 6)
})
it("does not resend after an ambiguous Telegram failure and retains the delivered refusal", async (t) => {
	const { p, run, events, state } = setup(t)
	state.fail = "network connection lost"
	assert.deepEqual(await run(p), { receipt: "28", unknown: true })
	assert.equal(await run(p), undefined)
	assert.equal(events.length, 3)
})
it("refreshes only the rejected sticker reference and never repeats the text", async (t) => {
	const { p, run, events, state } = setup(t)
	state.fail = "FILE_REFERENCE_EXPIRED"
	const result = await run(p)
	assert.ok(result?.stickerId)
	assert.deepEqual(events, ["не", "read", result.stickerId, "read", result.stickerId])
})
it("never substitutes a random sticker when the pack is unavailable", async (t) => {
	const { p, run, events, state } = setup(t)
	state.missing = true
	assert.deepEqual(await run(p), { receipt: "28" })
	assert.deepEqual(events, ["не", "read"])
})
it("stops on revocation, unconfirmed text or shutdown without guessing a destination", async (t) => {
	const { p, run, events, state, controller } = setup(t)
	state.allowed = false
	assert.equal(await run(p), undefined)
	state.allowed = true
	assert.equal(await run({ ...p, sendText: async () => "noop" }), undefined)
	state.now += 31000
	assert.deepEqual(
		await run({
			...p,
			sendText: async () => {
				state.allowed = false
				return "28"
			},
		}),
		{ receipt: "28" },
	)
	controller.abort()
	state.allowed = true
	state.now += 31000
	assert.equal(await run(p), undefined)
	assert.deepEqual(events, [])
})
