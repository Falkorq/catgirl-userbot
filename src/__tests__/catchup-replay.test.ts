import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import bigInt from "big-integer"
import type { PluginRuntime } from "openclaw/plugin-sdk/core"
import { Api, type TelegramClient } from "telegram"
import { NewMessage } from "telegram/events/index.js"
import { loadCatchUpState, resolveCatchUpStorePath, saveCatchUpStore } from "../catchup-store.js"
import { resolveConfig } from "../config.js"
import { createGatewayAdapter, setTelegramUserbotRuntime } from "../index.js"

const group = "-42"
const otherGroup = "-77"

function message(
	id: number,
	senderId: number,
	text: string,
	date: number,
	chatId = group,
	chatNumeric = 42,
): Api.Message {
	return Object.create(
		Api.Message.prototype,
		Object.getOwnPropertyDescriptors({
			id,
			message: text,
			chatId,
			senderId,
			date,
			sender: new Api.User({ id: bigInt(senderId), firstName: "Собеседник" }),
			peerId: new Api.PeerChat({ chatId: bigInt(chatNumeric) }),
			inputChat: new Api.InputPeerChat({ chatId: bigInt(chatNumeric) }),
		}),
	)
}

function runtime(workspace: string) {
	setTelegramUserbotRuntime({
		channel: {
			routing: {
				resolveAgentRoute: () => ({ agentId: "userbot", sessionKey: "test", accountId: "test" }),
			},
			mentions: { buildMentionRegexes: () => [] },
			session: { resolveStorePath: () => workspace, readSessionUpdatedAt: () => undefined },
			reply: {
				resolveEnvelopeFormatOptions: () => ({}),
				formatAgentEnvelope: (input: { body: string }) => input.body,
				finalizeInboundContext: (input: unknown) => input,
			},
		},
	} as unknown as PluginRuntime)
}

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 6000
	while (!(await check())) {
		if (Date.now() > deadline) assert.fail("Timed out waiting for catch-up")
		await delay(5)
	}
}

it("skips stale group mentions during catch-up but still replays recent ones", async () => {
	const workspace = await mkdtemp(join(tmpdir(), "yuki-replay-stale-"))
	const store = resolveCatchUpStorePath(workspace)
	await saveCatchUpStore(store, new Map([[group, 10]]))
	const now = Math.floor(Date.now() / 1000)
	const old = message(11, 8, "Юки, старый вопрос", now - 3600)
	const recent = message(12, 8, "Юки, свежий вопрос", now - 60)
	const controller = new AbortController()
	const errors: string[] = []
	const turns: string[] = []
	let receive: ((event: { message: Api.Message }) => Promise<void>) | undefined
	let status = {}
	const client = {
		connected: true,
		getDialogs: async () => [],
		getMe: async () => new Api.User({ id: bigInt(99), firstName: "Юки" }),
		getInputEntity: async () => new Api.InputPeerChat({ chatId: bigInt(42) }),
		getEntity: async () => ({ title: "Тест" }),
		getMessages: async (_peer: unknown, query: { minId?: number }) =>
			query.minId === 10 ? [recent, old] : [],
		addEventHandler: (fn: typeof receive, event: unknown) => {
			if (event instanceof NewMessage) receive = fn
		},
		removeEventHandler: () => {},
		invoke: async () => ({}),
		disconnect: async () => {},
		destroy: async () => {},
	} as unknown as TelegramClient
	runtime(workspace)
	const gateway = createGatewayAdapter(
		async () => client,
		async ({ ctxPayload }) => {
			turns.push(String(ctxPayload.RawBody))
		},
	)
	const config = resolveConfig({
		mediaRetentionDays: 0,
		inboundDebounceMs: 0,
		groups: { [group]: { participation: "smart", allowFrom: ["*"], moderation: false } },
	})
	const run = gateway.startAccount!({
		cfg: { agents: { entries: { userbot: { workspace } } } },
		account: { accountId: "replay-stale", enabled: true, configured: true, config },
		abortSignal: controller.signal,
		setStatus: (value: object) => {
			status = value
		},
		getStatus: () => status,
		log: {
			info: () => {},
			warn: (s: string) => errors.push(s),
			error: (s: string) => errors.push(s),
		},
	} as never)
	try {
		await until(async () => (await loadCatchUpState(store)).cursors.get(group) === 12)
		assert.deepEqual(turns, ["Юки, свежий вопрос"])
		assert.equal(errors.length, 0, errors.join("\n"))
	} finally {
		controller.abort()
		await run
		await rm(workspace, { recursive: true, force: true })
	}
})

