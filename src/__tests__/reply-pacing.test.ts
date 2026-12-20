import assert from "node:assert/strict"
import { it } from "node:test"
import type { TelegramClient } from "telegram"
import { resolveConfig } from "../config.js"
import { sendTextReply } from "../handler.js"
import { TelegramUserbotAbortError } from "../lifecycle.js"
import { composingMs, createReplyInterrupts, createReplyPacer } from "../reply-pacing.js"

const words = (count: number) => Array(count).fill("слово").join(" ")
function fixture(elapsed: number, maxSec = 90, typing?: () => Promise<void>) {
	const shutdown = new AbortController()
	const interrupt = createReplyInterrupts()
	let clock = elapsed
	const indicators: number[] = []
	const pacer = createReplyPacer({
		interrupted: interrupt("7"),
		signal: shutdown.signal,
		receivedAt: 0,
		maxSec,
		tempo: 0.5,
		now: () => clock,
		typing:
			typing ??
			(async () => {
				indicators.push(clock)
			}),
		wait: async (ms) => {
			clock += ms
			await Promise.resolve()
			await Promise.resolve()
		},
	})
	return { pacer, indicators, shutdown, interrupt, now: () => clock }
}
it("scales with the reply, treats links and pasted code as single insertions and varies the pace", () => {
	for (const n of [5, 10, 20, 50]) {
		assert.ok(composingMs(words(n), 0) >= 1450 * n)
		assert.ok(composingMs(words(n), 1) <= 2050 * n)
		assert.ok(composingMs(words(n), 0) < composingMs(words(n), 1))
	}
	assert.equal(composingMs("https://example.test/a-b/c?foo=bar", 0), composingMs("мя", 0))
	assert.equal(composingMs(`\x60\x60\x60ts\n${words(80)}\n\x60\x60\x60`, 0), composingMs("мя", 0))
	assert.equal(composingMs("", 0), 0)
	assert.ok(composingMs("😸", 1) < 1000)
})
it("credits all elapsed time, renews typing and shares a single deadline across several bubbles", async () => {
	const { pacer, indicators, now } = fixture(8100)
	await pacer.beforePart(words(20))
	assert.equal(now(), composingMs(words(20), 0.5))
	assert.equal(pacer.waitedMs, now() - 8100)
	assert.ok(indicators.length > 4)
	assert.equal(indicators[1] - indicators[0], 4000)
	await pacer.beforePart(words(60))
	assert.equal(now(), 90000)
	await pacer.beforePart(words(100))
	assert.equal(now(), 90000)
	const done = fixture(43000, 35)
	await done.pacer.beforePart(words(50))
	assert.equal(done.pacer.waitedMs, 0)
	assert.deepEqual(done.indicators, [])
})
it("only exact negative instructions withdraw existing replies by the same sender in the same topic", () => {
	const interrupt = createReplyInterrupts()
	for (const text of [
		"стоп",
		"уже не надо?",
		"не отвечай ему",
		"а я говорил не отвечай",
		"«не отвечай»",
		"не отвечай, просто поставь реакцию",
		"уже не надо искать, лучше объясни",
		"давай",
	]) {
		assert.equal(interrupt.withdraw("a:1", "7", 4, text), false, text)
	}
	assert.equal(interrupt.withdrawn("a:1", "7", 3), false)
	assert.equal(interrupt.withdraw("a:1", "7", 4, "Юки, стоп, не отвечай!"), true)
	assert.equal(interrupt.withdrawn("a:1", "7", 3), true)
	assert.equal(interrupt.withdrawn("a:1", "7", 5), false)
	assert.equal(interrupt.withdrawn("a:1", "8", 3), false)
	assert.equal(interrupt.withdrawn("a:2", "7", 3), false)
	assert.equal(interrupt.withdrawn("b:1", "7", 3), false)
})

it("keeps the introduction attached and spaces a busy group's five-line answer after the actual send", async () => {
	const { pacer, interrupt, now } = fixture(13900, 35)
	const lines = ["если про тебя:", words(12), words(11), `${words(9)}\n${words(10)}`]
	interrupt("7")
	const parts = pacer.planParts(lines)
	assert.equal(parts.length, 2)
	assert.equal(parts[0], lines.slice(0, 2).join("\n"))
	assert.equal(parts.join("\n"), lines.join("\n"))
	const at: number[] = []
	for (const [i, part] of parts.entries()) {
		await pacer.beforePart(part, parts.slice(i + 1))
		pacer.delivered()
		at.push(now())
	}
	assert.equal(at[0], 13900)
	assert.equal(at[1] - at[0], 6500)
	assert.equal(pacer.waitedMs, 6500)
})

