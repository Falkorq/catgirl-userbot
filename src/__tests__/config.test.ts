import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
	getGroupConfig,
	isChatAllowed,
	isCommandAuthorized,
	isDmAllowed,
	isGroupChatAllowed,
	isGroupSenderAllowed,
	resolveChatSystemPrompt,
	resolveConfig,
} from "../config.js"

const baseRaw = {
	apiId: 123,
	apiHash: "abc",
	sessionString: "test",
}

describe("config", () => {
	const baseConfig = resolveConfig(baseRaw)

	it("resolves safe defaults", () => {
		assert.deepEqual(baseConfig.allowFrom, [])
		assert.deepEqual(baseConfig.denyFrom, [])
		assert.equal(baseConfig.dmPolicy, "allowlist")
		assert.equal(baseConfig.groupPolicy, "allowlist")
		assert.equal(baseConfig.replyDelaySec, 2)
		assert.equal(baseConfig.inboundDebounceMs, 1200)
		assert.equal(baseConfig.keepVideoOriginals, false)
		assert.deepEqual(baseConfig.groups, {})
		assert.deepEqual(baseConfig.mentionPatterns, [])
	})

	it("keeps video originals only with explicit opt-in", () => {
		assert.equal(resolveConfig({ ...baseRaw, keepVideoOriginals: true }).keepVideoOriginals, true)
		assert.equal(resolveConfig({ ...baseRaw, keepVideoOriginals: "yes" }).keepVideoOriginals, false)
	})

	it("denies all chats by default", () => {
		assert.equal(isChatAllowed(baseConfig, "12345"), false)
		assert.equal(isDmAllowed(baseConfig, "12345"), false)
	})

	it("normalizes scalar allowFrom into a single allowed sender", () => {
		const config = resolveConfig({ ...baseRaw, allowFrom: 1234567890 })
		assert.deepEqual(config.allowFrom, ["1234567890"])
		assert.equal(isDmAllowed(config, "1234567890"), true)
		assert.equal(isDmAllowed(config, "99999"), false)
	})

	it("trims and de-duplicates array entries", () => {
		const config = resolveConfig({
			...baseRaw,
			allowFrom: [" 111 ", "111", 222, "", null],
		})
		assert.deepEqual(config.allowFrom, ["111", "222"])
	})

	it("reads legacy dm.allowFrom and dm.policy as fallback", () => {
		const config = resolveConfig({
			...baseRaw,
			dm: { policy: "allowlist", allowFrom: ["111"] },
		})
		assert.deepEqual(config.allowFrom, ["111"])
		assert.equal(isDmAllowed(config, "111"), true)
	})

	it("honors dmPolicy disabled and open", () => {
		const disabled = resolveConfig({ ...baseRaw, dmPolicy: "disabled", allowFrom: ["*"] })
		assert.equal(isDmAllowed(disabled, "111"), false)

		const openWithoutWildcard = resolveConfig({ ...baseRaw, dmPolicy: "open", allowFrom: ["111"] })
		assert.equal(isDmAllowed(openWithoutWildcard, "111"), false)

		const openWithWildcard = resolveConfig({ ...baseRaw, dmPolicy: "open", allowFrom: ["*"] })
		assert.equal(isDmAllowed(openWithWildcard, "222"), true)
	})

	it("denyFrom wildcard denies everything", () => {
		const config = resolveConfig({
			...baseRaw,
			allowFrom: ["*"],
			denyFrom: ["*"],
		})
		assert.equal(isDmAllowed(config, "111"), false)
		assert.equal(isGroupChatAllowed(config, "-100123"), false)
		assert.equal(isGroupSenderAllowed(config, "-100123", "111"), false)
	})

	it("denyFrom overrides allowFrom for a sender", () => {
		const config = resolveConfig({ ...baseRaw, allowFrom: ["111"], denyFrom: ["111"] })
		assert.equal(isDmAllowed(config, "111"), false)
	})

	it("uses allowlist when configured without a wildcard", () => {
		const config = resolveConfig({ ...baseRaw, allowFrom: ["111", "222"] })
		assert.equal(isDmAllowed(config, "111"), true)
		assert.equal(isDmAllowed(config, "333"), false)
	})

	it("defaults groups to requireMention and enabled", () => {
		const config = resolveConfig({ ...baseRaw, groups: { "123": {} } })
		assert.deepEqual(getGroupConfig(config, "123"), {
			requireMention: true,
			participation: "mention",
			participationChance: 0.3,
			participationCooldownMs: 45_000,
			participationThreshold: 0.55,
			enabled: true,
			allowFrom: undefined,
			ignoredUsers: undefined,
			autoMuteOnWarns: undefined,
			systemPrompt: undefined,
			mentionPatterns: undefined,
		})
		assert.equal(getGroupConfig(config, "999").requireMention, true)
	})

	it("parses smart group participation", () => {
		const config = resolveConfig({
			...baseRaw,
			groups: {
				"123": {
					requireMention: false,
					participation: "smart",
					participationChance: 0.4,
					participationCooldownMs: 120_000,
				},
			},
		})
		const group = getGroupConfig(config, "123")
		assert.equal(group.requireMention, false)
		assert.equal(group.participation, "smart")
		assert.equal(group.participationChance, 0.4)
		assert.equal(group.participationCooldownMs, 120_000)
	})

	it("parses optional autonomy subjects without inventing defaults", () => {
		assert.deepEqual(resolveConfig({ ...baseRaw }).autonomy.subjects, [])
		const config = resolveConfig({
			...baseRaw,
			autonomy: {
				subjects: ["  игры ", "игры", "книги", "", 42, "x".repeat(41), "музыка"],
			},
		})
		assert.deepEqual(config.autonomy.subjects, ["игры", "книги", "музыка"])
	})

	it("parses participation threshold", () => {
		const config = resolveConfig({
			...baseRaw,
			groups: { "123": { participationThreshold: 0.7 } },
		})
		assert.equal(getGroupConfig(config, "123").participationThreshold, 0.7)
	})

	it("clamps participation threshold", () => {
		const config = resolveConfig({
			...baseRaw,
			groups: { "123": { participationThreshold: 2 } },
		})
		assert.equal(getGroupConfig(config, "123").participationThreshold, 1)
	})

	it("ignores invalid participation thresholds", () => {
		const config = resolveConfig({
			...baseRaw,
			groups: {
				"123": { participationThreshold: "0.7" },
				"456": { participationThreshold: -1 },
			},
		})
		assert.equal(getGroupConfig(config, "123").participationThreshold, 0.55)
		assert.equal(getGroupConfig(config, "456").participationThreshold, 0)
	})

	it("merges wildcard and specific group config", () => {
		const config = resolveConfig({
			...baseRaw,
			groups: {
				"*": { requireMention: true, enabled: true, systemPrompt: "Global" },
				"123": { enabled: false },
			},
		})
		const group = getGroupConfig(config, "123")
		assert.equal(group.requireMention, true)
		assert.equal(group.enabled, false)
		assert.equal(group.systemPrompt, "Global")
	})

	it("normalizes raw, -id and -100 group ids", () => {
		const config = resolveConfig({
			...baseRaw,
			groups: {
				"1234567890": {
					requireMention: false,
					systemPrompt: "Raw id group",
					allowFrom: ["111"],
				},
			},
		})
		for (const chatId of ["1234567890", "-1234567890", "-1001234567890"]) {
			assert.equal(getGroupConfig(config, chatId).requireMention, false)
			assert.equal(getGroupConfig(config, chatId).systemPrompt, "Raw id group")
			assert.equal(isGroupChatAllowed(config, chatId), true)
		}
		assert.equal(isGroupChatAllowed(config, "-1009999999999"), false)
	})

	it("applies standard groupPolicy, groupAllowFrom and per-group allowFrom", () => {
		const config = resolveConfig({
			...baseRaw,
			allowFrom: ["111"],
			groupPolicy: "allowlist",
			groupAllowFrom: ["111", "222"],
			groups: { "-1001234567890": { requireMention: true } },
		})
		assert.equal(isGroupChatAllowed(config, "-1001234567890"), true)
		assert.equal(isGroupSenderAllowed(config, "-1001234567890", "111"), true)
		assert.equal(isGroupSenderAllowed(config, "-1001234567890", "222"), true)
		assert.equal(isGroupSenderAllowed(config, "-1001234567890", "333"), false)

		const perGroup = resolveConfig({
			...baseRaw,
			allowFrom: ["*"],
			groupAllowFrom: ["111"],
			groups: { "-1001234567890": { allowFrom: ["222"] } },
		})
		assert.equal(isGroupSenderAllowed(perGroup, "-1001234567890", "111"), false)
		assert.equal(isGroupSenderAllowed(perGroup, "-1001234567890", "222"), true)

		const emptyPerGroup = resolveConfig({
			...baseRaw,
			allowFrom: ["*"],
			groups: { "-1001234567890": { allowFrom: [] } },
		})
		assert.equal(isGroupSenderAllowed(emptyPerGroup, "-1001234567890", "333"), false)

		const openWithEmptyGlobal = resolveConfig({
			...baseRaw,
			groupPolicy: "open",
			groupAllowFrom: [],
			groups: { "-1001234567890": {} },
		})
		assert.equal(isGroupSenderAllowed(openWithEmptyGlobal, "-1001234567890", "333"), false)

		const openWithoutSenderList = resolveConfig({
			...baseRaw,
			groupPolicy: "open",
			groups: { "-1001234567890": {} },
		})
		assert.equal(isGroupSenderAllowed(openWithoutSenderList, "-1001234567890", "333"), true)

		const openWithDmList = resolveConfig({
			...baseRaw,
			groupPolicy: "open",
			allowFrom: ["111"],
			groups: { "-1001234567890": {} },
		})
		assert.equal(isGroupSenderAllowed(openWithDmList, "-1001234567890", "111"), true)
		assert.equal(isGroupSenderAllowed(openWithDmList, "-1001234567890", "333"), false)
	})

	it("allows legacy allowFrom chat ids but still requires sender admission", () => {
		const config = resolveConfig({ ...baseRaw, allowFrom: ["-1001234567890"] })
		assert.equal(isGroupChatAllowed(config, "-1001234567890"), true)
		assert.equal(isGroupSenderAllowed(config, "-1001234567890", "555"), false)

		const senderConfig = resolveConfig({
			...baseRaw,
			allowFrom: ["-1001234567890", "555"],
		})
		assert.equal(isGroupSenderAllowed(senderConfig, "-1001234567890", "555"), true)
	})

	it("blocks groups with groupPolicy disabled", () => {
		const config = resolveConfig({
			...baseRaw,
			groupPolicy: "disabled",
			groups: { "*": {} },
		})
		assert.equal(isGroupChatAllowed(config, "-1001234567890"), false)
	})

	it("requires a configured group when a groups map exists", () => {
		const config = resolveConfig({ ...baseRaw, groups: { "-1001": {} } })
		assert.equal(isGroupChatAllowed(config, "-1001"), true)
		assert.equal(isGroupChatAllowed(config, "-1002"), false)
	})

	it("resolves prompts through group id variants", () => {
		const config = resolveConfig({
			...baseRaw,
			conversations: {
				defaultSystemPrompt: "You are helpful",
				systemPrompts: { "1234567890": "Per-chat" },
			},
			groups: { "-1001234567890": { systemPrompt: "Group prompt" } },
		})
		assert.equal(
			resolveChatSystemPrompt(config, "-1001234567890", true),
			"Per-chat\n\nGroup prompt",
		)
		assert.equal(resolveChatSystemPrompt(config, "999", false), "You are helpful")
	})

	it("ignores blank prompts", () => {
		const config = resolveConfig({
			...baseRaw,
			conversations: {
				defaultSystemPrompt: "   ",
				systemPrompts: { "123": "\n\t" },
			},
			groups: { "123": { systemPrompt: "  " } },
		})
		assert.equal(resolveChatSystemPrompt(config, "123", true), undefined)
	})
})

