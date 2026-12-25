import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import { resolveConfig } from "../config.js"
import {
	appendModerationHistory,
	buildModerationSystemPromptNote,
	buildScopedActionCall,
	buildTemporaryRestrictSpec,
	buildTemporaryRestrictSpecSeconds,
	classifyProtectedTarget,
	clearWarn,
	createEmptyModerationStore,
	describeScopedModerationHelp,
	loadModerationStore,
	MODERATION_ALLOWED_ACTIONS,
	MODERATION_WARN_THRESHOLD,
	MODERATION_WARN_TTL_MS,
	markWarnMuted,
	normalizeModerationActionName,
	normalizeModerationStore,
	parseModerationTargetArgs,
	recordWarn,
	removeLatestWarn,
	resolveModerationScope,
	saveModerationStore,
	updateModerationStore,
} from "../moderation.js"

const GROUP_1 = "-1009000000001"
const GROUP_2 = "-1009000000002"

function testConfig(extra: Record<string, unknown> = {}) {
	return resolveConfig({
		groups: {
			[GROUP_1]: {
				enabled: true,
				requireMention: false,
				participation: "smart",
				allowFrom: ["*"],
			},
			[GROUP_2]: {
				enabled: true,
				requireMention: false,
				participation: "smart",
				allowFrom: ["*"],
			},
			"-100999": {
				enabled: true,
				moderation: false,
				allowFrom: ["*"],
			},
			"-100777": {
				enabled: true,
				allowFrom: ["42"],
			},
		},
		...extra,
	})
}

describe("scoped moderation tool context", () => {
	it("resolves non-full-access members in both moderation groups", () => {
		const config = testConfig()
		const authorized = new Set(["900001"])
		const scope1 = resolveModerationScope({
			ctx: {
				agentId: "userbot",
				sessionKey: `agent:userbot:telegram-userbot:group:${GROUP_1}`,
				requesterSenderId: "555",
				deliveryContext: { channel: "telegram-userbot", to: `group:${GROUP_1}` },
				nativeChannelId: GROUP_1,
				messageChannel: "telegram-userbot",
			},
			config,
			isAuthorizedSender: (sender) => authorized.has(sender),
		})
		assert.deepEqual(scope1, { chatId: GROUP_1, senderId: "555" })

		const scope2 = resolveModerationScope({
			ctx: {
				agentId: "userbot",
				requesterSenderId: "777",
				nativeChannelId: GROUP_2,
			},
			config,
			isAuthorizedSender: (sender) => authorized.has(sender),
		})
		assert.deepEqual(scope2, { chatId: GROUP_2, senderId: "777" })

		const scope3 = resolveModerationScope({
			ctx: {
				agentId: "userbot",
				sessionKey: `agent:userbot:telegram-userbot:group:${GROUP_2}`,
				requesterSenderId: "777",
			},
			config,
			isAuthorizedSender: (sender) => authorized.has(sender),
		})
		assert.deepEqual(scope3, { chatId: GROUP_2, senderId: "777" })
	})

	it("does not expose moderation scope to staff, other agents, DMs or disabled groups", () => {
		const config = testConfig()
		const authorized = new Set(["900001"])
		const base = {
			agentId: "userbot",
			requesterSenderId: "555",
			deliveryContext: { channel: "telegram-userbot", to: `group:${GROUP_1}` },
			messageChannel: "telegram-userbot",
		}
		const resolve = (overrides: Record<string, unknown>) =>
			resolveModerationScope({
				ctx: { ...base, ...overrides },
				config,
				isAuthorizedSender: (sender) => authorized.has(sender),
			})

		assert.equal(resolve({ requesterSenderId: "900001" }), null)
		assert.equal(resolve({ senderIsOwner: true }), null)
		assert.equal(resolve({ agentId: "main" }), null)
		assert.equal(
			resolve({ deliveryContext: { channel: "telegram-userbot", to: "user:555" } }),
			null,
		)
		assert.equal(
			resolve({ deliveryContext: { channel: "telegram", to: `group:${GROUP_1}` } }),
			null,
		)
		assert.equal(resolve({ messageChannel: "telegram" }), null)
		assert.equal(
			resolve({ deliveryContext: { channel: "telegram-userbot", to: "group:-100999" } }),
			null,
		)
		assert.equal(
			resolve({ deliveryContext: { channel: "telegram-userbot", to: "group:-100777" } }),
			null,
		)
		assert.deepEqual(
			resolve({
				deliveryContext: { channel: "telegram-userbot", to: "group:-100777" },
				requesterSenderId: "42",
			}),
			{
				chatId: "-100777",
				senderId: "42",
			},
		)
		assert.equal(
			resolve({
				deliveryContext: { channel: "telegram-userbot", to: `group:${GROUP_1}` },
				nativeChannelId: GROUP_2,
			}),
			null,
		)
		assert.equal(resolve({ requesterSenderId: "abc" }), null)
	})
})