it("reserves gaps across the group budget, merging the tail when generation used it up", async () => {
	const lines = [words(18), words(8), words(5), words(15)]
	for (const elapsed of [9000, 28500, 34000, 45000]) {
		const { pacer, now } = fixture(elapsed, 35)
		const parts = pacer.planParts(lines)
		assert.equal(parts.join("\n"), lines.join("\n"))
		if (elapsed === 9000) assert.equal(parts.length, 4)
		if (elapsed >= 34000) assert.equal(parts.length, 1)
		let last: number | undefined
		for (const [i, part] of parts.entries()) {
			await pacer.beforePart(part, parts.slice(i + 1))
			if (last !== undefined) assert.ok(now() - last >= 1400)
			pacer.delivered()
			last = now()
		}
		assert.ok(now() <= Math.max(elapsed, 35000))
	}
})

it("keeps a minimum across deliveries even after the deadline and when another participant interrupts mid-wait", async () => {
	const interrupt = createReplyInterrupts()
	let time = 5000
	let pending = false
	const pacer = createReplyPacer({
		receivedAt: 0,
		maxSec: 35,
		tempo: 0.5,
		signal: new AbortController().signal,
		interrupted: interrupt("chat"),
		now: () => time,
		typing: async () => {},
		wait: async (ms) => {
			if (pending) {
				pending = false
				time += 100
				interrupt("chat")
				throw new Error("interrupted")
			}
			time += ms
		},
	})
	await pacer.beforePart("мя")
	time += 700
	pacer.delivered()
	pending = true
	await pacer.beforePart(words(12))
	assert.equal(time, 5700 + 6500)
	time = 51000
	pacer.delivered()
	await pacer.beforePart("да")
	assert.ok(time >= 52400 && time < 53400)
	const done = time
	pacer.delivered()
	time += 2500
	await pacer.beforePart("да")
	assert.equal(time, done + 2500)
})

it("a withdrawal or shutdown cuts short an interrupted follow-up, and a zero budget stays off", async () => {
	for (const mode of ["withdraw", "shutdown", "zero"]) {
		const interrupt = createReplyInterrupts()
		const shutdown = new AbortController()
		let time = 0,
			withdrawn = false
		const pacer = createReplyPacer({
			receivedAt: 0,
			maxSec: mode === "zero" ? 0 : 35,
			tempo: 0.5,
			signal: shutdown.signal,
			interrupted: interrupt("chat"),
			now: () => time,
			typing: async () => {},
			withdrawn: () => withdrawn,
			wait: async (ms) => {
				time += ms
				if (mode === "shutdown") shutdown.abort()
				else withdrawn = true
			},
		})
		pacer.delivered()
		interrupt("chat")
		const pending = pacer.beforePart(words(15))
		if (mode === "shutdown") await assert.rejects(pending, TelegramUserbotAbortError)
		else await pending
		assert.equal(time, mode === "zero" ? 0 : 200)
	}
})

it("lets only the same chat wake the turn, including messages arriving during generation", async () => {
	const { pacer, interrupt, indicators } = fixture(0)
	interrupt("8")
	await pacer.beforePart("да")
	assert.ok(indicators.length)
	const before = pacer.waitedMs
	interrupt("7")
	await pacer.beforePart(words(40))
	assert.equal(pacer.waitedMs, before)
})
it("distinguishes a new live input from shutdown while actually sleeping", async () => {
	for (const shutdown of [true, false]) {
		const stop = new AbortController()
		const interrupt = createReplyInterrupts()
		const pacer = createReplyPacer({
			receivedAt: performance.now(),
			signal: stop.signal,
			interrupted: interrupt("7"),
			maxSec: 90,
			typing: async () => {
				queueMicrotask(() => {
					if (shutdown) stop.abort()
					else interrupt("7")
				})
			},
		})
		const pending = pacer.beforePart(words(40))
		if (shutdown) await assert.rejects(pending, TelegramUserbotAbortError)
		else await pending
		assert.ok(pacer.waitedMs < 1500)
	}
})
it("does not wait for, overlap or repeatedly retry broken typing indicators", async () => {
	for (const stuck of [true, false]) {
		let count = 0
		const f = fixture(0, 35, async () => {
			count++
			if (stuck) return new Promise<void>(() => {})
			throw new Error("offline")
		})
		await f.pacer.beforePart(words(40))
		assert.equal(count, 1)
		assert.equal(f.now(), 35000)
	}
})
it("does not dispatch on shutdown or retry formatting after the account stops", async () => {
	const stop = new AbortController()
	let calls = 0
	const client = {
		sendMessage: async () => {
			calls++
			stop.abort()
			throw new Error("ENTITY_BOUNDS_INVALID")
		},
	} as unknown as TelegramClient
	const send = () =>
		sendTextReply(client, resolveConfig({}), "7", "*мя*", {
			applyDelay: false,
			signal: stop.signal,
		})
	await assert.rejects(send(), TelegramUserbotAbortError)
	await assert.rejects(send(), TelegramUserbotAbortError)
	assert.equal(calls, 1)
})
it("leaves other accounts on legacy timing unless enabled and caps the two budgets", () => {
	assert.equal(resolveConfig({}).replyPacing.enabled, false)
	assert.deepEqual(
		resolveConfig({ replyPacing: { enabled: true, maxDirectSec: 180, maxGroupSec: -1 } })
			.replyPacing,
		{ enabled: true, maxDirectSec: 120, maxGroupSec: 0 },
	)
})