it("does not let one slow historical mention stall catch-up for another chat", async () => {
	const workspace = await mkdtemp(join(tmpdir(), "yuki-replay-slow-"))
	const store = resolveCatchUpStorePath(workspace)
	await saveCatchUpStore(
		store,
		new Map([
			[group, 10],
			[otherGroup, 20],
		]),
	)
	const now = Math.floor(Date.now() / 1000)
	const slow = message(11, 8, "Юки, медленный вопрос", now - 120, group, 42)
	const fast = message(21, 8, "Юки, быстрый вопрос", now - 120, otherGroup, 77)
	const controller = new AbortController()
	const errors: string[] = []
	const order: string[] = []
	const slowGate = Promise.withResolvers<void>()
	let receive: ((event: { message: Api.Message }) => Promise<void>) | undefined
	let status = {}
	const client = {
		connected: true,
		getDialogs: async () => [],
		getMe: async () => new Api.User({ id: bigInt(99), firstName: "Юки" }),
		getInputEntity: async (peer: unknown) => {
			const raw = peer as { chatId?: unknown } | undefined
			const id =
				raw && typeof raw === "object" && raw.chatId !== undefined
					? String(raw.chatId)
					: String(peer).replace(/[^0-9]/g, "") || "42"
			return new Api.InputPeerChat({ chatId: bigInt(id) })
		},
		getEntity: async () => ({ title: "Тест" }),
		getMessages: async (_peer: unknown, query: { minId?: number }) => {
			if (query.minId === 10) return [slow]
			if (query.minId === 20) return [fast]
			return []
		},
		addEventHandler: (fn: typeof receive, event: unknown) => {
			if (event instanceof NewMessage) receive = fn
		},
		removeEventHandler: () => {},
		invoke: async () => ({}),
		disconnect: async () => {},
		destroy: async () => {},
	} as unknown as TelegramClient
	runtime(workspace)
	const gateway = createGatewayAdapter(
		async () => client,
		async ({ ctxPayload }) => {
			const sid = String(ctxPayload.MessageSid)
			order.push(sid)
			if (sid === "11") await slowGate.promise
		},
	)
	const config = resolveConfig({
		mediaRetentionDays: 0,
		inboundDebounceMs: 0,
		groups: {
			[group]: { participation: "smart", allowFrom: ["*"], moderation: false },
			[otherGroup]: { participation: "smart", allowFrom: ["*"], moderation: false },
		},
	})
	const run = gateway.startAccount!({
		cfg: { agents: { entries: { userbot: { workspace } } } },
		account: { accountId: "replay-slow", enabled: true, configured: true, config },
		abortSignal: controller.signal,
		setStatus: (value: object) => {
			status = value
		},
		getStatus: () => status,
		log: {
			info: () => {},
			warn: (s: string) => errors.push(s),
			error: (s: string) => errors.push(s),
		},
	} as never)
	try {
		await until(() => order.includes("21"))
		assert.ok(order.includes("11"))
		slowGate.resolve()
		await until(async () => {
			const state = await loadCatchUpState(store)
			return state.cursors.get(group) === 11 && state.cursors.get(otherGroup) === 21
		})
		assert.equal(errors.length, 0, errors.join("\n"))
	} finally {
		slowGate.resolve()
		controller.abort()
		await run
		await rm(workspace, { recursive: true, force: true })
	}
})
