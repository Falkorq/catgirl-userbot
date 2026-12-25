import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { channelPostRef, createPostReferences } from "../channel-context.js"
import { resolveConfig } from "../config.js"
import { createGroupOperation } from "../group-operations.js"

const room = { chatId: "-10012345", senderId: "55" }
const publication = { id: "-10044444", handle: "my_feed", automatic: true, style: "main" as const }
const target = { publication, messageId: 123 }
const url = "https://t.me/my_feed/123"
const config = resolveConfig({
	groupOperations: true,
	groups: { [room.chatId]: { allowFrom: ["*"] } },
	allowFrom: [room.senderId],
	fullAccessFrom: [room.senderId],
	publications: [publication],
})
const cfg = { commands: { allowFrom: { "telegram-userbot": [room.senderId] } } }
const message = (extra = {}) => ({ ...room, id: 33, ...extra }) as unknown as Api.Message
const reply = message({ replyTo: { replyToMsgId: 32 } })
const hidden = (address: string) =>
	new Api.MessageEntityTextUrl({ offset: 0, length: 4, url: address })

it("accepts a single public, private, embedded or repeated link and never follows a preview or a conflicting link", () => {
	for (const text of [
		url,
		`вот:${url}`,
		"telegram.me/s/My_Feed/123?single",
		"t.me/c/44444/123",
		`${url} ${url}`,
	])
		assert.deepEqual(channelPostRef(config, text), target)
	assert.deepEqual(channelPostRef(config, "тут", [message({ entities: [hidden(url)] })]), target)
	for (const [text, extra] of [
		[`${url} t.me/my_feed/124`, {}],
		[url, { entities: [hidden("t.me/other_feed/100")] }],
		["тут", { entities: [hidden("t.me/my_feed/124?comment=50")] }],
		[url, { fwdFrom: {} }],
		[url, { replyTo: { quoteText: "подпись" } }],
		[`${url}?comment=100`, {}],
		["t.me/c/11111/123", {}],
		["t.me/my_feed/3000000000", {}],
	] as const)
		assert.equal(channelPostRef(config, text, [message(extra)], target), undefined)
	assert.equal(
		channelPostRef(config, "привет", [message({ media: { webpage: { url } } })]),
		undefined,
	)
})

it("binds only the actual replied-to post link or the same sender's confirmed receipt in the same topic", () => {
	let now = 100
	const store = createPostReferences(() => now)
	const forTurn = (parent: Api.Message, s = room, text = "причеши заголовок") =>
		store.forTurn(s, config, text, [reply], parent)
	const receipt = message({ id: 32, out: true })
	assert.equal(forTurn(receipt), undefined)
	assert.deepEqual(forTurn(message({ id: 32, message: url })), target)
	assert.deepEqual(forTurn(message({ id: 32, message: "вот", entities: [hidden(url)] })), target)
	for (const extra of [{ id: 31 }, { chatId: "-10033333" }, { viaBotId: 1 }, { fwdFrom: {} }])
		assert.equal(forTurn(message({ id: 32, message: url, ...extra })), undefined)
	store.remember(room, 32, target)
	assert.deepEqual(forTurn(receipt), target)
	assert.deepEqual(forTurn(receipt, room, "лучше вот этот t.me/my_feed/321"), {
		...target,
		messageId: 321,
	})
	assert.equal(forTurn(receipt, room, "другой t.me/another/3"), undefined)
	assert.equal(forTurn(receipt, { ...room, senderId: "56" }), undefined)
	assert.equal(store.resolve({ ...room, threadId: 1 }, 32, config), undefined)
	assert.equal(store.resolve({ ...room, chatId: "-10099999" }, 32, config), undefined)
	now += 600000
	assert.equal(forTurn(receipt), undefined)
	store.remember(room, 32, target)
	assert.equal(store.resolve(room, 32, { ...config, publications: [] }), undefined)
})