describe("scoped moderation action validation", () => {
	const scope = { chatId: GROUP_1, senderId: "555" }

	it("locks warn/ban/kick to the current chat and triggering sender", () => {
		const warn = buildScopedActionCall({ action: "warn", args: {}, scope })
		assert.deepEqual(warn, { kind: "warn", chatId: GROUP_1, userId: "555" })

		const ban = buildScopedActionCall({
			action: "ban-user",
			args: { chatId: GROUP_1, userId: "555" },
			confirm: true,
			scope,
		})
		assert.deepEqual(ban, {
			kind: "mcp",
			action: "ban-user",
			mcpAction: "telegram-ban-user",
			args: { chatId: GROUP_1, userId: "555" },
			confirm: true,
		})

		const kickDefaults = buildScopedActionCall({
			action: "kick-user",
			args: { chat: `group:${GROUP_1}`, user_id: "555" },
			confirm: true,
			scope,
		})
		assert.equal(kickDefaults.kind, "mcp")
		assert.deepEqual(kickDefaults.kind === "mcp" ? kickDefaults.args : null, {
			chatId: GROUP_1,
			userId: "555",
		})

		assert.throws(
			() =>
				buildScopedActionCall({
					action: "ban-user",
					args: { userId: "777" },
					confirm: true,
					scope,
				}),
			/triggering sender/,
		)
		assert.throws(
			() =>
				buildScopedActionCall({
					action: "kick-user",
					args: { chatId: "-100999", userId: "555" },
					confirm: true,
					scope,
				}),
			/current chat/,
		)
		assert.throws(
			() => buildScopedActionCall({ action: "warn", args: { userId: "777" }, scope }),
			/triggering sender/,
		)
	})

	it("requires confirm=true for destructive scoped actions", () => {
		for (const action of ["ban-user", "kick-user", "delete-message"]) {
			assert.throws(
				() =>
					buildScopedActionCall({
						action,
						args: { messageIds: [10] },
						scope,
					}),
				/confirm=true/,
				action,
			)
		}
		assert.equal(buildScopedActionCall({ action: "get-my-role", args: {}, scope }).kind, "mcp")
	})

	it("restricts delete-message ids and refuses admin log on the scoped moderation route", () => {
		const del = buildScopedActionCall({
			action: "delete-message",
			args: { messageIds: [10, "11", 10] },
			confirm: true,
			scope,
		})
		assert.deepEqual(del.kind === "mcp" ? del.args : null, {
			chatId: GROUP_1,
			messageIds: [10, 11],
		})
		const single = buildScopedActionCall({
			action: "delete-message",
			args: { messageId: 12 },
			confirm: true,
			scope,
		})
		assert.deepEqual(single.kind === "mcp" ? single.args : null, {
			chatId: GROUP_1,
			messageIds: [12],
		})
		assert.throws(
			() => buildScopedActionCall({ action: "delete-message", args: {}, confirm: true, scope }),
			/messageIds/,
		)
		assert.throws(
			() =>
				buildScopedActionCall({
					action: "delete-message",
					args: { messageIds: Array.from({ length: 11 }, (_, index) => index + 1) },
					confirm: true,
					scope,
				}),
			/at most 10/,
		)

		const role = buildScopedActionCall({ action: "get-my-role", args: {}, scope })
		assert.deepEqual(role.kind === "mcp" ? role.args : null, { chatId: GROUP_1 })
		assert.throws(
			() =>
				buildScopedActionCall({
					action: "get-my-role",
					args: { chatId: "-100999" },
					scope,
				}),
			/current chat/,
		)

		for (const action of ["get-admin-log", "telegram-get-admin-log"]) {
			assert.throws(
				() => buildScopedActionCall({ action, args: { limit: 20 }, scope }),
				/not available in group moderation mode/,
				action,
			)
			assert.equal(
				(MODERATION_ALLOWED_ACTIONS as readonly string[]).includes(action),
				false,
				action,
			)
		}
		assert.equal((MODERATION_ALLOWED_ACTIONS as readonly string[]).includes("get-my-role"), true)
	})

	it("blocks every non-moderation action in scoped mode", () => {
		for (const action of [
			"send-message",
			"read-messages",
			"search-global",
			"get-profile",
			"set-admin",
			"set-chat-permissions",
			"unban-user",
			"edit-group",
			"clear-warn",
			"clear-warn-user",
		]) {
			assert.throws(
				() => buildScopedActionCall({ action, args: {}, confirm: true, scope }),
				/not available in group moderation mode/,
				action,
			)
		}
	})
})

