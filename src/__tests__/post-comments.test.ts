import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import { Api } from "telegram"
import { resolveConfig } from "../config.js"
import type { PostCommentRetryInput } from "../post-comment-store.js"
import {
	createPostComments,
	type PostTask,
	postOrigin,
	postSource,
	verifyPostLink,
} from "../post-comments.js"

const room = "-1004567",
	source = "-1009876"
const peer = (n: number) => new Api.PeerChannel({ channelId: bigInt(n) })
const start = 1700000000
function root(id = 75, overrides = {}) {
	return new Api.Message({
		id,
		date: start + 30,
		peerId: peer(4567),
		fromId: peer(9876),
		message: "пост",
		fwdFrom: new Api.MessageFwdHeader({
			fromId: peer(9876),
			channelPost: id + 420,
			date: start + 29,
		}),
		...overrides,
	})
}
const policy = () =>
	resolveConfig({
		autonomy: { enabled: true, chats: [room] },
		groups: {
			[room]: {
				allowFrom: ["*"],
				replyToChannelComments: true,
				autoCommentChannelId: source,
				autoCommentFrom: start,
				moderation: false,
			},
		},
	})
it("admits only a named, enabled linked group and rejects wildcard and alias permissions", () => {
	assert.equal(postSource(policy(), room), source)
	for (const i of [0, 1, 2, 3, 4, 5, 6, 7, 8]) {
		const c = policy(),
			g = c.groups[room]
		if (i === 0) c.autonomy.enabled = false
		if (i === 1) c.autonomy.disabledChats = [room]
		if (i === 2) g.enabled = false
		if (i === 3) g.allowFrom = ["5"]
		if (i === 4) g.autoCommentChannelId = room
		if (i === 5) g.autoCommentChannelId = "9876"
		if (i === 6) g.autoCommentFrom = undefined
		if (i === 7) c.groups = { "*": g }
		if (i === 8) g.replyToChannelComments = false
		assert.equal(postSource(c, room), undefined, String(i))
	}
})
it("keeps group-local roots separate from broadcast IDs, repost metadata and regular forwards", () => {
	assert.equal(postOrigin(root(), room, source)?.id, 495)
	const repost = root(75, {
		fwdFrom: new Api.MessageFwdHeader({
			fromId: peer(314),
			channelPost: 11,
			savedFromPeer: peer(9876),
			savedFromMsgId: 271,
			date: start,
		}),
	})
	assert.equal(postOrigin(repost, room, source)?.id, 271)
	for (const extra of [
		{ out: true },
		{ post: true },
		{ fromId: new Api.PeerUser({ userId: bigInt(4) }) },
		{ fromId: peer(313) },
		{ peerId: peer(9876) },
		{ fwdFrom: undefined },
		{ viaBotId: bigInt(8) },
		{ replyTo: new Api.MessageReplyHeader({ replyToMsgId: 51 }) },
	]) {
		assert.equal(postOrigin(root(75, extra), room, source), undefined)
	}
})
function simulate(rows: Api.Message[]) {
	let now = (start + 90) * 1000
	const controller = new AbortController()
	const ledger = new Set<string>()
	const retries = new Map<string, PostCommentRetryInput>()
	const deliveries: PostTask[] = [],
		recent: string[][] = []
	let draft = 0
	const deps: Parameters<typeof createPostComments>[0] = {
		config: policy(),
		signal: controller.signal,
		now: () => now,
		allowed: () => true,
		store: {
			has: (k) => ledger.has(k),
			async claim(k) {
				if (ledger.has(k)) return false
				ledger.add(k)
				return true
			},
			async finish() {},
			async flush() {},
			async pendingRetries() {
				return [...retries.values()].map((entry) => {
					const { key, ...rest } = entry
					return { keyHash: `hash:${key}`, ...rest }
				})
			},
			async saveRetry(entry) {
				retries.set(entry.key, { ...entry })
			},
			async deleteRetry(key) {
				retries.delete(key)
			},
		},
		read: async (_, ids) => rows.filter((r) => ids.includes(r.id)),
		wait: async () => {},
		notify: () => {},
		compose: async (_, prev) => {
			recent.push(prev)
			return `мысль ${++draft}`
		},
		send: async (task, _, allowed) => {
			assert.ok(allowed())
			assert.equal(await deps.store.claim(task.key), true)
			deliveries.push(task)
			return "sent"
		},
	}
	return {
		deps,
		controller,
		deliveries,
		recent,
		retries,
		advance: (s: number) => {
			now += s * 1000
		},
	}
}
it("groups out-of-order album parts even after recovery, and does not drop the next post", async () => {
	const a = [
		root(71, { groupedId: bigInt(-200) }),
		root(72, { groupedId: bigInt(-200) }),
		root(73, { groupedId: bigInt(-200) }),
		root(74),
	]
	const { deps, deliveries, recent } = simulate(a)
	const service = createPostComments(deps)
	const tasks = [2, 1, 2, 3, 0].map((i) => service.accept(a[i], room))
	assert.deepEqual(await Promise.all(tasks), [true, true, true, true, true])
	assert.deepEqual(
		deliveries.map((x) => [x.root.id, x.rows.length]),
		[
			[71, 3],
			[74, 1],
		],
	)
	assert.deepEqual(recent, [[], ["мысль 1"]])
	assert.ok(await createPostComments(deps).accept(a[1], room))
	assert.equal(deliveries.length, 2)
})
it("excludes old, future and pre-activation posts and ignores other chats", async () => {
	const m = root()
	const { deps, advance } = simulate([m])
	const service = createPostComments(deps)
	for (const date of [start - 1, start + 200, NaN, 0])
		assert.equal(service.accept(root(75, { date }), room), undefined)
	assert.equal(service.accept(m, source), undefined)
	advance(86400)
	assert.equal(service.accept(m, room), undefined)
})
it("drops a deleted post and reconsiders edits only after a new read", async () => {
	for (const deleted of [true, false]) {
		const a = [root()]
		const { deps, deliveries, advance } = simulate(a)
		const sc = createPostComments(deps)
		const orig = a[0]
		deps.compose = async () => {
			if (deleted) a.pop()
			else a[0] = root(75, { message: "замена" })
			return "про старую версию"
		}
		assert.equal(await sc.accept(orig, room), deleted)
		assert.equal(deliveries.length, 0)
		if (!deleted) {
			assert.equal(await sc.accept(orig, room), false)
			advance(95)
			deps.compose = async () => "про новую версию"
			assert.ok(await sc.accept(a[0], room))
			assert.equal(deliveries.length, 1)
		}
	}
})
it("rechecks cancellation and room permissions after generation", async () => {
	for (const cancel of [true, false]) {
		const m = root(),
			{ deps, controller, deliveries } = simulate([m])
		deps.compose = async () => {
			if (cancel) controller.abort()
			else deps.allowed = () => false
			return "текст"
		}
		await createPostComments(deps).accept(m, room)
		assert.deepEqual(deliveries, [])
	}
})
it("does not retry an ambiguous send but can recover a transient pre-send failure", async () => {
	const m = root(),
		{ deps, advance } = simulate([m])
	let attempts = 0
	deps.send = async (task) => {
		attempts++
		if (attempts === 1) throw Error("offline")
		await deps.store.claim(task.key)
		throw Error("unknown")
	}
	const service = createPostComments(deps)
	assert.equal(await service.accept(m, room), false)
	advance(100)
	assert.equal(await service.accept(m, room), true)
	assert.equal(await createPostComments(deps).accept(m, room), true)
	assert.equal(attempts, 2)
})

