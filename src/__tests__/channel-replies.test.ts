import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { createPostReferences } from "../channel-context.js"
import { readPostReplies } from "../channel-replies.js"
import { resolveConfig } from "../config.js"
import { createGroupOperation, type GroupSource } from "../group-operations.js"

const actor = "55",
	room = "-10012345"
const feed = { id: "-10045678", handle: "my_feed", style: "main" as const, automatic: false }
const peer = new Api.PeerChannel({ channelId: bigInt(45678) })
const group = new Api.PeerChannel({ channelId: bigInt(12345) })
const reply = (id: number, top?: number) =>
	new Api.MessageReplyHeader({ replyToMsgId: id, replyToTopId: top })
const make = (id: number, extra = {}) =>
	new Api.Message({
		id,
		date: 1,
		post: true,
		peerId: peer,
		message: `мысль ${id}`,
		...extra,
	} as never)
function fixture(text = "юки прочитай что там ответили https://t.me/my_feed/52") {
	const config = resolveConfig({
		groupOperations: true,
		allowFrom: [actor],
		fullAccessFrom: [actor],
		groups: { [room]: { allowFrom: ["*"] } },
		publications: [feed],
	})
	const cfg = { commands: { allowFrom: { "telegram-userbot": [actor] } } }
	const src: GroupSource = {
		accountId: "rr",
		chatId: room,
		senderId: actor,
		text,
		current: () => ({ config, cfg }),
		message: { id: 90, chatId: room, senderId: actor, message: text } as unknown as Api.Message,
		signal: new AbortController().signal,
	}
	const post = make(52, {
		out: true,
		replies: new Api.MessageReplies({
			comments: true,
			channelId: group.channelId,
			replies: 2,
			repliesPts: 1,
		}),
	})
	const response = make(53, { replyTo: reply(52) })
	const root = make(70, {
		peerId: group,
		post: false,
		fromId: peer,
		fwdFrom: new Api.MessageFwdHeader({ fromId: peer, channelPost: 52, date: 1 }),
	})
	const feedRows = [
		make(55, { replyTo: reply(50) }),
		make(54, { peerId: group, replyTo: reply(52) }),
		response,
		post,
	]
	const comments = [
		make(71, { post: false, peerId: group, replyTo: reply(70) }),
		make(72, { post: false, peerId: group, replyTo: reply(71, 70) }),
		make(73, { post: false, peerId: group, replyTo: reply(42) }),
		make(74, { post: false, peerId: group, replyTo: reply(70), noforwards: true }),
	]
	const sent: unknown[] = []
	const client = {
		connected: true,
		getEntity: async () =>
			new Api.Channel({
				broadcast: true,
				id: peer.channelId,
				accessHash: bigInt(1),
				creator: true,
				username: feed.handle,
			} as never),
		getMessages: async (dest: Api.InputPeerChannel, o: { replyTo?: number; ids?: number[] }) => {
			if (o.ids) return feedRows.filter((m) => o.ids!.includes(m.id))
			if (o.replyTo) {
				assert.ok(dest.channelId.equals(peer.channelId))
				assert.equal(o.replyTo, 52)
				return comments
			}
			return feedRows
		},
		invoke: async (r: Api.messages.GetDiscussionMessage) => {
			assert.ok(r instanceof Api.messages.GetDiscussionMessage)
			assert.equal(r.msgId, 52)
			return {
				messages: [root],
				chats: [new Api.Channel({ id: group.channelId, megagroup: true, left: true } as never)],
			}
		},
		sendMessage: async (_peer: unknown, o: { replyTo: number; message: string }) => {
			sent.push(o)
			return make(56, { out: true, replyTo: reply(o.replyTo), message: o.message })
		},
	} as unknown as TelegramClient
	return { client, post, root, response, sent, src, config, op: createGroupOperation(src) }
}
it("separates direct broadcast replies from comments on the verified discussion root", async () => {
	const { op, client, sent } = fixture()
	const result = await op.execute(client, "read-post-replies", {})
	const t = JSON.parse(result.content[0].text).result
	assert.deepEqual(
		t.broadcast.map((m: Api.Message) => m.id),
		[53],
	)
	assert.deepEqual(
		t.comments.map((m: Api.Message) => m.id),
		[71, 72],
	)
	assert.equal(t.discussion, "verified")
	assert.equal(op.receipt, undefined)
	assert.deepEqual(sent, [])
})
it("does not mistake an unavailable or different discussion for zero comments", async () => {
	const { client, root, post } = fixture()
	root.fwdFrom!.channelPost = 8
	const result = await readPostReplies(
		{
			client,
			accountId: "a",
			publication: feed,
			current: () => true,
			signal: new AbortController().signal,
		},
		post,
	)
	assert.equal(result.discussion, "unavailable")
	assert.equal(result.comments, undefined)
	assert.equal(result.broadcast?.length, 1)
})
it("uses the actual channel post as a reply target, never a comment from a different peer", async () => {
	const { op, client, sent } = fixture("юки ответь в канале на реплай под https://t.me/my_feed/52")
	const answer = { text: "зацепило", chatId: feed.handle, replyTo: 53 }
	await assert.rejects(op.execute(client, "publish", answer))
	await op.execute(client, "read-post-replies", {})
	await assert.rejects(op.execute(client, "publish", { ...answer, replyTo: 71 }))
	await op.execute(client, "publish", answer)
	assert.equal(sent.length, 1)
	assert.equal((sent[0] as Api.Message).replyTo, 53)
	assert.equal(op.confirmedPost?.messageId, 56)
	await assert.rejects(op.execute(client, "publish", answer))
})
it("a recent channel feed binds a reply without a second URL and rejects edits and revoked rights", async () => {
	for (const mode of ["normal", "edit", "revoke"]) {
		const { op, client, response, sent, config } = fixture(
			"юки напиши в @my_feed ответ на последний пост",
		)
		await op.execute(client, "read-channel", { chatId: "main" })
		if (mode === "edit") response.message = "уже другое"
		if (mode === "revoke") config.publications = []
		const p = op.execute(client, "publish", { chatId: "main", text: "монтаж", replyTo: 53 })
		if (mode === "normal") await p
		else await assert.rejects(p)
		assert.equal(sent.length, mode === "normal" ? 1 : 0)
	}
})
it("can follow a reference to a reply to the last confirmed publication without capturing unrelated tasks", () => {
	const f = fixture(),
		refs = createPostReferences()
	refs.remember(f.src, 82, { publication: feed, messageId: 52 })
	const find = (text: string, actor = f.src.senderId) =>
		refs.forTurn({ ...f.src, senderId: actor }, f.config, text, [f.src.message])
	assert.equal(find("тебе там ответили, глянь")?.messageId, 52)
	assert.equal(find("тебе там ответили, глянь", "77"), undefined)
	assert.equal(find("уже всё нормально"), undefined)
	assert.equal(find("так посты сама там прочитай")?.messageId, 52)
	assert.equal(find("юки ответь на вопрос про игру"), undefined)
	assert.equal(find("прочитай ответы в @other_channel"), undefined)
})