describe("command authorization", () => {
	it("authorizes only configured channel senders", () => {
		const cfg = {
			commands: {
				allowFrom: {
					"telegram-userbot": [" 1234567890 ", "telegram-userbot:111"],
				},
			},
		}
		assert.equal(isCommandAuthorized(cfg, "1234567890", "telegram-userbot"), true)
		assert.equal(isCommandAuthorized(cfg, "111", "telegram-userbot"), true)
		assert.equal(isCommandAuthorized(cfg, "222", "telegram-userbot"), false)
	})

	it("supports wildcard and ownerAllowFrom entries", () => {
		assert.equal(
			isCommandAuthorized(
				{ commands: { allowFrom: { "telegram-userbot": ["*"] } } },
				"999",
				"telegram-userbot",
			),
			true,
		)
		assert.equal(
			isCommandAuthorized(
				{ commands: { ownerAllowFrom: ["telegram-userbot:1234567890"] } },
				"1234567890",
				"telegram-userbot",
			),
			true,
		)
		assert.equal(
			isCommandAuthorized(
				{ commands: { ownerAllowFrom: ["telegram:1234567890"] } },
				"1234567890",
				"telegram-userbot",
			),
			false,
		)
	})

	it("denies when commands are not configured", () => {
		assert.equal(isCommandAuthorized({}, "1234567890", "telegram-userbot"), false)
		assert.equal(
			isCommandAuthorized({ commands: { allowFrom: {} } }, "1234567890", "telegram-userbot"),
			false,
		)
	})

	it("supports ignoredUsers, autoMuteOnWarns and publication prompt", () => {
		const config = resolveConfig({
			...baseRaw,
			groupPolicy: "open",
			groups: {
				"-1002449787245": {
					ignoredUsers: ["7450956896"],
					autoMuteOnWarns: false,
				},
			},
			publications: [
				{
					id: "-1002095298555",
					handle: "serophitox",
					style: "main",
					automatic: true,
					prompt: "  только короткий подкол подписчиков  ",
				},
			],
		})
		assert.equal(isGroupSenderAllowed(config, "-1002449787245", "7450956896"), false)
		assert.equal(isGroupSenderAllowed(config, "-1002449787245", "803489862"), true)
		assert.equal(getGroupConfig(config, "-1002449787245").autoMuteOnWarns, false)
		assert.equal(config.publications?.[0]?.prompt, "только короткий подкол подписчиков")
	})
})