it("keeps a failed comment in its retry store without a new page offer", async () => {
	const m = root(),
		{ deps, advance, deliveries, retries } = simulate([m])
	let attempts = 0
	deps.send = async (task) => {
		attempts++
		if (attempts === 1) throw Error("offline")
		await deps.store.claim(task.key)
		deliveries.push(task)
		return "sent"
	}
	const service = createPostComments(deps)
	assert.equal(await service.accept(m, room), false)
	assert.equal(retries.size, 1)
	advance(30)
	assert.equal(await service.accept(m, room), false)
	assert.equal(attempts, 1)
	advance(70)
	await service.retry()
	assert.equal(attempts, 2)
	assert.equal(deliveries.length, 1)
	assert.equal(retries.size, 0)
	await service.retry()
	assert.equal(attempts, 2)
})

it("restores a persisted retry into a fresh service after restart and delivers after backoff", async () => {
	const m = root(),
		{ deps, advance, deliveries, retries } = simulate([m])
	let attempts = 0
	deps.send = async (task) => {
		attempts++
		if (attempts === 1) throw Error("offline")
		await deps.store.claim(task.key)
		deliveries.push(task)
		return "sent"
	}
	const first = createPostComments(deps)
	assert.equal(await first.accept(m, room), false)
	assert.equal(retries.size, 1)
	const restarted = createPostComments(deps)
	await restarted.restore()
	advance(60)
	await restarted.retry()
	assert.equal(attempts, 1, "backoff still applies after restart")
	advance(40)
	await restarted.retry()
	assert.equal(attempts, 2)
	assert.equal(deliveries.length, 1)
	assert.equal(retries.size, 0)
})

it("rejects an anonymous administrator or a channel set as the default posting identity", async () => {
	const address = new Api.InputPeerChannel({ channelId: bigInt(4567), accessHash: bigInt.one })
	for (const [anonymous, sendAs, ok] of [
		[false, undefined, true],
		[false, new Api.PeerUser({ userId: bigInt(55) }), true],
		[true, undefined, false],
		[false, peer(9876), false],
	] as const) {
		const client = {
			invoke: async () => ({
				fullChat: new Api.ChannelFull({
					id: bigInt(4567),
					linkedChatId: bigInt(9876),
					defaultSendAs: sendAs,
				} as never),
				chats: [
					new Api.Channel({
						id: bigInt(4567),
						megagroup: true,
						adminRights: new Api.ChatAdminRights({ anonymous }),
					} as never),
				],
			}),
		}
		assert.equal(
			await verifyPostLink(client as never, address, room, source, new AbortController().signal),
			ok,
		)
	}
})
