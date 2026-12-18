import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, type TestContext } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { resolveConfig } from "../config.js"
import { createTelegramUserbotTool } from "../index.js"
import { loadModerationStore, resolveModerationPaths } from "../moderation.js"
import { moderationTurn } from "../moderation-turn.js"
import type { CleanupResult } from "../spam-cleanup.js"

const room = "-10042001"
const otherRoom = "-10042002"
const accountId = "default"
const staff = "7"
const userId = "44"
const target = bigInt(userId)
const at = Math.floor(Date.now() / 1000)
const settings = { moderation: true, cleanSpamAfterBan: true, allowFrom: ["*"] }

async function testTool(t: TestContext) {
	const workspace = await mkdtemp(join(tmpdir(), "yuki-ban-hook-"))
	t.after(() => rm(workspace, { recursive: true, force: true }))
	const channel = {
		groups: { [room]: settings, [otherRoom]: settings },
		prioritySenders: { owner: staff },
	}
	const cfg = {
		agents: { entries: { userbot: { workspace } } },
		commands: { allowFrom: { "telegram-userbot": [staff] } },
		channels: { "telegram-userbot": channel },
	}
	const config = resolveConfig(channel)
	const paths = resolveModerationPaths(cfg as never)
	assert.equal(paths.workspaceDir, workspace)
	const writes: Api.ChatBannedRights[] = []
	const events: string[] = []
	const calls: Array<[string, boolean]> = []
	const state = { role: "member", failBan: false, failCleanup: false }
	const client = {
		getMe: async () => new Api.User({ id: bigInt(99), self: true }),
		getEntity: async (id: string) =>
			id === room
				? new Api.Channel({
						id: bigInt(42001),
						title: "fixture",
						megagroup: true,
						photo: new Api.ChatPhotoEmpty(),
						date: at,
					})
				: new Api.User({ id: id === "@ad_author" ? target : bigInt(id), accessHash: bigInt.one }),
		getInputEntity: async (id: string) =>
			new Api.InputPeerUser({ userId: bigInt(id), accessHash: bigInt.one }),
		invoke: async (rpc: unknown) => {
			if (rpc instanceof Api.channels.GetParticipant) {
				if (rpc.participant instanceof Api.InputPeerSelf)
					return {
						participant: new Api.ChannelParticipantCreator({
							userId: bigInt(99),
							adminRights: new Api.ChatAdminRights({ banUsers: true }),
						}),
					}
				assert.ok(rpc.participant instanceof Api.InputPeerUser)
				const id = rpc.participant.userId
				if (state.role === "restricted" || state.role === "banned") {
					return {
						participant: new Api.ChannelParticipantBanned({
							peer: new Api.PeerUser({ userId: id }),
							date: at,
							kickedBy: bigInt.one,
							bannedRights: new Api.ChatBannedRights({
								viewMessages: state.role === "banned",
								sendMessages: true,
								untilDate: 0,
							}),
						}),
					}
				}
				return { participant: new Api.ChannelParticipant({ userId: id, date: at }) }
			}
			assert.ok(rpc instanceof Api.channels.EditBanned)
			assert.ok(rpc.participant instanceof Api.InputUser)
			assert.ok(rpc.participant.userId.equals(target))
			writes.push(rpc.bannedRights)
			if (state.failBan) throw Error("temporary RPC failure")
			events.push("telegram")
			return {}
		},
	} as unknown as TelegramClient
	const tool = createTelegramUserbotTool(
		{
			cfg: cfg as never,
			accountId,
			context: {
				requesterSenderId: staff,
				sessionKey: `agent:userbot:telegram-userbot:group:${room}`,
			},
		},
		async ({ run }) => run(client, { accountId, enabled: true, configured: true, config }, config),
	)
	const turn = {
		accountId,
		chatId: room,
		senderId: staff,
		disabled: false,
		afterBan: async (id: string, fresh: boolean): Promise<CleanupResult> => {
			await new Promise<void>((resolve) => setImmediate(resolve))
			events.push("afterBan")
			calls.push([id, fresh])
			if (state.failCleanup) throw Error("delete check timed out")
			return { status: "banned", deleted: 3, failed: false }
		},
	}
	const execute = (action: string, overrides: Partial<typeof turn> = {}, user = userId) =>
		moderationTurn.run({ ...turn, ...overrides }, () =>
			tool.execute("fixture", {
				action,
				params: {
					userId: user,
					chatId: room,
					...(action === "unmute-user" ? {} : { duration: "2h" }),
				},
				confirm: true,
			}),
		)
	const permanent = () =>
		moderationTurn.run(turn, () =>
			tool.execute("fixture", {
				action: "ban-user",
				params: { userId: "@ad_author", chatId: room },
				confirm: true,
			}),
		)
	return { calls, events, writes, state, execute, paths, permanent }
}

