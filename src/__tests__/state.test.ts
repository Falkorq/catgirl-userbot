import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import {
	applyStateDecay,
	composeStatePrompt,
	createDefaultYukiState,
	extractTopic,
	formatStateSummary,
	loadYukiState,
	normalizeYukiState,
	recordInboundMessage,
	recordOutcome,
	recordProvocation,
	resolveOutcome,
	resolveYukiStatePaths,
	saveYukiState,
} from "../state.js"

describe("yuki state storage", () => {
	it("creates defaults at the baselines", () => {
		const state = createDefaultYukiState(new Date("2026-12-14T12:00:00Z"))
		assert.equal(state.version, 2)
		assert.equal(state.global.sociability, 60)
		assert.equal(state.global.playfulness, 60)
		assert.equal(state.global.patience, 60)
		assert.equal(state.global.activity, 60)
		assert.deepEqual(state.chats, {})
	})

	it("normalizes a corrupt or old file into valid defaults", () => {
		const now = new Date("2026-12-14T12:00:00Z")
		const state = normalizeYukiState(
			{
				version: 99,
				global: { patience: 500 },
				chats: { "1": { topic: "old", patience: 10 } },
			},
			now,
		)
		assert.equal(state.version, 2)
		assert.equal(state.updatedAt, now.toISOString())
		assert.deepEqual(state.global, {
			sociability: 60,
			playfulness: 60,
			patience: 60,
			activity: 60,
		})
		assert.deepEqual(state.chats, {})
	})

	it("salvages a version-less object and clamps out-of-range fields", () => {
		const state = normalizeYukiState({
			global: { patience: 500, sociability: -10 },
		})
		assert.equal(state.version, 2)
		assert.equal(state.global.patience, 100)
		assert.equal(state.global.sociability, 0)
		assert.equal(state.global.playfulness, 60)
		assert.equal(state.global.activity, 60)
	})

	it("migrates v1 without leaking account-wide spikes into the new chat mood", () => {
		const now = new Date("2026-12-14T12:00:00Z")
		const previous = new Date(now.getTime() - 15000).toISOString()
		const migrated = normalizeYukiState(
			{
				version: 1,
				updatedAt: previous,
				global: { activity: 100, sociability: 100, playfulness: 90 },
				chats: {
					a: {
						topic: "финал",
						topicKeywords: ["финал"],
						topicUpdatedAt: previous,
						interest: 71,
						patience: 43,
						ignoredStreak: 1,
						lastParticipationAt: previous,
						provocationsBySender: { b: { count: 1, windowStartedAt: previous } },
					},
				},
			},
			now,
		)
		assert.equal(migrated.version, 2)
		assert.equal(migrated.updatedAt, previous)
		assert.deepEqual(migrated.global, createDefaultYukiState(now).global)
		assert.equal(migrated.chats.a.energy, 60)
		assert.equal(migrated.chats.a.playfulness, 60)
		assert.equal(migrated.chats.a.topic, "финал")
		assert.equal(migrated.chats.a.interest, 71)
		assert.equal(migrated.chats.a.patience, 43)
		assert.equal(migrated.chats.a.lastParticipationAt, previous)
		assert.equal(migrated.chats.a.provocationsBySender.b.count, 1)
		assert.deepEqual(normalizeYukiState(migrated, now), migrated)
	})

	it("drops provocations whose window timestamp is missing or invalid", () => {
		const state = normalizeYukiState({
			chats: {
				"1": {
					provocationsBySender: {
						missing: { count: 4 },
						invalid: { count: 2, windowStartedAt: "not-a-date" },
						valid: { count: 1, windowStartedAt: "2026-12-14T11:00:00.000Z" },
					},
				},
			},
		})
		assert.deepEqual(state.chats["1"]?.provocationsBySender, {
			valid: { count: 1, windowStartedAt: "2026-12-14T11:00:00.000Z" },
		})
	})

	it("round-trips through disk", async () => {
		const dir = await mkdtemp(join(tmpdir(), "yuki-state-"))
		const path = join(dir, "state.json")
		const state = createDefaultYukiState()
		state.chats["1"] = {
			topic: "test",
			topicKeywords: ["test"],
			topicUpdatedAt: state.updatedAt,
			interest: 50,
			patience: 60,
			provocationsBySender: {},
			ignoredStreak: 0,
		}
		await saveYukiState(path, state)
		const loaded = await loadYukiState(path)
		assert.equal(loaded.chats["1"]?.topic, "test")
	})

	it("loads defaults when the file is missing or invalid JSON", async () => {
		const dir = await mkdtemp(join(tmpdir(), "yuki-state-"))
		const missing = await loadYukiState(join(dir, "missing.json"))
		assert.equal(missing.version, 2)
		const invalidPath = join(dir, "invalid.json")
		await writeFile(invalidPath, "{not json", "utf8")
		const invalid = await loadYukiState(invalidPath)
		assert.equal(invalid.version, 2)
	})

	it("reports corrupt state but not a missing file", async () => {
		const dir = await mkdtemp(join(tmpdir(), "yuki-state-"))
		const invalidPath = join(dir, "invalid.json")
		await writeFile(invalidPath, "{not json", "utf8")
		const errors: unknown[] = []
		const invalid = await loadYukiState(invalidPath, new Date(), (error) => errors.push(error))
		assert.equal(invalid.version, 2)
		assert.equal(errors.length, 1)
		assert.ok(errors[0] instanceof SyntaxError)

		const missingErrors: unknown[] = []
		await loadYukiState(join(dir, "missing.json"), new Date(), (error) => missingErrors.push(error))
		assert.equal(missingErrors.length, 0)
	})

	it("resolves workspace and chat paths", () => {
		const workspace = join(tmpdir(), "yuki-ws-task2-fixture")
		const cfg = {
			agents: { entries: { userbot: { workspace } } },
		} as never
		const paths = resolveYukiStatePaths(cfg)
		assert.equal(paths.workspaceDir, workspace)
		assert.equal(paths.statePath, join(workspace, ".yuki", "character", "state.json"))
		assert.equal(paths.chatDir("-1001"), join(workspace, ".yuki", "chats", "-1001"))
		assert.equal(
			paths.chatMemoryPath("-1001", "social.md"),
			join(workspace, ".yuki", "chats", "-1001", "social.md"),
		)
	})
})

