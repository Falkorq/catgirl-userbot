import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
	clearLatestChatTurnQueue,
	createLatestChatTurnQueue,
	enqueueChatTurn,
	enqueueLatestChatTurn,
	MAX_PRIORITY_TURNS,
} from "../chat-queue.js"

describe("chat turn queue", () => {
	it("serializes tasks per chat and runs chats independently", async () => {
		const order: string[] = []
		const state = { chatTurns: new Map<string, Promise<void>>() }
		await Promise.all([
			enqueueChatTurn(state, "a", async () => {
				order.push("a1")
				await new Promise((r) => setTimeout(r, 10))
				order.push("a2")
			}),
			enqueueChatTurn(state, "a", async () => {
				order.push("a3")
			}),
			enqueueChatTurn(state, "b", async () => {
				order.push("b1")
			}),
		])
		assert.deepEqual(
			order.filter((value) => value.startsWith("a")),
			["a1", "a2", "a3"],
		)
		assert.equal(state.chatTurns.size, 0)
	})

	it("continues with the next turn after a failed one", async () => {
		const order: string[] = []
		const state = { chatTurns: new Map<string, Promise<void>>() }
		await assert.rejects(
			enqueueChatTurn(state, "a", async () => {
				throw new Error("boom")
			}),
		)
		await enqueueChatTurn(state, "a", async () => {
			order.push("next")
		})
		assert.deepEqual(order, ["next"])
		assert.equal(state.chatTurns.size, 0)
	})

	it("coalesces stale pending group turns while the current turn runs", async () => {
		const queue = createLatestChatTurnQueue()
		const order: string[] = []
		let releaseFirst!: () => void
		const first = enqueueLatestChatTurn(queue, "g", async () => {
			order.push("first:start")
			await new Promise<void>((resolve) => {
				releaseFirst = resolve
			})
			order.push("first:end")
		})
		const dropped = enqueueLatestChatTurn(queue, "g", async () => {
			order.push("stale")
		})
		const latest = enqueueLatestChatTurn(queue, "g", async () => {
			order.push("latest")
		})
		await dropped
		assert.deepEqual(order, ["first:start"])
		releaseFirst()
		await Promise.all([first, latest])
		assert.deepEqual(order, ["first:start", "first:end", "latest"])
		assert.equal(queue.running.size, 0)
		assert.equal(queue.pending.size, 0)
	})

	it("runs addressed turns FIFO before the newest background turn in the same chat", async () => {
		const queue = createLatestChatTurnQueue()
		const order: string[] = []
		const gate = Promise.withResolvers<void>()
		const running = enqueueLatestChatTurn(queue, "g", async () => {
			await gate.promise
			order.push("first")
		})
		const offer = (name: string, priority = false) =>
			enqueueLatestChatTurn(
				queue,
				"g",
				async () => {
					order.push(name)
				},
				{ priority },
			)
		const stale = offer("stale")
		const mention = offer("mention", true)
		const reply = offer("reply", true)
		const latest = offer("latest")
		await stale
		assert.deepEqual(order, [])
		gate.resolve()
		await Promise.all([running, mention, reply, latest])
		assert.deepEqual(order, ["first", "mention", "reply", "latest"])
		assert.equal(queue.running.size, 0)
		assert.equal(queue.priority?.size, 0)
		assert.equal(queue.pending.size, 0)
	})

	it("releases the worker even when the first call throws synchronously", async () => {
		const queue = createLatestChatTurnQueue()
		const fail = () => {
			throw new Error("sync failure")
		}
		await assert.rejects(enqueueLatestChatTurn(queue, "g", fail), /sync failure/)
		assert.equal(queue.running.size, 0)
		await enqueueLatestChatTurn(queue, "g", async () => {}, { priority: true })
		assert.equal(queue.running.size, 0)
	})

	it("serializes reentrant work and continues after a priority turn fails", async () => {
		const queue = createLatestChatTurnQueue()
		const order: string[] = []
		let nested!: Promise<void>
		const running = enqueueLatestChatTurn(queue, "g", async () => {
			nested = enqueueLatestChatTurn(queue, "g", async () => {
				order.push("background")
			})
			await Promise.resolve()
			order.push("first")
		})
		const failed = enqueueLatestChatTurn(
			queue,
			"g",
			() => {
				order.push("priority")
				throw new Error("priority failure")
			},
			{ priority: true },
		)
		await Promise.all([running, nested, assert.rejects(failed, /priority failure/)])
		assert.deepEqual(order, ["first", "priority", "background"])
		assert.equal(queue.running.size, 0)
	})

	it("keeps chats independent and continues after a failed latest turn", async () => {
		const queue = createLatestChatTurnQueue()
		const order: string[] = []
		const failing = enqueueLatestChatTurn(queue, "g1", async () => {
			order.push("g1:fail")
			throw new Error("boom")
		})
		const pending = enqueueLatestChatTurn(queue, "g1", async () => {
			order.push("g1:next")
		})
		const other = enqueueLatestChatTurn(queue, "g2", async () => {
			order.push("g2:run")
		})
		await assert.rejects(failing)
		await Promise.all([pending, other])
		assert.deepEqual(order, ["g1:fail", "g2:run", "g1:next"])
		assert.equal(queue.running.size, 0)
	})

	it("settles pending turns when the queue is cleared", async () => {
		const queue = createLatestChatTurnQueue()
		let release!: () => void
		const running = enqueueLatestChatTurn(queue, "g", async () => {
			await new Promise<void>((resolve) => {
				release = resolve
			})
		})
		const shouldNotRun = async () => {
			throw new Error("should not run")
		}
		const pending = enqueueLatestChatTurn(queue, "g", shouldNotRun)
		const mention = enqueueLatestChatTurn(queue, "g", shouldNotRun, { priority: true })
		const reply = enqueueLatestChatTurn(queue, "g", shouldNotRun, { priority: true })
		clearLatestChatTurnQueue(queue)
		await Promise.all([pending, mention, reply])
		assert.equal(queue.pending.size, 0)
		assert.equal(queue.priority?.size, 0)
		assert.equal(queue.running.size, 1)
		release()
		await running
		assert.equal(queue.running.size, 0)
	})

	it("collapses coalesced priority turns to the newest per chat/topic", async () => {
		const queue = createLatestChatTurnQueue()
		const order: string[] = []
		const gate = Promise.withResolvers<void>()
		const running = enqueueLatestChatTurn(queue, "g", async () => {
			await gate.promise
		})
		const first = enqueueLatestChatTurn(
			queue,
			"g",
			async () => {
				order.push("q1")
			},
			{ priority: true, coalesce: "g:topic" },
		)
		const second = enqueueLatestChatTurn(
			queue,
			"g",
			async () => {
				order.push("q2")
			},
			{ priority: true, coalesce: "g:topic" },
		)
		const other = enqueueLatestChatTurn(
			queue,
			"g",
			async () => {
				order.push("q3")
			},
			{ priority: true, coalesce: "g:other" },
		)
		await first
		assert.deepEqual(order, [])
		gate.resolve()
		await Promise.all([running, second, other])
		assert.deepEqual(order, ["q2", "q3"])
		assert.equal(queue.running.size, 0)
		assert.equal(queue.priority?.size, 0)
	})

	it("caps pending priority depth per chat and keeps the newest turns", async () => {
		const queue = createLatestChatTurnQueue()
		const order: string[] = []
		const gate = Promise.withResolvers<void>()
		const running = enqueueLatestChatTurn(queue, "g", async () => {
			await gate.promise
		})
		const queued = Array.from({ length: MAX_PRIORITY_TURNS + 2 }, (_, i) =>
			enqueueLatestChatTurn(
				queue,
				"g",
				async () => {
					order.push(`p${i}`)
				},
				{ priority: true },
			),
		)
		gate.resolve()
		await Promise.all([running, ...queued])
		assert.deepEqual(
			order,
			Array.from({ length: MAX_PRIORITY_TURNS }, (_, i) => `p${i + 2}`),
		)
		assert.equal(queue.priority?.size, 0)
	})
})