it("answers a question about recent replies with the actual responses, without treating it as a new order", async () => {
	const { op, client, sent } = fixture(
		"юки тебе там ответили, почему сама не пишешь https://t.me/my_feed/52",
	)
	const result = await op.execute(client, "read-post", {})
	const post = JSON.parse(result.content[0].text)
	assert.equal(post.replies.broadcast[0].id, 53)
	assert.equal(post.replies.comments.length, 2)
	await assert.rejects(op.execute(client, "edit-post", { text: "не тот запрос" }))
	await assert.rejects(op.execute(client, "publish", { replyTo: 53, text: "не тот запрос" }))
	assert.deepEqual(sent, [])
})

it("keeps a failed comment lookup distinct from an empty verified thread and never requests unrelated group history", async () => {
	for (const mode of ["denied", "empty", "wrong"]) {
		const { client, post } = fixture()
		let reads = 0
		client.getMessages = (async (dest: Api.InputPeerChannel, o: { replyTo?: number }) => {
			if (!dest.channelId.equals(peer.channelId)) throw Error("unexpected group read")
			reads++
			if (!o.replyTo) return [post]
			if (mode === "denied") throw Error("CHANNEL_PRIVATE")
			if (mode === "wrong") return [make(90, { peerId: group, post: false, replyTo: reply(42) })]
			return []
		}) as never
		const result = await readPostReplies(
			{
				client,
				accountId: "a",
				publication: feed,
				current: () => true,
				signal: new AbortController().signal,
			},
			post,
		)
		assert.equal(reads, 2)
		assert.equal(result.discussion, mode === "empty" ? "verified" : "unavailable")
		assert.deepEqual(result.comments, mode === "empty" ? [] : undefined)
	}
})