describe("protected moderation targets", () => {
	it("protects configured staff, self and Telegram admins without baked-in exceptions", () => {
		assert.equal(classifyProtectedTarget({ userId: "900001" }), null)
		assert.equal(classifyProtectedTarget({ userId: "900001", trustedIds: ["tg:900001"] }), "owner")
		assert.equal(classifyProtectedTarget({ userId: "111", trustedIds: ["111"] }), "owner")
		assert.equal(
			classifyProtectedTarget({ userId: "222", selfId: "222", isTelegramAdmin: true }),
			"self",
		)
		assert.equal(classifyProtectedTarget({ userId: "333", isTelegramAdmin: true }), "admin")
		assert.equal(
			classifyProtectedTarget({ userId: "444", trustedIds: ["111"], selfId: "222" }),
			null,
		)
	})
})

describe("moderation warn store and history", () => {
	it("escalates on the 3rd active warn and expires individual warns after 7 days", () => {
		const base = new Date("2026-12-01T00:00:00.000Z")
		assert.equal(MODERATION_WARN_THRESHOLD, 3)
		assert.equal(MODERATION_WARN_TTL_MS, 7 * 24 * 60 * 60 * 1000)
		let store = createEmptyModerationStore(base)
		const first = recordWarn(store, { chatId: GROUP_1, userId: "555", now: base })
		store = first.store
		assert.equal(first.count, 1)
		assert.equal(first.shouldEscalate, false)
		const second = recordWarn(store, {
			chatId: GROUP_1,
			userId: "555",
			now: new Date(base.getTime() + 24 * 3600 * 1000),
		})
		store = second.store
		assert.equal(second.count, 2)
		assert.equal(second.shouldEscalate, false)
		const thirdTime = new Date(base.getTime() + 2 * 24 * 3600 * 1000)
		const third = recordWarn(store, { chatId: GROUP_1, userId: "555", now: thirdTime })
		store = third.store
		assert.equal(third.count, 3)
		assert.equal(third.shouldEscalate, true)
		store = markWarnMuted(store, {
			chatId: GROUP_1,
			userId: "555",
			mutedUntil: new Date(thirdTime.getTime() + MODERATION_WARN_TTL_MS).toISOString(),
			now: thirdTime,
		})
		const fourth = recordWarn(store, {
			chatId: GROUP_1,
			userId: "555",
			now: new Date(thirdTime.getTime() + 24 * 3600 * 1000),
		})
		assert.equal(fourth.count, 4)
		assert.equal(fourth.shouldEscalate, false)
		assert.ok(fourth.record.mutedUntil)

		// At base + 8 days the first two warns (day 0, day 1) are expired; day 2 and day 8 remain active.
		const later = new Date(base.getTime() + 8 * 24 * 3600 * 1000)
		const fifth = recordWarn(store, { chatId: GROUP_1, userId: "555", now: later })
		assert.equal(fifth.count, 2)
		assert.equal(fifth.shouldEscalate, false)
	})

	it("removes one or all warnings and records history", () => {
		const now = new Date("2026-12-10T12:00:00.000Z")
		let store = createEmptyModerationStore(now)
		for (let index = 0; index < 3; index += 1) {
			store = recordWarn(store, {
				chatId: GROUP_1,
				userId: "555",
				now: new Date(now.getTime() + index * 1000),
			}).store
		}
		const removedOne = removeLatestWarn(store, { chatId: GROUP_1, userId: "555", now })
		assert.equal(removedOne.removed, true)
		assert.equal(removedOne.remaining, 2)
		const removedAgain = removeLatestWarn(removedOne.store, {
			chatId: GROUP_1,
			userId: "555",
			now,
		})
		assert.equal(removedAgain.remaining, 1)
		const cleared = clearWarn(removedAgain.store, { chatId: GROUP_1, userId: "555", now })
		assert.equal(cleared.removedCount, 1)
		assert.deepEqual(cleared.store.records, {})

		const withHistory = appendModerationHistory(
			cleared.store,
			{
				chatId: GROUP_1,
				actorId: "999",
				targetId: "555",
				action: "ban",
				durationSec: 7200,
				reason: "спам",
			},
			now,
		)
		assert.equal(withHistory.history.length, 1)
		assert.equal(withHistory.history[0]?.reason, "спам")
		assert.equal(withHistory.history[0]?.durationSec, 7200)
	})

	it("normalizes corrupt/legacy stores and prunes expired warns", () => {
		const now = new Date("2026-12-15T00:00:00.000Z")
		assert.deepEqual(normalizeModerationStore({ version: 99 }, now).records, {})
		const legacy = normalizeModerationStore(
			{
				version: 1,
				records: {
					old: {
						chatId: GROUP_1,
						userId: "555",
						count: 2,
						firstWarnedAt: "2026-12-14T00:00:00.000Z",
						lastWarnedAt: "2026-12-14T00:00:00.000Z",
						expiresAt: "2026-12-21T00:00:00.000Z",
					},
					expired: {
						chatId: GROUP_1,
						userId: "666",
						count: 2,
						lastWarnedAt: "2026-12-01T00:00:00.000Z",
					},
				},
			},
			now,
		)
		assert.equal(legacy.records[`${GROUP_1}:555`]?.count, 2)
		assert.equal(legacy.records[`${GROUP_1}:666`], undefined)
	})

	it("persists atomically and serializes concurrent updates", async () => {
		const dir = await mkdtemp(join(tmpdir(), "yuki-moderation-"))
		const path = join(dir, "moderation.json")
		const now = new Date("2026-12-15T10:00:00.000Z")
		const empty = await loadModerationStore(path, now)
		assert.deepEqual(empty.records, {})

		await Promise.all(
			Array.from({ length: 5 }, () =>
				updateModerationStore(path, now, (store) => {
					const result = recordWarn(store, { chatId: GROUP_1, userId: "555", now })
					return { store: result.store, result: result.count }
				}),
			),
		)
		const loaded = await loadModerationStore(path, now)
		assert.equal(loaded.records[`${GROUP_1}:555`]?.count, 5)
		const raw = await readFile(path, "utf8")
		assert.equal(JSON.parse(raw).version, 1)

		await writeFile(path, "{not-json", "utf8")
		const recovered = await loadModerationStore(path, now)
		assert.deepEqual(recovered.records, {})
		await saveModerationStore(path, createEmptyModerationStore(now))
		assert.deepEqual((await loadModerationStore(path, now)).records, {})
	})
})

