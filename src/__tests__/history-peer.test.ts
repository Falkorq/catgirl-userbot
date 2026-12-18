import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"

import { peerCache, resolveHistoryPeer } from "../peer-cache.js"

it("resolves DM history by its exact user ID even if an alias points to a group", async () => {
	const id = bigInt(1234)
	const account = "history-dm"
	peerCache.setForChat(account, "-1234", new Api.InputPeerChat({ chatId: id }))
	const user = new Api.InputPeerUser({ userId: id, accessHash: bigInt(1) })
	const client = {
		getInputEntity: async (target: Api.TypePeer) => {
			assert.ok(target instanceof Api.PeerUser)
			assert.equal(String(target.userId), "1234")
			return user
		},
	} as unknown as TelegramClient
	assert.equal(await resolveHistoryPeer(client, account, "1234"), user)
	assert.ok(peerCache.get(account, "-1234") instanceof Api.InputPeerChat)
	peerCache.clear(account)
})

it("never falls back to a basic chat for an unavailable supergroup", async () => {
	const account = "history-group"
	const client = {
		getInputEntity: async (target: Api.TypePeer) => {
			assert.ok(target instanceof Api.PeerChannel)
			assert.equal(String(target.channelId), "1234")
			return new Api.InputPeerChat({ chatId: bigInt(1234) })
		},
	} as unknown as TelegramClient
	await assert.rejects(resolveHistoryPeer(client, account, "-1001234"), /mismatch/)
	assert.equal(peerCache.get(account, "-1001234"), undefined)
	peerCache.clear(account)
})
