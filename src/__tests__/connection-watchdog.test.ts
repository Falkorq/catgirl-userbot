import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { TelegramClient } from "telegram"

import { connectClient, probeTelegramClient, reconnectTelegramClient } from "../client.js"
import { createConnectionWatchdog } from "../connection-watchdog.js"

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

describe("connection watchdog", () => {
	it("stays quiet while the probe succeeds", async () => {
		let deadCalls = 0
		const watchdog = createConnectionWatchdog({
			probe: async () => true,
			onDead: () => {
				deadCalls += 1
			},
			intervalMs: 60_000,
		})
		try {
			assert.equal(await watchdog.checkNow(), true)
			assert.equal(deadCalls, 0)
		} finally {
			watchdog.stop()
		}
	})

	it("calls onDead only after consecutive failures and resets its counter", async () => {
		const reasons: string[] = []
		const watchdog = createConnectionWatchdog({
			probe: async () => false,
			onDead: (reason) => {
				reasons.push(reason)
			},
			intervalMs: 60_000,
			failuresBeforeDead: 2,
		})
		try {
			assert.equal(await watchdog.checkNow(), false)
			assert.deepEqual(reasons, [])
			assert.equal(await watchdog.checkNow(), false)
			assert.equal(reasons.length, 1)
			assert.match(reasons[0] ?? "", /probe returned false/)

			// After recovery the failure streak starts over.
			assert.equal(await watchdog.checkNow(), false)
			assert.equal(reasons.length, 1)
			assert.equal(await watchdog.checkNow(), false)
			assert.equal(reasons.length, 2)
		} finally {
			watchdog.stop()
		}
	})

	it("resets the failure streak after a successful probe", async () => {
		let deadCalls = 0
		let nextResult = false
		const watchdog = createConnectionWatchdog({
			probe: async () => nextResult,
			onDead: () => {
				deadCalls += 1
			},
			intervalMs: 60_000,
			failuresBeforeDead: 2,
		})
		try {
			await watchdog.checkNow()
			nextResult = true
			assert.equal(await watchdog.checkNow(), true)
			nextResult = false
			await watchdog.checkNow()
			assert.equal(deadCalls, 0)
		} finally {
			watchdog.stop()
		}
	})

	it("treats a hanging probe as a failed probe", async () => {
		const reasons: string[] = []
		const watchdog = createConnectionWatchdog({
			probe: () => new Promise<boolean>(() => {}),
			onDead: (reason) => {
				reasons.push(reason)
			},
			intervalMs: 60_000,
			timeoutMs: 25,
			failuresBeforeDead: 1,
		})
		try {
			const startedAt = Date.now()
			assert.equal(await watchdog.checkNow(), false)
			assert.ok(Date.now() - startedAt < 1000)
			assert.equal(reasons.length, 1)
			assert.match(reasons[0] ?? "", /timed out/)
		} finally {
			watchdog.stop()
		}
	})

	it("treats a throwing probe as a failed probe", async () => {
		const reasons: string[] = []
		const watchdog = createConnectionWatchdog({
			probe: async () => {
				throw new Error("socket is gone")
			},
			onDead: (reason) => {
				reasons.push(reason)
			},
			intervalMs: 60_000,
			failuresBeforeDead: 1,
		})
		try {
			await watchdog.checkNow()
			assert.equal(reasons.length, 1)
			assert.match(reasons[0] ?? "", /socket is gone/)
		} finally {
			watchdog.stop()
		}
	})

	it("stops probing and ignores a late probe result after stop()", async () => {
		let probeCalls = 0
		let deadCalls = 0
		let resolveProbe: (value: boolean) => void = () => {}
		const watchdog = createConnectionWatchdog({
			probe: () => {
				probeCalls += 1
				return new Promise<boolean>((resolve) => {
					resolveProbe = resolve
				})
			},
			onDead: () => {
				deadCalls += 1
			},
			intervalMs: 60_000,
			failuresBeforeDead: 1,
		})
		const inFlight = watchdog.checkNow()
		watchdog.stop()
		resolveProbe(false)
		assert.equal(await inFlight, true)
		assert.equal(deadCalls, 0)

		assert.equal(await watchdog.checkNow(), true)
		assert.equal(probeCalls, 1)
	})

	it("survives a failing recovery handler and can retry later", async () => {
		let deadCalls = 0
		const watchdog = createConnectionWatchdog({
			probe: async () => false,
			onDead: () => {
				deadCalls += 1
				throw new Error("reconnect exploded")
			},
			intervalMs: 60_000,
			failuresBeforeDead: 1,
		})
		try {
			await assert.doesNotReject(watchdog.checkNow())
			await assert.doesNotReject(watchdog.checkNow())
			assert.equal(deadCalls, 2)
		} finally {
			watchdog.stop()
		}
	})

	it("does not fire again once the replacement connection answers probes", async () => {
		let deadCalls = 0
		let probeValue = false
		const watchdog = createConnectionWatchdog({
			probe: async () => probeValue,
			onDead: () => {
				deadCalls += 1
				probeValue = true
			},
			intervalMs: 60_000,
			failuresBeforeDead: 1,
		})
		try {
			await watchdog.checkNow()
			await watchdog.checkNow()
			assert.equal(deadCalls, 1)
		} finally {
			watchdog.stop()
		}
	})
})

