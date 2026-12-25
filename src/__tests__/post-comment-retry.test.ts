import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import bigInt from "big-integer"
import type { PluginRuntime } from "openclaw/plugin-sdk/core"
import { Api, type TelegramClient } from "telegram"
import { NewMessage } from "telegram/events/index.js"
import { loadCatchUpState, resolveCatchUpStorePath, saveCatchUpStore } from "../catchup-store.js"
import { resolveConfig } from "../config.js"
import { createGatewayAdapter, setTelegramUserbotRuntime } from "../index.js"
import { openPostCommentStore, postCommentStorePath } from "../post-comment-store.js"

const roomId = bigInt(1234567890)
const sourceId = bigInt(1987654321)
const room = `-100${roomId}`
const source = `-100${sourceId}`
const accountId = "post-retry"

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

it("commits the catch-up cursor and rehydrates a pending comment retry after restart", async () => {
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
	const warnings: string[] = []
	const turns: string[] = []
	const delivered: Array<{ room: string; root: number; text: string }> = []
	let drafts = 0
	let failDraft = true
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
		if (failDraft) throw new Error("provider temporarily unavailable")
		return {
			agentId: "userbot",
			provider: "opencode-go",
			model: "deepseek-v4.1-flash",
			execution: { mode: "direct-provider", owner: { kind: "provider", id: "opencode-go" } },
			text: JSON.stringify({ text: "кот" }),
			usage: {},
			stopReason: "stop",
			audit: { caller: { kind: "plugin" } },
		}
	}
	setTelegramUserbotRuntime({
		config: { current: () => cfg },
		llm: { complete },
		channel: {
			routing: {
				resolveAgentRoute: () => ({ agentId: "userbot", sessionKey: "test", accountId }),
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
		async (payload, { task, store }) => {
			delivered.push({
				room: task.room,
				root: task.root.id,
				text: payload.content.kind === "text" ? payload.content.text : "",
			})
			if (!(await store.claim(task.key))) return "skipped"
			await store.finish(task.key, task.root.id + 100)
			return "sent"
		},
	)
	const start = () => {
		const controller = new AbortController()
		const run = gateway.startAccount!({
			cfg,
			account: {
				accountId,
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
		return { controller, run }
	}
	const until = async (check: () => boolean | Promise<boolean>) => {
		const deadline = Date.now() + 10_000
		while (!(await check())) {
			if (Date.now() > deadline) assert.fail("Timed out waiting for post comment retry")
			await delay(10)
		}
	}
	let current = start()
	try {
		await until(async () => (await loadCatchUpState(storePath)).cursors.get(room) === 53)
		await until(() => warnings.some((line) => /Post comment unavailable/.test(line)))
		const attempts = drafts
		assert.ok(attempts >= 1)
		await delay(100)
		assert.equal((await loadCatchUpState(storePath)).cursors.get(room), 53)
		assert.equal(drafts, attempts, "backoff prevents immediate re-generation")
		assert.deepEqual(turns, [])
		const ledger = await openPostCommentStore(workspace, accountId)
		assert.equal((await ledger.pendingRetries()).length, 1)

		// Simulate the retry backoff elapsing, then start a fresh gateway on the
		// same workspace and cursor state.
		const db = new DatabaseSync(postCommentStorePath(workspace, accountId))
		try {
			db.exec("UPDATE retries SET next_at=0")
		} finally {
			db.close()
		}
		current.controller.abort()
		await current.run
		failDraft = false
		current = start()
		await until(() => delivered.length === 1)
		assert.deepEqual(delivered, [{ room, root: 52, text: "кот" }])
		assert.equal(ledger.has(`${room}:${source}:post-552`), true)
		await until(async () => (await ledger.pendingRetries()).length === 0)
		assert.equal((await loadCatchUpState(storePath)).cursors.get(room), 53)
		assert.deepEqual(turns, [])
	} finally {
		current.controller.abort()
		await current.run
		await rm(workspace, { recursive: true, force: true })
	}
})