describe("moderation restrict specs and help text", () => {
	it("builds read-only temporary mute specs with expiry", () => {
		const spec = buildTemporaryRestrictSpecSeconds(1_000_000, 7200)
		assert.equal(spec.untilDate, 1000 + 7200)
		assert.equal(spec.rights.sendMessages, true)
		assert.equal(spec.rights.sendMedia, true)
		assert.equal(spec.rights.sendStickers, true)
		assert.equal(spec.rights.sendGifs, true)
		assert.equal("viewMessages" in spec.rights, false)
		const permanent = buildTemporaryRestrictSpecSeconds(1_000_000, 0)
		assert.equal(permanent.untilDate, 0)
		const hoursSpec = buildTemporaryRestrictSpec(Date.UTC(2026, 11, 15, 12, 0, 0))
		assert.equal(
			hoursSpec.untilDate,
			Math.floor(Date.UTC(2026, 11, 15, 12, 0, 0) / 1000) + 7 * 24 * 3600,
		)
	})

	it("parses full-access moderation targets and rejects non-group/username targets", () => {
		assert.deepEqual(parseModerationTargetArgs({ chatId: `group:${GROUP_1}`, userId: 555 }), {
			chatId: GROUP_1,
			userId: "555",
		})
		assert.throws(() => parseModerationTargetArgs({ chatId: GROUP_1 }), /userId/)
		assert.throws(() => parseModerationTargetArgs({ chatId: "555", userId: "555" }), /group chatId/)
		assert.throws(
			() => parseModerationTargetArgs({ chatId: GROUP_1, userId: "@someone" }),
			/numeric Telegram userId/,
		)
	})

	it("normalizes custom action aliases", () => {
		assert.equal(normalizeModerationActionName("warn-user"), "warn")
		assert.equal(normalizeModerationActionName("telegram-warn"), "warn")
		assert.equal(normalizeModerationActionName("unwarn"), "clear-warn")
		assert.equal(normalizeModerationActionName("BAN-USER"), "ban-user")
		assert.equal(normalizeModerationActionName("mute_user"), "mute-user")
		assert.equal(normalizeModerationActionName("delete_message"), "delete-message")
		assert.equal(normalizeModerationActionName("timed_ban_user"), "timed-ban-user")
	})

	it("describes the scoped surface and injected group note", () => {
		const help = describeScopedModerationHelp()
		for (const action of ["warn", "ban-user", "kick-user", "delete-message", "get-my-role"]) {
			assert.ok(help.includes(action), action)
		}
		assert.doesNotMatch(help, /get-admin-log|admin log/u)
		assert.match(help, /confirm=true/)
		assert.match(help, /all trusted IDs/)
		assert.match(help, /Never say a warn\/ban\/kick\/mute succeeded/)
		assert.match(help, /manual review/)
		assert.doesNotMatch(help, /send-message|read-messages|set-admin/)
		const note = buildModerationSystemPromptNote({ chatId: GROUP_1, senderId: "555" })
		assert.match(note, new RegExp(GROUP_1))
		assert.match(note, /555/)
		assert.match(note, /confirm=true/)
		assert.match(note, /доверенных пользователей/)
		assert.match(note, /если вызов инструмента не прошёл/)
		assert.match(note, /ручная проверка/)
	})
})
