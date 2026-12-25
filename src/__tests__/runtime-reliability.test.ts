import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { resolveConfig } from "../config.js"
import { createGatewayAdapter, verifyInitiativeRuntimeWithRetry } from "../index.js"

it("retries the one-time initiative model check with backoff until it passes", async () => {
	let attempts = 0
	let passed = 0
	const waits: number[] = []
	const failures: Array<[number, number | undefined]> = []
	const result = await verifyInitiativeRuntimeWithRetry({
		check: async () => {
			attempts++
			if (attempts < 3) throw Object.assign(new Error("flaky provider"), { code: "LLM_RATE_LIMIT" })
		},
		signal: new AbortController().signal,
		delays: [10, 20, 40],
		wait: async (ms) => {
			waits.push(ms)
		},
		onPass: () => {
			passed++
		},
		onFail: (_error, attempt, nextDelayMs) => {
			failures.push([attempt, nextDelayMs])
		},
	})
	assert.equal(result, true)
	assert.equal(attempts, 3)
	assert.deepEqual(waits, [10, 20, 40])
	assert.deepEqual(failures, [
		[1, 20],
		[2, 40],
	])
	assert.equal(passed, 1)
})

it("stops retrying the initiative check when the account aborts", async () => {
	const controller = new AbortController()
	let attempts = 0
	const result = await verifyInitiativeRuntimeWithRetry({
		check: async () => {
			attempts++
			controller.abort()
			throw new Error("aborted")
		},
		signal: controller.signal,
		delays: [0, 0],
		wait: async () => {},
	})
	assert.equal(result, false)
	assert.equal(attempts, 1)
})

it("rejects startAccount after a watchdog reconnect failure and cleans up the client", async () => {
	const workspace = await mkdtemp(join(tmpdir(), "yuki-watchdog-"))
	const calls: string[] = []
	const client = {
		connected: true,
		setLogLevel: () => {},
		getDialogs: async () => [],
		getMe: async () => new Api.User({ id: bigInt(99), firstName: "Юки" }),
		getInputEntity: async () => new Api.InputPeerChat({ chatId: bigInt(42) }),
		getEntity: async () => ({ title: "Тест" }),
		getMessages: async () => [],
		addEventHandler: () => {},
		removeEventHandler: () => {
			calls.push("remove")
		},
		invoke: async () => {
			throw new Error("socket closed")
		},
		disconnect: async () => {
			calls.push("disconnect")
		},
		destroy: async () => {
			calls.push("destroy")
		},
		connect: async () => false,
	} as unknown as TelegramClient
	const config = resolveConfig({
		apiId: 1,
		apiHash: "fixture",
		sessionString: "fixture",
		mediaRetentionDays: 0,
		inboundDebounceMs: 0,
	})
	const cfg = { agents: { entries: { userbot: { workspace } } } }
	const controller = new AbortController()
	const warnings: string[] = []
	let status: Record<string, unknown> = {}
	const gateway = createGatewayAdapter(
		async () => client,
		async () => {},
		undefined,
		undefined,
		undefined,
		{ intervalMs: 1000, timeoutMs: 100, failuresBeforeDead: 1 },
	)
	const run = gateway.startAccount!({
		cfg,
		account: { accountId: "watchdog-test", enabled: true, configured: true, config },
		abortSignal: controller.signal,
		setStatus: (value: object) => {
			status = value as Record<string, unknown>
		},
		getStatus: () => status,
		log: {
			info: () => {},
			warn: (line: string) => warnings.push(line),
			error: (line: string) => warnings.push(line),
		},
	} as never)
	try {
		await assert.rejects(run, /could not be restored after reconnect failed/)
		assert.ok(calls.includes("disconnect"))
		assert.ok(calls.includes("destroy"))
		assert.equal(status.healthState, "degraded")
		assert.ok(
			warnings.some((line) => /reconnect failed; restarting account/.test(line)),
			warnings.join("\n"),
		)
	} finally {
		controller.abort()
		await rm(workspace, { recursive: true, force: true })
	}
})
