import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
	clampConnectionRetries,
	isAbortError,
	raceWithAbort,
	TelegramUserbotAbortError,
	throwIfAborted,
} from "../lifecycle.js"

describe("lifecycle", () => {
	it("resolves a normal operation", async () => {
		assert.equal(await raceWithAbort(Promise.resolve(42)), 42)
	})

	it("rejects immediately when already aborted", async () => {
		const controller = new AbortController()
		controller.abort()
		await assert.rejects(raceWithAbort(Promise.resolve(42), controller.signal), (error) => {
			assert.equal(isAbortError(error), true)
			return true
		})
	})

	it("rejects a pending operation when aborted", async () => {
		const controller = new AbortController()
		const pending = new Promise<number>(() => {})
		const result = raceWithAbort(pending, controller.signal)
		controller.abort()
		await assert.rejects(result, TelegramUserbotAbortError)
	})

	it("does not reject after a successful settle", async () => {
		const controller = new AbortController()
		assert.equal(await raceWithAbort(Promise.resolve("ok"), controller.signal), "ok")
		controller.abort()
	})

	it("throws for an aborted signal", () => {
		const controller = new AbortController()
		controller.abort()
		assert.throws(() => throwIfAborted(controller.signal), TelegramUserbotAbortError)
	})

	it("clamps connection retries to a finite safe range", () => {
		assert.equal(clampConnectionRetries(undefined), 5)
		assert.equal(clampConnectionRetries(0), 1)
		assert.equal(clampConnectionRetries(100), 10)
		assert.equal(clampConnectionRetries(3.9), 3)
		assert.equal(clampConnectionRetries("4"), 4)
	})
})