it("uses the verified numeric author for a permanent username ban and distinguishes an existing ban", async (t) => {
	const { calls, events, writes, permanent, state } = await testTool(t)
	state.failBan = true
	await assert.rejects(permanent(), /temporary RPC failure/)
	assert.deepEqual(calls, [])
	state.failBan = false
	const first = await permanent()
	assert.deepEqual(first.details.spamCleanup, { status: "banned", deleted: 3, failed: false })
	state.role = "banned"
	assert.equal((await permanent()).details.alreadyBanned, true)
	assert.deepEqual(events, ["telegram", "afterBan", "afterBan"])
	assert.deepEqual(calls, [
		[userId, true],
		[userId, false],
	])
	assert.equal(writes.length, 2, "one rejected attempt and one successful ban")
})

for (const action of ["timed-ban-user", "ban-user"]) {
	it(`awaits cleanup after a successful ${action} with duration, without requiring a second message`, async (t) => {
		const { calls, writes, events, execute, paths } = await testTool(t)
		const result = await execute(action)
		assert.deepEqual(events, ["telegram", "afterBan"])
		assert.deepEqual(calls, [[userId, true]])
		assert.equal(writes.length, 1)
		assert.equal(writes[0].viewMessages, true)
		assert.ok(
			writes[0].untilDate >= at + 7200 &&
				writes[0].untilDate <= Math.floor(Date.now() / 1000) + 7200,
		)
		assert.equal(result.details.action, "ban")
		assert.equal(result.details.durationSec, 7200)
		assert.deepEqual(result.details.spamCleanup, { status: "banned", deleted: 3, failed: false })
		const history = (await loadModerationStore(paths.statePath, new Date())).history
		assert.deepEqual(
			history.map((row) => [row.chatId, row.actorId, row.targetId, row.action]),
			[[room, staff, userId, "ban"]],
		)
	})
}
it("does not treat mute or unmute as a ban", async (t) => {
	const { state, execute, calls, writes } = await testTool(t)
	await execute("mute-user")
	state.role = "restricted"
	await execute("unmute-user")
	assert.equal(writes.length, 2)
	assert.equal(writes[0].sendMessages, true)
	assert.ok(writes.every((rights) => !rights.viewMessages))
	assert.deepEqual(calls, [])
})
it("does not clean up on rejected, protected or unsuccessful temporary sanctions", async (t) => {
	const { state, execute, calls, writes } = await testTool(t)
	await assert.rejects(execute("timed-ban-user", { disabled: true }), /disabled/)
	await assert.rejects(execute("timed-ban-user", {}, staff), /protected user/)
	await assert.rejects(execute("timed-ban-user", { chatId: otherRoom }), /current enabled group/)
	state.role = "restricted"
	await assert.rejects(execute("timed-ban-user"), /participant status/)
	assert.equal(writes.length, 0)
	state.role = "member"
	state.failBan = true
	await assert.rejects(execute("timed-ban-user"), /temporary RPC failure/)
	assert.equal(writes.length, 1)
	assert.deepEqual(calls, [])
})
it("never forwards cleanup to another account's live moderation turn", async (t) => {
	const { execute, calls } = await testTool(t)
	await execute("ban-user", { accountId: "other" })
	assert.deepEqual(calls, [])
})
it("rejects a temporary ban on an already banned person without replacement or deletion", async (t) => {
	const { state, execute, calls, writes } = await testTool(t)
	state.role = "banned"
	await assert.rejects(execute("timed-ban-user"), /participant status/)
	assert.deepEqual(writes, [])
	assert.deepEqual(calls, [])
})
it("keeps an accepted ban successful if post-ban cleanup fails", async (t) => {
	const { state, execute, calls, writes } = await testTool(t)
	state.failCleanup = true
	const result = await execute("timed-ban-user")
	assert.deepEqual(calls, [[userId, true]])
	assert.equal(result.details.action, "ban")
	assert.equal(result.details.spamCleanup, undefined)
	assert.ok(
		result.content.some(
			(item) => item.type === "text" && /подтвердить не удалось/iu.test(item.text),
		),
	)
	assert.equal(writes.length, 1)
})
it("still cleans up a confirmed ban if the moderation journal cannot be written", async (t) => {
	const { execute, paths, calls, writes } = await testTool(t)
	await writeFile(join(paths.workspaceDir, ".yuki"), "not a directory")
	const result = await execute("ban-user")
	assert.equal(result.details.recorded, false)
	assert.equal(writes.length, 1)
	assert.deepEqual(calls, [[userId, true]])
})
