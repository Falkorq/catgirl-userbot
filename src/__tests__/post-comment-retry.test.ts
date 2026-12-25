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

const roomId = bigInt(1234567890)
const sourceId = bigInt(1987654321)
const room = `-100${roomId}`
const source = `-100${sourceId}`

function post(id: number, date: number, message: string) {
	const fromId = new Api.PeerChannel({ channelId: sourceId })
	return new Api.Message({
		id,
		date,
		peerId: new Api.PeerChannel({ channelId: roomId }),
		fromId,
		fwdFrom: new Api.MessageFwdHeader({ fromId, channelPost: id + 500, date }),
		message,
	})
}

it("commits the catch-up cursor while a failed post comment waits in its retry store", async () => {
	const workspace = await mkdtemp(join(tmpdir(), "yuki-post-retry-"))
	const storePath = resolveCatchUpStorePath(workspace)
	const now = Math.floor(Date.now() / 1000)
	const missed = post(52, now - 10, "кот забрал коробку")
	const message = new Api.Message({
		id: 53,
		date: now - 5,
		peerId: new Api.PeerChannel({ channelId: roomId }),
		fromId: new Api.PeerUser({ userId: bigInt(28) }),
		message: "обычное обсуждение",
	})
	await saveCatchUpStore(storePath, new Map([[room, 50]]))
	const config = {
		apiId: 1,
		apiHash: "test",
		sessionString: "test",
		mediaRetentionDays: 0,
		inboundDebounceMs: 0,
		socialMemory: { enabled: true },
		autonomy: { enabled: true, chats: [room] },
		groups: {
			[room]: {
				allowFrom: ["*"],
				participation: "smart",
				moderation: false,
				replyToChannelComments: true,
				autoCommentChannelId: source,
				autoCommentFrom: now - 60,
			},
		},
	}
	const cfg = {
		agents: { entries: { userbot: { workspace } } },
		channels: { "telegram-userbot": config },
	}
	const controller = new AbortController()
	const warnings: string[] = []
	const turns: string[] = []
	let drafts = 0
	let receive: ((event: { message: Api.Message }) => Promise<void>) | undefined
	let status = {}
	const peer = new Api.InputPeerChannel({ channelId: roomId, accessHash: bigInt.one })
	const client = {
		connected: true,
		getDialogs: async () => [],
		getMe: async () => new Api.User({ id: bigInt(99), firstName: "Юки" }),
		getInputEntity: async () => peer,
		getEntity: async () => ({ title: "Тест" }),
		getMessages: async (_peer: unknown, query: { ids?: number[]; minId?: number }) => {
			if (query.ids) return [missed, message].filter((m) => query.ids?.includes(m.id))
			if (query.minId === 50) return [message, missed]
			return []
		},
		invoke: async (rpc: unknown) => {
			if (!(rpc instanceof Api.channels.GetFullChannel)) return {}
			return {
				fullChat: new Api.ChannelFull({ id: roomId, linkedChatId: sourceId } as never),
				chats: [
					new Api.Channel({
						id: roomId,
						title: "Тест",
						date: now,
						megagroup: true,
						photo: new Api.ChatPhotoEmpty(),
					}),
				],
			}
		},
		addEventHandler: (fn: typeof receive, event: unknown) => {
			if (event instanceof NewMessage) receive = fn
		},
		removeEventHandler: () => {},
		disconnect: async () => {},
		destroy: async () => {},
	} as unknown as TelegramClient
	const complete: PluginRuntime["llm"]["complete"] = async () => {
		drafts++
		throw new Error("provider temporarily unavailable")
	}
	setTelegramUserbotRuntime({
		config: { current: () => cfg },
		llm: { complete },
		channel: {
			routing: {
				resolveAgentRoute: () => ({
					agentId: "userbot",
					sessionKey: "test",
					accountId: "post-retry",
				}),
			},
			mentions: { buildMentionRegexes: () => [/юки/iu] },
			session: { resolveStorePath: () => workspace, readSessionUpdatedAt: () => undefined },
			reply: {
				resolveEnvelopeFormatOptions: () => ({}),
				formatAgentEnvelope: (input: { body: string }) => input.body,
				finalizeInboundContext: (input: unknown) => input,
			},
		},
	} as unknown as PluginRuntime)
	const gateway = createGatewayAdapter(
		async () => client,
		async ({ ctxPayload }) => {
			turns.push(String(ctxPayload.MessageSid))
		},
		undefined,
		undefined,
		async () => {
			throw new Error("unexpected send")
		},
	)
	const run = gateway.startAccount!({
		cfg,
		account: {
			accountId: "post-retry",
			enabled: true,
			configured: true,
			config: resolveConfig(config),
		},
		abortSignal: controller.signal,
		setStatus: (value: object) => {
			status = value
		},
		getStatus: () => status,
		log: {
			info: () => {},
			warn: (s: string) => warnings.push(s),
			error: (s: string) => warnings.push(s),
		},
	} as never)
	const until = async (check: () => boolean | Promise<boolean>) => {
		const deadline = Date.now() + 8000
		while (!(await check())) {
			if (Date.now() > deadline) assert.fail("Timed out waiting for post comment retry")
			await delay(10)
		}
	}
	try {
		await until(async () => (await loadCatchUpState(storePath)).cursors.get(room) === 53)
		await until(() => warnings.some((line) => /Post comment unavailable/.test(line)))
		const attempts = drafts
		assert.ok(attempts >= 1)
		await delay(100)
		assert.equal((await loadCatchUpState(storePath)).cursors.get(room), 53)
		assert.equal(drafts, attempts, "backoff prevents immediate re-generation")
		assert.deepEqual(turns, [])
	} finally {
		controller.abort()
		await run
		await rm(workspace, { recursive: true, force: true })
	}
})
