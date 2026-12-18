import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
	createCatchUpTracker,
	createHistoryReadiness,
	describeHistoryFailure,
	scanCatchUpPages,
} from "../catchup.js"
import { CATCHUP_MAX_RECENT_PER_CHAT, CATCHUP_STORE_MAX_ENTRIES } from "../catchup-store.js"
import { TelegramUserbotAbortError } from "../lifecycle.js"

const chatId = "-123"
const rows = (...ids: number[]) => ids.map((id) => ({ id }))

function seeded() {
	const tracker = createCatchUpTracker()
	tracker.seed(chatId, 100)
	return tracker
}

describe("catch-up tracking", () => {
	it("reports the affected group slot and error category without printing the user's data", () => {
		const groups = ["-10012345", "-10023456"]
		assert.deepEqual(
			describeHistoryFailure("-10023456", groups, "RPCError: CHANNEL_PRIVATE (23456)"),
			{ label: "group #2", reason: "CHANNEL_PRIVATE" },
		)
		assert.deepEqual(
			describeHistoryFailure("23456", groups, "Could not find the input entity for 23456"),
			{ label: "DM", reason: "peer unavailable" },
		)
		assert.deepEqual(describeHistoryFailure("-10012345", groups, "temporary timeout"), {
			label: "group #1",
		})
	})

	it("does not jump over a missing message on live delivery or after restart", async () => {
		const before = seeded()
		assert.equal(before.markSeen(chatId, 102), true)
		assert.equal(before.markSeen(chatId, 102), false)
		const tracker = createCatchUpTracker(before)
		assert.equal(tracker.cursors.get(chatId), 100)
		assert.equal(tracker.seed(chatId, 120), false)
		assert.equal(tracker.hasSeen(chatId, 101), false)
		assert.equal(tracker.hasSeen(chatId, 102), true)
		const seen: number[] = []
		await scanCatchUpPages({
			tracker,
			chatId,
			fetchPage: async (query) => {
				assert.deepEqual(query, { minId: 100, limit: 50, reverse: true })
				return rows(102, 101, 101, 100)
			},
			onPage: (messages) => {
				seen.push(...messages.map((m) => m.id))
			},
		})
		assert.deepEqual(seen, [101])
		assert.equal(tracker.cursors.get(chatId), 102)
		assert.equal(tracker.hasRecent(chatId, 102), false)
		assert.equal(tracker.hasSeen(chatId, 102), true)
		assert.equal(tracker.commit(chatId, 101), false)
		assert.equal(tracker.cursors.get(chatId), 102)
	})

	it("does not replay a live update received during a history read", async () => {
		const tracker = seeded()
		await scanCatchUpPages({
			tracker,
			chatId,
			fetchPage: async () => {
				tracker.markSeen(chatId, 101)
				tracker.markSeen(chatId, 104)
				return rows(101)
			},
			onPage: () => assert.fail("all fetched messages were already handled"),
		})
		assert.equal(tracker.cursors.get(chatId), 101)
		assert.deepEqual(tracker.recent.get(chatId), new Set([104]))
	})

	it("bounds active chats and recent live IDs and evicts both together", () => {
		const tracker = createCatchUpTracker()
		assert.equal(tracker.markSeen(chatId, 1), true)
		for (let i = 2; i <= CATCHUP_MAX_RECENT_PER_CHAT + 2; i++) tracker.markSeen(chatId, i)
		assert.equal(tracker.recent.get(chatId)?.size, CATCHUP_MAX_RECENT_PER_CHAT)
		assert.equal(tracker.cursors.get(chatId), 1)
		for (let i = 1; i <= CATCHUP_STORE_MAX_ENTRIES; i++) tracker.seed(String(i), 1)
		assert.equal(tracker.cursors.size, CATCHUP_STORE_MAX_ENTRIES)
		assert.equal(tracker.cursors.has(chatId), false)
		assert.equal(tracker.recent.has(chatId), false)
	})
})

