import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { Api } from "telegram"

import { chatIdVariants } from "../config.js"
import {
	cacheMessagePeer,
	PeerCacheStore,
	peerKeyCandidates,
	selectMessagePeer,
} from "../peer-cache.js"

function groupMessage(overrides: Record<string, unknown>): Api.Message {
	return {
		peerId: new Api.PeerChat({ chatId: 42 }),
		...overrides,
	} as unknown as Api.Message
}

describe("group id normalization", () => {
	it("maps raw, -id and -100 ids to the same variants", () => {
		const variants = new Set(chatIdVariants("-1001234567890"))
		assert.equal(variants.has("-1001234567890"), true)
		assert.equal(variants.has("1234567890"), true)
		assert.equal(variants.has("-1234567890"), true)
	})

	it("generates numeric resolution candidates", () => {
		const candidates = peerKeyCandidates("-1001234567890")
		assert.equal(candidates.includes("-1001234567890"), true)
		assert.equal(candidates.includes("-1234567890"), true)
		assert.equal(candidates.includes("1234567890"), false)
		assert.equal(candidates.includes(-1001234567890), true)
	})
})

describe("per-account peer cache", () => {
	it("never shares access hashes between accounts", () => {
		const store = new PeerCacheStore()
		const accountA = new Api.InputPeerUser({ userId: 1, accessHash: 111 })
		const accountB = new Api.InputPeerUser({ userId: 1, accessHash: 222 })

		store.setForChat("a", "1", accountA)
		store.setForChat("b", "1", accountB)

		assert.equal(store.get("a", "1"), accountA)
		assert.equal(store.get("b", "1"), accountB)
	})
})

describe("group peer routing", () => {
	it("caches the group inputChat, not the sender", () => {
		const inputChat = new Api.InputPeerChat({ chatId: 42 })
		const message = groupMessage({ inputChat })
		assert.equal(selectMessagePeer(message), inputChat)
	})

	it("does not cache a sender user for a group message", () => {
		const sender = new Api.User({ id: 7, accessHash: 777 })
		const message = groupMessage({ sender })
		assert.equal(selectMessagePeer(message), undefined)
	})

	it("caches group variants from a group message", () => {
		const store = new PeerCacheStore()
		const inputChat = new Api.InputPeerChat({ chatId: 42 })
		const message = groupMessage({ inputChat })
		const peer = selectMessagePeer(message)
		assert.ok(peer)
		store.setForChat("account", "-10042", peer)
		assert.equal(store.get("account", "-42"), peer)
		assert.equal(store.get("account", "-10042"), peer)
		assert.equal(store.get("account", "42"), undefined)
	})

	it("cacheMessagePeer uses the current account cache", () => {
		const inputChat = new Api.InputPeerChat({ chatId: 43 })
		const message = groupMessage({ inputChat })
		assert.equal(cacheMessagePeer("cache-test-account", "-10043", message), true)
	})
})