function fixture(text: string) {
	const changes: Api.messages.EditMessage[] = []
	let post = new Api.Message({
		post: true,
		id: 123,
		peerId: new Api.PeerChannel({ channelId: bigInt(44444) }),
		date: 123,
		message: "фото https://example.com",
		entities: [new Api.MessageEntityUrl({ offset: 5, length: 19 })],
	})
	const photo = new Api.MessageMediaPhoto({
		photo: new Api.Photo({
			id: bigInt(1234),
			accessHash: bigInt.one,
			fileReference: Buffer.from([1]),
		} as never),
	})
	const client = {
		connected: true,
		getEntity: async () =>
			new Api.Channel({
				id: bigInt(44444),
				username: "my_feed",
				accessHash: bigInt(42),
				broadcast: true,
				creator: true,
			} as never),
		getMe: async () =>
			new Api.User({
				self: true,
				id: bigInt(9),
				photo: new Api.UserProfilePhoto({ photoId: bigInt(8), dcId: 1 }),
			}),
		downloadProfilePhoto: async () => Buffer.from([255, 216, 255, 1, 1, 1, 1, 1, 1, 1, 255, 217]),
		uploadFile: async () => new Api.InputFile({} as never),
		getMessages: async () => [post],
		invoke: async (r: Api.messages.EditMessage | Api.messages.UploadMedia) => {
			if (r instanceof Api.messages.UploadMedia) return photo
			assert.ok(r instanceof Api.messages.EditMessage)
			changes.push(r)
			post = new Api.Message({
				...post.originalArgs,
				message: r.message,
				entities: r.entities,
				media: r.media ? photo : post.media,
			} as never)
		},
	} as unknown as TelegramClient
	const op = createGroupOperation({
		...room,
		accountId: "edit_fixture",
		text,
		message: message({ message: text }),
		current: () => ({ config, cfg }),
		signal: new AbortController().signal,
	})
	return {
		client,
		op,
		changes,
		concurrentChange: () => {
			post = new Api.Message({ ...post.originalArgs, message: "новый текст от редактора" } as never)
		},
	}
}
it("reads the original and replaces a link with the account photo in one edit, without publishing a copy", async () => {
	const { client, op, changes } = fixture(
		`юки ${url} с этого поста удали ссылку и прикрепи своё селфи`,
	)
	assert.equal(op.autoAvatar, false)
	const data = await op.execute(client, "read-post", {})
	assert.match(data.content[0].text, /example\.com/)
	assert.equal(op.receipt, undefined)
	assert.deepEqual(op.confirmedPost, target)
	await assert.rejects(op.execute(client, "edit-post", { messageId: 124, text: "чужой" }))
	await op.execute(client, "edit-post", { removeLinks: true, photo: "selfie" })
	assert.equal(changes.length, 1)
	assert.equal(changes[0].id, 123)
	assert.equal(changes[0].message, "фото")
	assert.ok(changes[0].media instanceof Api.InputMediaPhoto)
	assert.ok(op.receipt)
	await assert.rejects(op.execute(client, "edit-post", { text: "повтор" }))
})
it("does not overwrite an editor's concurrent change between the agent read and edit calls", async () => {
	const { client, op, changes, concurrentChange } = fixture(`подправь концовку ${url}`)
	await op.execute(client, "read-post", {})
	concurrentChange()
	await assert.rejects(op.execute(client, "edit-post", { text: "новая концовка" }), /изменился/)
	assert.equal(changes.length, 0)
})
it("can inspect the post when the speaker explicitly asks not to change it", async () => {
	const { client, op, changes } = fixture(
		`почему ты так написала? только посмотри, не меняй ${url}`,
	)
	assert.ok((await op.execute(client, "read-post", {})).details.confirmed)
	await assert.rejects(op.execute(client, "edit-post", { text: "правка" }))
	assert.equal(changes.length, 0)
})
it("keeps a bare link and opinion request read-only even after fetching untrusted text", async () => {
	for (const text of [url, `юки, как тебе пост? ${url}`]) {
		const { client, op, changes } = fixture(text)
		assert.ok((await op.execute(client, "read-post", {})).details.confirmed)
		await assert.rejects(op.execute(client, "edit-post", { text: "другой текст" }))
		assert.equal(changes.length, 0)
	}
})

it("edits only the requested field when another part of the post must stay as it is", async () => {
	const one = fixture(`юки текст не меняй, только добавь своё селфи ${url}`)
	await one.op.execute(one.client, "read-post", {})
	await assert.rejects(
		one.op.execute(one.client, "edit-post", { text: "переписано", photo: "selfie" }),
	)
	await one.op.execute(one.client, "edit-post", { photo: "selfie" })
	assert.equal(one.changes.length, 1)
	assert.equal(one.changes[0].message, "фото https://example.com")
	const two = fixture(`юки фото не трогай, сделай подпись покороче ${url}`)
	await assert.rejects(two.op.execute(two.client, "edit-post", { photo: "selfie" }))
	await two.op.execute(two.client, "edit-post", { text: "весна" })
	assert.equal(two.changes.length, 1)
	assert.equal(two.changes[0].media, undefined)
})