describe("yuki state events", () => {
	it("extracts a topic from repeated words", () => {
		const topic = extractTopic(["Silver Palace вышла", "silver palace гача", "что по silver"])
		assert.equal(topic.topic.toLowerCase().includes("silver"), true)
	})

	it("skips long tokens, urls and tokens without letters", () => {
		const longToken = "a".repeat(40)
		const url = "https://example.com/private/abcdefghijklmnop"
		const topic = extractTopic([`${longToken} ${longToken} ${url}`, `${url} 1234567890`])
		assert.deepEqual(topic, { topic: "", keywords: [] })
	})

	it("keeps the existing topic when no keyword repeats", () => {
		const now = new Date("2026-12-14T12:00:00Z")
		const state = createDefaultYukiState(now)
		state.chats["1"] = {
			topic: "silver palace",
			topicKeywords: ["silver", "palace"],
			topicUpdatedAt: state.updatedAt,
			interest: 50,
			patience: 60,
			provocationsBySender: {},
			ignoredStreak: 0,
		}
		const next = recordInboundMessage({
			state,
			chatId: "1",
			senderId: "a",
			text: "привет",
			recentTexts: ["привет"],
			mentioned: false,
			now,
		})
		assert.equal(next.chats["1"]?.topic, "silver palace")
		assert.deepEqual(next.chats["1"]?.topicKeywords, ["silver", "palace"])
	})

	it("expires a topic after two hours without a fresh match, even with old chat history", () => {
		const start = new Date("2026-12-14T12:00:00Z")
		const input = {
			chatId: "1",
			senderId: "a",
			mentioned: false,
			recentTexts: ["кот спит", "кот проснулся"],
		}
		const state = recordInboundMessage({
			...input,
			state: createDefaultYukiState(start),
			text: "кот проснулся",
			now: start,
		})
		assert.equal(state.chats["1"].topic, "кот")
		const before = new Date("2026-12-14T13:59:59Z")
		const unrelated = recordInboundMessage({
			...input,
			state: applyStateDecay(state, before),
			text: "скотч",
			now: before,
		})
		assert.equal(unrelated.chats["1"].topicUpdatedAt, start.toISOString())
		assert.equal(unrelated.chats["1"].interest, 50)
		const now = new Date("2026-12-14T14:00:00Z")
		assert.doesNotMatch(formatStateSummary({ state: unrelated, chatId: "1", now }) ?? "", /тема/)
		const expired = applyStateDecay(unrelated, now)
		assert.equal(expired.chats["1"].topic, "")
		assert.deepEqual(expired.chats["1"].topicKeywords, [])
		const next = recordInboundMessage({ ...input, state: expired, text: "привет", now })
		assert.equal(next.chats["1"].topic, "")
		assert.deepEqual(next.chats["1"].topicKeywords, [])
	})

	it("keeps the topic alive when it is mentioned again before expiry", () => {
		const start = new Date("2026-12-14T12:00:00Z")
		const input = { chatId: "1", senderId: "a", mentioned: false }
		const state = recordInboundMessage({
			...input,
			state: createDefaultYukiState(start),
			text: "кот проснулся",
			recentTexts: ["кот спит", "кот проснулся"],
			now: start,
		})
		const later = new Date("2026-12-14T13:30:00Z")
		const continued = recordInboundMessage({
			...input,
			state,
			text: "КОТ!",
			recentTexts: ["КОТ!"],
			now: later,
		})
		assert.equal(continued.chats["1"].interest, 52)
		assert.equal(continued.chats["1"].topicUpdatedAt, later.toISOString())
		const decayed = applyStateDecay(continued, new Date("2026-12-14T14:00:00Z"))
		assert.equal(decayed.chats["1"].topic, "кот")
	})

	it("decays global values toward baseline", () => {
		const state = createDefaultYukiState(new Date("2026-12-14T12:00:00Z"))
		state.global.sociability = 90
		state.updatedAt = "2026-12-14T11:00:00.000Z"
		const next = applyStateDecay(state, new Date("2026-12-14T12:00:00Z"))
		assert.equal(next.global.sociability, 84)
	})

	it("decays chat patience and interest toward their baselines", () => {
		const state = createDefaultYukiState(new Date("2026-12-14T12:00:00Z"))
		state.updatedAt = "2026-12-14T11:00:00.000Z"
		state.chats["1"] = {
			topic: "silver",
			topicKeywords: ["silver"],
			topicUpdatedAt: state.updatedAt,
			interest: 80,
			patience: 30,
			provocationsBySender: {},
			ignoredStreak: 0,
		}
		const next = applyStateDecay(state, new Date("2026-12-14T12:00:00Z"))
		assert.equal(next.chats["1"]?.interest, 74)
		assert.equal(next.chats["1"]?.patience, 42)
	})

	it("keeps decaying across frequent calls shorter than an interval", () => {
		const start = new Date("2026-12-14T12:00:00Z")
		const state = createDefaultYukiState(start)
		state.global.sociability = 90
		state.chats["1"] = {
			topic: "silver",
			topicKeywords: ["silver"],
			topicUpdatedAt: start.toISOString(),
			interest: 80,
			patience: 30,
			provocationsBySender: {},
			ignoredStreak: 0,
		}

		let next = state
		for (let minute = 4; minute <= 60; minute += 4) {
			next = applyStateDecay(next, new Date(start.getTime() + minute * 60 * 1000))
		}

		assert.equal(next.global.sociability, 84)
		assert.equal(next.chats["1"]?.patience, 42)
		assert.equal(next.chats["1"]?.interest, 74)
	})

	it("raises only local interest in an addressed topical question", () => {
		const state = createDefaultYukiState(new Date("2026-12-14T12:00:00Z"))
		state.chats["1"] = {
			topic: "silver palace",
			topicKeywords: ["silver", "palace"],
			topicUpdatedAt: state.updatedAt,
			interest: 50,
			patience: 60,
			provocationsBySender: {},
			ignoredStreak: 0,
		}
		const next = recordInboundMessage({
			state,
			chatId: "1",
			senderId: "a",
			text: "что по silver palace?",
			recentTexts: ["что по silver palace?"],
			mentioned: true,
			now: new Date("2026-12-14T12:00:00Z"),
		})
		assert.deepEqual(next.global, state.global)
		assert.equal(next.chats["1"]?.interest, 55)
	})

	it("keeps background traffic and repeated silent decisions local to their chat", () => {
		const now = new Date("2026-12-14T12:00:00Z")
		const base = createDefaultYukiState(now)
		const input = { senderId: "a", recentTexts: [], mentioned: false, now }
		let state = recordInboundMessage({ ...input, state: base, chatId: "quiet", text: "привет" })
		const quiet = structuredClone(state.chats.quiet)
		for (let i = 0; i < 150; i++) {
			state = recordInboundMessage({ ...input, state, chatId: "busy", text: "где?" })
			state = recordOutcome({ state, chatId: "busy", outcome: "silence", now })
		}
		assert.deepEqual(state.global, base.global)
		assert.deepEqual(state.chats.quiet, quiet)
		assert.equal(state.chats.busy.energy, 60)
		assert.equal(state.chats.busy.interest, 35)
		assert.equal(state.chats.busy.lastParticipationAt, undefined)
		assert.match(formatStateSummary({ state, chatId: "busy", now }) ?? "", /угасшую тему/)
	})

	it("gives chatter a local energy cost, then recovers gradually after a break", () => {
		const now = new Date("2026-12-14T12:00:00Z")
		let state = createDefaultYukiState(now)
		for (let i = 0; i < 10; i++) {
			state = recordOutcome({ state, chatId: "a", outcome: "text", now })
			state = recordOutcome({ state, chatId: "b", outcome: "nonverbal", now })
		}
		assert.equal(state.chats.a.energy, 30)
		assert.equal(state.chats.b.energy, 50)
		assert.equal(state.chats.b.playfulness, 80)
		assert.match(formatStateSummary({ state, chatId: "a", now }) ?? "", /передышку/)
		assert.match(formatStateSummary({ state, chatId: "b", now }) ?? "", /шутку/)
		const later = applyStateDecay(state, new Date(now.getTime() + 150_000))
		assert.equal(later.chats.a.energy, 32.5)
		assert.equal(later.chats.b.playfulness, 78.75)
		assert.deepEqual(normalizeYukiState(later, now), later)
		const rested = applyStateDecay(later, new Date(now.getTime() + 60 * 60_000))
		assert.equal(rested.chats.a.energy, 60)
		assert.equal(rested.chats.b.playfulness, 60)
		assert.deepEqual(rested.global, createDefaultYukiState(now).global)
	})

	it("recognizes shared amusement and interest without changing another conversation", () => {
		const now = new Date("2026-12-14T12:00:00Z")
		let state = createDefaultYukiState(now)
		for (let i = 0; i < 30; i++) {
			state = recordInboundMessage({
				state,
				chatId: "a",
				senderId: "s",
				now,
				text: "ахах, а тот кот?",
				recentTexts: ["кот", "тот кот"],
				mentioned: true,
			})
		}
		assert.equal(state.chats.a.playfulness, 82)
		assert.equal(state.chats.a.interest, 85)
		assert.deepEqual(state.global, createDefaultYukiState(now).global)
	})

	it("counts provocations per sender and drops patience on the third", () => {
		let state = createDefaultYukiState()
		const at = new Date("2026-12-14T12:00:00Z")
		state = recordInboundMessage({
			state,
			chatId: "1",
			senderId: "a",
			text: "привет",
			recentTexts: ["привет"],
			mentioned: false,
			now: at,
		})
		let result = recordProvocation({ state, chatId: "1", senderId: "a", text: "дура", now: at })
		assert.equal(result.qualifying, false)
		result = recordProvocation({
			state: result.state,
			chatId: "1",
			senderId: "a",
			text: "дура",
			now: at,
		})
		assert.equal(result.qualifying, false)
		result = recordProvocation({
			state: result.state,
			chatId: "1",
			senderId: "a",
			text: "дура",
			now: at,
		})
		assert.equal(result.qualifying, true)
		assert.equal(result.state.chats["1"]?.patience, 48)
		result = recordProvocation({
			state: result.state,
			chatId: "1",
			senderId: "a",
			text: "дура",
			now: at,
		})
		assert.equal(result.state.chats["1"]?.patience, 36)
		result = recordProvocation({
			state: result.state,
			chatId: "1",
			senderId: "a",
			text: "дура",
			now: at,
		})
		assert.equal(result.state.chats["1"]?.patience, 24)

		result = recordProvocation({
			state: result.state,
			chatId: "1",
			senderId: "b",
			text: "дура",
			now: at,
		})
		assert.equal(result.qualifying, false)
		assert.equal(result.state.chats["1"]?.provocationsBySender.b?.count, 1)
		assert.equal(result.state.chats["1"]?.patience, 24)

		result = recordProvocation({
			state: result.state,
			chatId: "1",
			senderId: "a",
			text: "дура",
			now: new Date(at.getTime() + 11 * 60 * 1000),
		})
		assert.equal(result.qualifying, false)
		assert.equal(result.state.chats["1"]?.provocationsBySender.a?.count, 1)
		assert.equal(result.state.chats["1"]?.patience, 24)
	})

	it("does not drain patience for a single joke", () => {
		const state = createDefaultYukiState()
		const result = recordProvocation({
			state,
			chatId: "1",
			senderId: "a",
			text: "дура",
			now: new Date(),
		})
		assert.equal(result.qualifying, false)
		assert.equal(result.state.chats["1"]?.patience, 60)
	})

	it("ignores words containing an insult stem and words in links", () => {
		const now = new Date("2026-12-14T12:00:00Z")
		let state = createDefaultYukiState(now)
		for (const text of [
			"процедура",
			"дурацкий баг",
			"идиотский тест",
			"https://example.com/дура",
		]) {
			state = recordProvocation({ state, chatId: "1", senderId: "a", text, now }).state
		}
		assert.deepEqual(state.chats["1"].provocationsBySender, {})
		assert.equal(state.chats["1"].patience, 60)
	})

	it("counts clear insults next to punctuation and with mixed case", () => {
		const now = new Date("2026-12-14T12:00:00Z")
		let state = createDefaultYukiState(now)
		for (const text of ["Ты ДУРА!", "заткнись…", "идиотка!"]) {
			state = recordProvocation({ state, chatId: "1", senderId: "a", text, now }).state
		}
		assert.equal(state.chats["1"].provocationsBySender.a.count, 3)
		assert.equal(state.chats["1"].patience, 48)
	})

	it("tracks delivered text, nonverbal actions and silence", () => {
		let state = createDefaultYukiState()
		state = recordInboundMessage({
			state,
			chatId: "1",
			senderId: "a",
			text: "привет",
			recentTexts: [],
			mentioned: false,
			now: new Date(),
		})
		state = recordOutcome({ state, chatId: "1", outcome: "text", now: new Date() })
		assert.equal(state.chats["1"]?.ignoredStreak, 0)
		state = recordOutcome({ state, chatId: "1", outcome: "silence", now: new Date() })
		assert.equal(state.chats["1"]?.ignoredStreak, 1)
		state = recordOutcome({ state, chatId: "1", outcome: "nonverbal", now: new Date() })
		assert.equal(state.chats["1"]?.ignoredStreak, 0)
	})

	it("formats a qualitative summary with no numbers", () => {
		const now = new Date("2026-12-14T12:00:00Z")
		const state = createDefaultYukiState(now)
		state.chats["1"] = {
			topic: "Silver Palace 2",
			topicKeywords: ["silver", "palace"],
			topicUpdatedAt: state.updatedAt,
			interest: 80,
			patience: 20,
			provocationsBySender: { a: { count: 3, windowStartedAt: now.toISOString() } },
			ignoredStreak: 0,
		}
		const summary = formatStateSummary({ state, chatId: "1", senderId: "a", now })
		assert.ok(summary)
		assert.equal(/\d/.test(summary), false)
		assert.match(summary, /Silver Palace/)
		assert.match(summary, /лучше закончить разговор/)
	})

	it("caps the rendered topic length", () => {
		const now = new Date("2026-12-14T12:00:00Z")
		const state = createDefaultYukiState(now)
		state.chats["1"] = {
			topic: "a".repeat(60),
			topicKeywords: [],
			topicUpdatedAt: state.updatedAt,
			interest: 50,
			patience: 60,
			provocationsBySender: {},
			ignoredStreak: 0,
		}
		const summary = formatStateSummary({ state, chatId: "1", now })
		assert.ok(summary)
		assert.equal(summary.includes("a".repeat(40)), true)
		assert.equal(summary.includes("a".repeat(41)), false)
	})

	it("does not suggest ending the chat while patience is not low", () => {
		const now = new Date("2026-12-14T12:00:00Z")
		const state = createDefaultYukiState(now)
		state.chats["1"] = {
			topic: "Silver Palace",
			topicKeywords: ["silver", "palace"],
			topicUpdatedAt: state.updatedAt,
			interest: 80,
			patience: 30,
			provocationsBySender: { a: { count: 3, windowStartedAt: now.toISOString() } },
			ignoredStreak: 0,
		}
		const summary = formatStateSummary({ state, chatId: "1", senderId: "a", now })
		assert.ok(summary)
		assert.match(summary, /после повторных провокаций/)
		assert.equal(summary.includes("лучше закончить разговор"), false)
	})

	it("ignores an expired provocation burst in the summary", () => {
		const now = new Date("2026-12-14T12:00:00Z")
		const state = createDefaultYukiState(now)
		state.chats["1"] = {
			topic: "Silver Palace",
			topicKeywords: ["silver", "palace"],
			topicUpdatedAt: state.updatedAt,
			interest: 80,
			patience: 20,
			provocationsBySender: { a: { count: 3, windowStartedAt: "2026-12-14T11:00:00.000Z" } },
			ignoredStreak: 0,
		}
		const summary = formatStateSummary({ state, chatId: "1", senderId: "a", now })
		assert.ok(summary)
		assert.equal(summary.includes("провокац"), false)
		assert.equal(summary.includes("лучше закончить разговор"), false)
	})
})

describe("yuki outcome selection", () => {
	it("distinguishes text, nonverbal and bare silence", () => {
		assert.equal(
			resolveOutcome({ hasText: true, hasMedia: false, silent: true, nonverbal: false }),
			"text",
		)
		assert.equal(
			resolveOutcome({ hasText: false, hasMedia: false, silent: true, nonverbal: true }),
			"nonverbal",
		)
		assert.equal(
			resolveOutcome({ hasText: false, hasMedia: false, silent: true, nonverbal: false }),
			"silence",
		)
	})

	it("treats media as text and an empty payload as silence", () => {
		assert.equal(
			resolveOutcome({ hasText: false, hasMedia: true, silent: false, nonverbal: false }),
			"text",
		)
		assert.equal(
			resolveOutcome({ hasText: false, hasMedia: false, silent: false, nonverbal: false }),
			"silence",
		)
	})
})

describe("yuki state prompt", () => {
	it("appends the state summary after the base prompt", () => {
		assert.equal(composeStatePrompt("base", "state"), "base\n\nstate")
		assert.equal(composeStatePrompt(undefined, "state"), "state")
		assert.equal(composeStatePrompt("base", undefined), "base")
		assert.equal(composeStatePrompt(undefined, undefined), undefined)
	})
})