type FakeClient = {
	_destroyed?: boolean
	connected: boolean
	invoke: (query: unknown) => Promise<unknown>
	disconnect: () => Promise<void>
	connect: () => Promise<boolean>
}

function asClient(fake: FakeClient): TelegramClient {
	return fake as unknown as TelegramClient
}

function startupClient(connectResult: boolean, connected: boolean, probeSucceeds = true) {
	const calls: string[] = []
	const fake = {
		connected,
		setLogLevel: () => {},
		connect: async () => connectResult,
		invoke: async () => {
			calls.push("probe")
			if (!probeSucceeds) throw new Error("socket closed")
			return { pts: 1 }
		},
		disconnect: async () => {
			calls.push("disconnect")
		},
		destroy: async () => {
			calls.push("destroy")
		},
	}
	return { client: asClient(fake), calls }
}

describe("telegram connection startup", () => {
	it("does not announce a disconnected client even if connect reports success", async () => {
		for (const result of [false, true]) {
			const { client, calls } = startupClient(result, false)
			await assert.rejects(
				connectClient(client, "test", { info: () => calls.push("ready") }),
				/connection could not be established/,
			)
			assert.deepEqual(calls, ["disconnect", "destroy"])
			assert.equal(client._destroyed, true)
		}
	})

	it("accepts a false result only after probing an already connected client", async () => {
		const { client, calls } = startupClient(false, true)
		assert.equal(await connectClient(client, "test", { info: () => calls.push("ready") }), client)
		assert.deepEqual(calls, ["probe", "ready"])
	})

	it("destroys the client when a false result is followed by a failed probe", async () => {
		const { client, calls } = startupClient(false, true, false)
		await assert.rejects(connectClient(client, "test"), /connection could not be established/)
		assert.deepEqual(calls, ["probe", "disconnect", "destroy"])
	})

	it("does not require another round trip after successful initial connection", async () => {
		const { client, calls } = startupClient(true, true)
		assert.equal(await connectClient(client, "test"), client)
		assert.deepEqual(calls, [])
	})
})

