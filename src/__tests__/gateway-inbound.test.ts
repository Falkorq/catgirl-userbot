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
import { UpdateConnectionState } from "telegram/network/index.js"
import { loadCatchUpState, resolveCatchUpStorePath, saveCatchUpStore } from "../catchup-store.js"
import { resolveConfig } from "../config.js"
import { createGatewayAdapter, setTelegramUserbotRuntime } from "../index.js"
import { resolveYukiStatePaths } from "../state.js"

const group = "-42"

function message(id: number, senderId: number, text: string, extra = {}): Api.Message {
	return Object.create(
		Api.Message.prototype,
		Object.getOwnPropertyDescriptors({
			id,
			message: text,
			chatId: group,
			senderId,
			date: Math.floor(Date.now() / 1000) + id,
			sender: new Api.User({ id: bigInt(senderId), firstName: "Собеседник" }),
			peerId: new Api.PeerChat({ chatId: bigInt(42) }),
			inputChat: new Api.InputPeerChat({ chatId: bigInt(42) }),
			...extra,
		}),
	)
}

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 4000
	while (!(await check())) {
		if (Date.now() > deadline) assert.fail("Timed out waiting for the synthetic gateway")
		await delay(5)
	}
}

it("recovers only missed requests, then keeps mentions and replies ahead of live chatter", async () => {
	const workspace = await mkdtemp(join(tmpdir(), "yuki-gateway-"))
	const cfg = { agents: { entries: { userbot: { workspace } } } }
	assert.equal(resolveYukiStatePaths(cfg as never).workspaceDir, workspace)
	const store = resolveCatchUpStorePath(workspace)
	await saveCatchUpStore(
		store,
		new Map([
			[group, 97],
			["-77", 123],
		]),
	)
	const controller = new AbortController()
	const gate = Promise.withResolvers<void>()
	const errors: string[] = []
	const turns: Record<string, unknown>[] = []
	const historyReads: number[] = []
	let receive: ((event: { message: Api.Message }) => Promise<void>) | undefined
	let connection: ((event: UpdateConnectionState) => Promise<void>) | undefined
	let status = {}
	let failOnce = true
	const client = {
		connected: true,
		getDialogs: async () => [],
		getMe: async () => new Api.User({ id: bigInt(99), firstName: "Юки" }),
		getInputEntity: async () => new Api.InputPeerChat({ chatId: bigInt(42) }),
		getEntity: async () => ({ title: "Тест" }),
		getMessages: async (_peer: unknown, query: { minId?: number; ids?: number[] }) => {
			if (query.minId) {
				historyReads.push(query.minId)
				if (query.minId === 104) return [message(110, 7, "Юки, второй вопрос")]
				return [
					message(104, 7, "ясно"),
					message(103, 8, "/warn 123"),
					message(102, 7, "Юки, где список?"),
					message(101, 8, "старый разговор"),
					message(100, 8, "Юки"),
					message(99, 8, "ой"),
					message(98, 8, "такой же как юи", { replyTo: { replyToMsgId: 77 } }),
				]
			}
			if (query.ids?.includes(77)) return [message(77, 6, "другой собеседник")]
			if (query.ids) return [message(90, 99, "уточни", { out: true })]
			return [message(89, 8, "раньше"), message(88, 8, "/history")]
		},
		addEventHandler: (fn: typeof receive, event: unknown) => {
			if (event instanceof NewMessage) receive = fn
			else connection = fn as unknown as typeof connection
		},
		removeEventHandler: () => {},
		invoke: async () => ({}),
		disconnect: async () => {},
		destroy: async () => {},
	} as unknown as TelegramClient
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
				finalizeInboundContext: (input: { MessageSid: string }) => {
					if (input.MessageSid === "110" && failOnce) {
						failOnce = false
						throw new Error("synthetic preparation failure")
					}
					return input
				},
			},
		},
	} as unknown as PluginRuntime)
	const gateway = createGatewayAdapter(
		async () => client,
		async ({ ctxPayload }) => {
			turns.push(ctxPayload as unknown as Record<string, unknown>)
			if (ctxPayload.MessageSid === "105") await gate.promise
		},
	)
	const config = resolveConfig({
		mediaRetentionDays: 0,
		inboundDebounceMs: 0,
		groups: { [group]: { participation: "always", allowFrom: ["*"], moderation: true } },
	})
	const run = gateway.startAccount!({
		cfg,
		account: { accountId: "test", enabled: true, configured: true, config },
		abortSignal: controller.signal,
		setStatus: (value: object) => {
			status = value
		},
		getStatus: () => status,
		log: { error: (s: string) => errors.push(s), warn: (s: string) => errors.push(s) },
	} as never)
	try {
		await until(async () => (await loadCatchUpState(store)).cursors.get(group) === 104)
		assert.deepEqual(historyReads, [97])
		assert.ok(
			turns.some((turn) => turn.MessageSid === "100"),
			"a recovered message ending in юи is not a юки typo correction",
		)
		assert.deepEqual(
			turns.map((t) => t.MessageSid),
			["100", "102"],
		)
		assert.ok(receive)
		await receive({ message: message(102, 7, "Юки, где список?") })
		await receive({ message: message(105, 9, "Юки, первый вопрос") })
		await until(() => turns.length === 3)
		const request = `Юки, ${"важная деталь ".repeat(30)}\nдай именно 15 вариантов`
		await receive({ message: message(106, 7, request) })
		await receive({ message: message(107, 8, "продолжай", { replyTo: { replyToMsgId: 90 } }) })
		await receive({ message: message(108, 6, "ага") })
		await receive({ message: message(109, 5, "ок") })
		await until(async () => (await loadCatchUpState(store)).recent.get(group)?.has(108) === true)
		gate.resolve()
		await until(() => turns.length === 6)
		assert.deepEqual(
			turns.map((t) => t.MessageSid),
			["100", "102", "105", "106", "107", "109"],
		)
		assert.equal(turns[3].RawBody, request)
		assert.equal(turns[3].CommandBody, request)
		assert.ok(String(turns[3].BodyForAgent).endsWith(request))
		assert.equal(turns[4].WasMentioned, true)
		assert.equal(turns[4].ReplyToBody, "уточни")
		assert.equal(turns[5].WasMentioned, false)
		assert.equal(errors.length, 0, errors.join("\n"))
		await until(async () => (await loadCatchUpState(store)).recent.get(group)?.has(109) === true)
		assert.ok(connection)
		const connected = new UpdateConnectionState(UpdateConnectionState.connected)
		const disconnected = new UpdateConnectionState(UpdateConnectionState.disconnected)
		await connection(connected)
		await delay(10)
		assert.deepEqual(historyReads, [97], "healthy keepalives must not start another scan")
		await connection(disconnected)
		await connection(connected)
		await until(() => errors.some((error) => error.includes("synthetic preparation failure")))
		assert.equal((await loadCatchUpState(store)).cursors.get(group), 104)
		await connection(disconnected)
		await connection(connected)
		await until(async () => (await loadCatchUpState(store)).cursors.get(group) === 110)
		assert.deepEqual(historyReads, [97, 104, 104])
		assert.equal(turns.filter((turn) => turn.MessageSid === "110").length, 1)
	} finally {
		gate.resolve()
		controller.abort()
		await run
		await rm(workspace, { recursive: true, force: true })
	}
})
