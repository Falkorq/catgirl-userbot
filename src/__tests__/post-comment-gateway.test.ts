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
import { openPostCommentStore } from "../post-comment-store.js"

const roomId = bigInt(1234567890)
const sourceId = bigInt(1987654321)
const room = `-100${roomId}`
const source = `-100${sourceId}`
const accountId = "post-test"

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

it("intercepts linked auto-forwards on catch-up and live updates, replying once per new group root", async () => {
	const workspace = await mkdtemp(join(tmpdir(), "yuki-post-gateway-"))
	const store = resolveCatchUpStorePath(workspace)
	const now = Math.floor(Date.now() / 1000)
	const old = post(51, now - 120, "Юки, старая публикация")
	const missed = post(52, now - 10, "кот забрал коробку")
	const live = post(53, now, "а теперь и кресло")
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
	await saveCatchUpStore(store, new Map([[room, 50]]))
	const controller = new AbortController()
	const warnings: string[] = []
	const turns: string[] = []
	const drafts: unknown[] = []
	const delivered: unknown[] = []
	const readIds: number[][] = []
	let receive: ((event: { message: Api.Message }) => Promise<void>) | undefined
	let status = {}
	let scans = 0
	let links = 0
	const peer = new Api.InputPeerChannel({ channelId: roomId, accessHash: bigInt.one })
	const client = {
		connected: true,
		getDialogs: async () => [],
		getMe: async () => new Api.User({ id: bigInt(99), firstName: "Юки" }),
		getInputEntity: async () => peer,
		getEntity: async () => ({ title: "Тест" }),
		getMessages: async (_peer: unknown, query: { ids?: number[]; minId?: number }) => {
			if (query.ids) {
				readIds.push(query.ids)
				return [old, missed, live].filter((m) => query.ids?.includes(m.id))
			}
			if (query.minId === 50) {
				scans++
				return [old, missed]
			}
			return []
		},
		invoke: async (rpc: unknown) => {
			if (!(rpc instanceof Api.channels.GetFullChannel)) return {}
			links++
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
	const complete: PluginRuntime["llm"]["complete"] = async (req) => {
		const body = JSON.parse(req.messages[0].content)
		drafts.push([req.purpose, body])
		return {
			agentId: "userbot",
			provider: "opencode-go",
			model: "deepseek-v4.1-flash",
			execution: { mode: "direct-provider", owner: { kind: "provider", id: "opencode-go" } },
			text: JSON.stringify({ text: body.text === missed.message ? "его дом" : "а ты где" }),
			usage: {},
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
		async (p, { task, store }) => {
			delivered.push([
				p.chatId,
				p.replyToId,
				task.source,
				task.root.id,
				p.content,
				p.stillCurrent(),
			])
			if (!(await store.claim(task.key))) return "skipped"
			await store.finish(task.key, task.root.id + 100)
			return "sent"
		},
	)
	const run = gateway.startAccount!({
		cfg,
		account: { accountId, enabled: true, configured: true, config: resolveConfig(config) },
		abortSignal: controller.signal,
		setStatus: (value: object) => {
			status = value
		},
		getStatus: () => status,
		log: { warn: (s: string) => warnings.push(s), error: (s: string) => warnings.push(s) },
	} as never)
	async function until(check: () => boolean | Promise<boolean>) {
		const deadline = Date.now() + 15_000
		while (!(await check())) {
			if (warnings.length || Date.now() > deadline)
				assert.fail(JSON.stringify({ warnings, drafts, delivered, scans, links, turns, readIds }))
			await delay(15)
		}
	}
	try {
		await until(() => scans > 0 && drafts.length > 0)
		assert.ok(receive)
		await receive({ message: missed })
		await receive({ message: live })
		await receive({ message: live })
		await until(async () => (await loadCatchUpState(store)).recent.get(room)?.has(live.id) === true)
		await receive({ message: missed })
		await receive({ message: live })
		assert.deepEqual(
			turns,
			[],
			"channel copies must bypass ordinary conversation and command handling",
		)
		assert.deepEqual(warnings, [])
		assert.ok(links >= 3, "verify at startup and before generating each comment")
		assert.deepEqual(readIds, [[52], [52], [53], [53]])
		assert.deepEqual(drafts, [
			["yuki-channel-post-comment", { text: missed.message, media: [], visual: [] }],
			["yuki-channel-post-comment", { text: live.message, media: [], visual: [] }],
		])
		assert.deepEqual(delivered, [
			[room, 52, source, 52, { kind: "text", text: "его дом" }, true],
			[room, 53, source, 53, { kind: "text", text: "а ты где" }, true],
		])
		const ledger = await openPostCommentStore(workspace, accountId)
		assert.equal(ledger.has(`${room}:${source}:post-551`), false)
		assert.equal(ledger.has(`${room}:${source}:post-552`), true)
		assert.equal(ledger.has(`${room}:${source}:post-553`), true)
	} finally {
		controller.abort()
		await run
		await rm(workspace, { recursive: true, force: true })
	}
})