describe("telegram connection probe", () => {
	it("returns true when the client answers a lightweight MTProto request", async () => {
		let invoked = 0
		const fake: FakeClient = {
			connected: true,
			invoke: async () => {
				invoked += 1
				return { pts: 1 }
			},
			disconnect: async () => {},
			connect: async () => true,
		}
		assert.equal(await probeTelegramClient(asClient(fake), 200), true)
		assert.equal(invoked, 1)
	})

	it("returns false when GramJS already knows the client is disconnected", async () => {
		let invoked = 0
		const fake: FakeClient = {
			connected: false,
			invoke: async () => {
				invoked += 1
				return {}
			},
			disconnect: async () => {},
			connect: async () => true,
		}
		assert.equal(await probeTelegramClient(asClient(fake), 200), false)
		assert.equal(invoked, 0)
	})

	it("ignores a late response from a client disconnected during the probe", async () => {
		const fake: FakeClient = {
			connected: true,
			invoke: async () => {
				fake.connected = false
				return { pts: 2 }
			},
			disconnect: async () => {},
			connect: async () => true,
		}
		assert.equal(await probeTelegramClient(asClient(fake), 200), false)
	})

	it("returns false when the MTProto request hangs", async () => {
		const fake: FakeClient = {
			connected: true,
			invoke: () => new Promise(() => {}),
			disconnect: async () => {},
			connect: async () => true,
		}
		const startedAt = Date.now()
		assert.equal(await probeTelegramClient(asClient(fake), 25), false)
		assert.ok(Date.now() - startedAt < 1000)
	})

	it("reconnects a silent dead socket in place", async () => {
		const calls: string[] = []
		let answered = false
		const fake: FakeClient = {
			connected: true,
			invoke: async () => {
				calls.push("invoke")
				if (!answered) throw new Error("socket hang up")
				return { pts: 2 }
			},
			disconnect: async () => {
				calls.push("disconnect")
			},
			connect: async () => {
				calls.push("connect")
				answered = true
				return true
			},
		}
		assert.equal(await reconnectTelegramClient(asClient(fake), 200), true)
		assert.deepEqual(calls, ["disconnect", "connect", "invoke"])
	})

	it("checks the live socket when auto-reconnect wins the race", async () => {
		for (const probeSucceeds of [true, false]) {
			const { client, calls } = startupClient(false, true, probeSucceeds)
			assert.equal(await reconnectTelegramClient(client, 200), probeSucceeds)
			assert.deepEqual(calls, ["disconnect", "probe"])
		}
	})

	it("never accepts a timed-out reconnect based on stale connected status", async () => {
		const { client, calls } = startupClient(true, true)
		client.connect = () => new Promise<boolean>(() => {})
		assert.equal(await reconnectTelegramClient(client, 25), false)
		assert.deepEqual(calls, ["disconnect"])
	})

	it("rejects a successful reconnect when GramJS reports a disconnected socket", async () => {
		const { client, calls } = startupClient(true, false)
		assert.equal(await reconnectTelegramClient(client, 200), false)
		assert.deepEqual(calls, ["disconnect"])
	})

	it("reports failure when connect() cannot restore the connection", async () => {
		const fake: FakeClient = {
			connected: false,
			invoke: async () => ({}),
			disconnect: async () => {},
			connect: async () => false,
		}
		assert.equal(await reconnectTelegramClient(asClient(fake), 200), false)
	})

	it("bounds a hanging disconnect during reconnect", async () => {
		let connectCalls = 0
		const fake: FakeClient = {
			connected: true,
			invoke: async () => ({}),
			disconnect: () => new Promise(() => {}),
			connect: async () => {
				connectCalls += 1
				return true
			},
		}
		const startedAt = Date.now()
		const result = await reconnectTelegramClient(asClient(fake), 25)
		assert.ok(Date.now() - startedAt < 1000)
		assert.equal(result, true)
		assert.equal(connectCalls, 1)
	})

	it("does not reconnect a destroyed client", async () => {
		let disconnectCalls = 0
		const fake: FakeClient = {
			_destroyed: true,
			connected: false,
			invoke: async () => ({}),
			disconnect: async () => {
				disconnectCalls += 1
			},
			connect: async () => true,
		}
		assert.equal(await reconnectTelegramClient(asClient(fake), 200), false)
		assert.equal(disconnectCalls, 0)
		await delay(1)
	})
})