describe("catch-up pagination", () => {
	it("requires a complete fresh read on the same connection after a timeout or disconnect", async () => {
		const ready = createHistoryReadiness()
		const tracker = seeded()
		const poll = async (fetchPage: () => Promise<{ id: number }[]>) => {
			const done = ready.begin(chatId)
			if (await scanCatchUpPages({ tracker, chatId, fetchPage, timeoutMs: 20, onPage: () => {} }))
				done()
		}
		await poll(async () => [])
		assert.ok(ready.has(chatId))
		await assert.rejects(
			poll(() => new Promise(() => {})),
			/timed out/,
		)
		assert.equal(ready.has(chatId), false)
		const old = ready.begin(chatId)
		ready.reset()
		old()
		assert.equal(ready.has(chatId), false)
		await poll(async () => rows(101))
		assert.ok(ready.has(chatId))
		assert.equal(ready.has("-456"), false)
	})
	it("processes a gap longer than 50 in order and resumes at the page budget", async () => {
		const tracker = seeded()
		const history = Array.from({ length: 120 }, (_, i) => ({ id: i + 101 }))
		const seen: number[] = []
		const commits: number[] = []
		const poll = () =>
			scanCatchUpPages({
				tracker,
				chatId,
				maxPages: 2,
				fetchPage: async ({ minId, limit, reverse }) => {
					assert.equal(reverse, true)
					return history
						.filter((m) => m.id > minId)
						.slice(0, limit)
						.reverse()
				},
				onPage: (messages) => {
					seen.push(...messages.map((m) => m.id))
				},
				onCommit: () => {
					commits.push(tracker.cursors.get(chatId)!)
				},
			})
		assert.equal(await poll(), false)
		assert.deepEqual(commits, [150, 200])
		assert.equal(await poll(), true)
		assert.deepEqual(commits, [150, 200, 220])
		assert.deepEqual(
			seen,
			history.map((m) => m.id),
		)
	})

	it("commits only completed pages, leaving partial delivery markers for retry", async () => {
		const tracker = seeded()
		await assert.rejects(
			scanCatchUpPages({
				tracker,
				chatId,
				pageSize: 2,
				fetchPage: async ({ minId }) => rows(minId + 1, minId + 2),
				onPage: async (messages) => {
					if (messages[0].id === 103) {
						tracker.markSeen(chatId, 103)
						throw new Error("dispatch failed")
					}
				},
			}),
			/dispatch failed/,
		)
		assert.equal(tracker.cursors.get(chatId), 102)
		const complete = await scanCatchUpPages({
			tracker,
			chatId,
			fetchPage: async () => rows(103, 104),
			onPage: (messages) => {
				assert.deepEqual(messages, rows(104))
				return false
			},
		})
		assert.equal(complete, false)
		assert.equal(tracker.cursors.get(chatId), 102)
	})

	it("ignores stale history if the chat is removed or advanced during a read", async () => {
		for (const remove of [true, false]) {
			const tracker = seeded()
			await scanCatchUpPages({
				tracker,
				chatId,
				fetchPage: async () => {
					if (remove) tracker.delete(chatId)
					else tracker.commit(chatId, 150)
					return rows(110)
				},
				onPage: () => assert.fail("stale page"),
			})
			assert.equal(tracker.cursors.get(chatId), remove ? undefined : 150)
		}
	})

	it("times out a hung history read and ignores its late result", async () => {
		const tracker = seeded()
		const pending = Promise.withResolvers<{ id: number }[]>()
		let calls = 0
		await assert.rejects(
			scanCatchUpPages({
				tracker,
				chatId,
				timeoutMs: 20,
				fetchPage: () => pending.promise,
				onPage: () => {
					calls++
				},
			}),
			/timed out/,
		)
		pending.resolve(rows(101))
		await pending.promise
		assert.equal(calls, 0)
		assert.equal(tracker.cursors.get(chatId), 100)
	})

	it("does not commit when stopped during reading or page processing", async () => {
		for (const stopDuringRead of [true, false]) {
			const tracker = seeded()
			const controller = new AbortController()
			await assert.rejects(
				scanCatchUpPages({
					tracker,
					chatId,
					signal: controller.signal,
					fetchPage: async () => {
						if (stopDuringRead) controller.abort()
						return rows(101)
					},
					onPage: () => {
						assert.equal(stopDuringRead, false)
						controller.abort()
					},
					onCommit: () => assert.fail("stopped account"),
				}),
				TelegramUserbotAbortError,
			)
			assert.equal(tracker.cursors.get(chatId), 100)
		}
	})
})
