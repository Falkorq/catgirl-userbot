import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { editChannelPost, readChannelPost } from "../channel-edit.js"

const pub = { id: "-10041235", handle: "test_edits", style: "main" as const, automatic: true }
const jpeg = Buffer.from([255, 216, 255, 1, 1, 1, 1, 1, 1, 1, 255, 217])
const sourcePhoto = new Api.Photo({
	id: bigInt(88),
	accessHash: bigInt(1),
	fileReference: Buffer.from([1]),
})
const peerId = new Api.PeerChannel({ channelId: bigInt(41235) })
const defaultRights = new Api.ChatAdminRights({ postMessages: true, editMessages: true })
const post = (values: Record<string, unknown> = {}) =>
	new Api.Message({
		id: 77,
		post: true,
		peerId,
		message: "смотри https://example.com",
		entities: [new Api.MessageEntityUrl({ offset: 7, length: 19 })],
		date: 1,
		...values,
	} as never)

function fixture(initial = post(), rights = defaultRights) {
	const writes: Api.messages.EditMessage[] = []
	let message = initial
	let claims = 0
	let reads = 0
	let stages = 0
	const client = {
		connected: true,
		uploadFile: async () => new Api.InputFile({} as never),
		getEntity: async () =>
			new Api.Channel({
				id: bigInt(41235),
				accessHash: bigInt(1),
				username: pub.handle,
				broadcast: true,
				adminRights: rights,
			}),
		getMessages: async (peer: Api.InputPeerChannel, opts: { ids: number[] }) => {
			assert.ok(peer.channelId.equals(peerId.channelId))
			assert.deepEqual(opts.ids, [77])
			reads++
			return [message]
		},
		invoke: async (r: unknown) => {
			if (r instanceof Api.messages.UploadMedia) {
				stages++
				assert.equal(claims, 0)
				assert.ok(r.media instanceof Api.InputMediaUploadedPhoto)
				return new Api.MessageMediaPhoto({ photo: sourcePhoto })
			}
			assert.ok(r instanceof Api.messages.EditMessage)
			assert.equal(claims, 1)
			assert.equal(r.id, 77)
			assert.ok(r.peer instanceof Api.InputPeerChannel && r.peer.channelId.equals(peerId.channelId))
			// Exercise GramJS's TL wire format, including optional empty captions and entity vectors.
			assert.ok(r.getBytes().length > 0)
			writes.push(r)
			let media = message.media
			if (r.media instanceof Api.InputMediaPhoto) {
				assert.ok(r.media.id instanceof Api.InputPhoto && r.media.id.id.equals(sourcePhoto.id))
				media = new Api.MessageMediaPhoto({ photo: sourcePhoto, spoiler: r.media.spoiler })
			} else if (
				r.media instanceof Api.InputMediaEmpty ||
				(r.noWebpage && media instanceof Api.MessageMediaWebPage)
			)
				media = undefined
			message = post({
				...message.originalArgs,
				message: r.message,
				entities: r.entities?.length ? r.entities : null,
				media,
				editDate: 25,
			})
		},
	} as unknown as TelegramClient
	const target = { client, accountId: "channel-edit-test", publication: pub, messageId: 77 }
	return {
		client,
		writes,
		target,
		edit: {
			...target,
			current: () => true,
			claim: () => {
				claims++
			},
		},
		stats: () => ({ reads, claims, stages, writes: writes.length }),
		replace: (m: Api.Message) => {
			message = m
		},
	}
}

it("reads the exact post and strips visible URLs without creating a message", async () => {
	const f = fixture()
	const expected = await readChannelPost(f.target)
	assert.equal(expected.message, post().message)
	const out = await editChannelPost({ ...f.edit, expected, removeLinks: true })
	assert.equal(out.message, "смотри")
	assert.deepEqual(f.stats(), { reads: 4, claims: 1, stages: 0, writes: 1 })
})

it("turns a preview into a photo on the same post, remapping nested UTF-16 formatting and keeping link labels", async () => {
	const url = "https://example.com"
	const text = `😺 ${url} Юки тут`
	const label = text.indexOf("Юки")
	const f = fixture(
		post({
			message: text,
			media: new Api.MessageMediaWebPage({ webpage: new Api.WebPageEmpty({ id: bigInt(1) }) }),
			entities: [
				new Api.MessageEntityBold({ offset: 0, length: text.length }),
				new Api.MessageEntityCustomEmoji({ offset: 0, length: 2, documentId: bigInt(42) }),
				new Api.MessageEntityUrl({ offset: 3, length: url.length }),
				new Api.MessageEntityTextUrl({ offset: label, length: 3, url: "https://hidden.example" }),
				new Api.MessageEntityItalic({ offset: label, length: 3 }),
			],
		}),
	)
	const out = await editChannelPost({ ...f.edit, removeLinks: true, photo: jpeg })
	assert.equal(out.message, "😺 Юки тут")
	assert.deepEqual(f.stats(), { reads: 3, claims: 1, stages: 1, writes: 1 })
	assert.equal(f.writes[0].noWebpage, true)
	assert.ok(out.media instanceof Api.MessageMediaPhoto)
	assert.deepEqual(
		out.entities?.map((e) => [e.className, e.offset, e.length]),
		[
			["MessageEntityBold", 0, out.message.length],
			["MessageEntityCustomEmoji", 0, 2],
			["MessageEntityItalic", 3, 3],
		],
	)
	const emoji = out.entities?.[1]
	assert.ok(emoji instanceof Api.MessageEntityCustomEmoji)
	assert.equal(String(emoji.documentId), "42")
})

it("accepts GramJS null entities, including captions cleared by replacing a bare link with an image", async () => {
	const f = fixture(post({ message: "https://example.com", entities: null }))
	const expected = await readChannelPost(f.target)
	const out = await editChannelPost({ ...f.edit, expected, removeLinks: true, photo: jpeg })
	assert.equal(out.message, "")
	assert.ok(out.media instanceof Api.MessageMediaPhoto)
	assert.equal(f.writes.length, 1)
})

it("edits a caption without uploading another photo and removes only the requested media", async () => {
	const f = fixture(post({ media: new Api.MessageMediaPhoto({ photo: sourcePhoto }) }))
	const out = await editChannelPost({ ...f.edit, text: "свежий пост" })
	assert.equal(out.message, "свежий пост")
	assert.ok(out.media instanceof Api.MessageMediaPhoto)
	assert.equal(f.writes[0].media, undefined)
	const g = fixture(out)
	const after = await editChannelPost({ ...g.edit, removeMedia: true })
	assert.equal(after.message, "свежий пост")
	assert.ok(!after.media)
	assert.ok(g.writes[0].media instanceof Api.InputMediaEmpty)
})

it("does not overwrite a changed post or a different snapshot with identical text", async () => {
	for (const change of [
		{ message: "другой текст" },
		{ editDate: 3 },
		{ entities: null },
		{ id: 78 },
		{ peerId: new Api.PeerChannel({ channelId: bigInt(99) }) },
		{ media: new Api.MessageMediaPhoto({ photo: sourcePhoto }) },
		{ invertMedia: true },
	]) {
		const f = fixture()
		await assert.rejects(
			editChannelPost({ ...f.edit, expected: post(change), photo: jpeg }),
			/изменился после чтения/u,
		)
		assert.deepEqual(f.stats(), { reads: 1, claims: 0, stages: 0, writes: 0 })
	}
})

it("rechecks the post following upload before claiming a single edit", async () => {
	const f = fixture()
	f.client.uploadFile = async () => {
		f.replace(post({ message: "другой редактор уже поправил" }))
		return new Api.InputFile({} as never)
	}
	await assert.rejects(editChannelPost({ ...f.edit, photo: jpeg }), /изменился во время/u)
	assert.deepEqual(f.stats(), { reads: 2, claims: 0, stages: 1, writes: 0 })
})

it("does not send a second edit when the response is lost or read-back differs", async () => {
	for (const failure of ["timeout", "stale", "photo"]) {
		const f = fixture()
		const invoke = f.client.invoke.bind(f.client)
		f.client.invoke = (async (r: Api.messages.EditMessage) => {
			const res = await invoke(r)
			if (r instanceof Api.messages.EditMessage) {
				if (failure === "timeout") throw Error("timeout")
				if (failure === "stale") f.replace(post())
				else f.replace(post({ message: "смотри", entities: null }))
			}
			return res
		}) as typeof f.client.invoke
		await assert.rejects(
			editChannelPost({ ...f.edit, photo: jpeg, removeLinks: true }),
			failure === "timeout" ? /timeout/u : /не подтвердил/u,
		)
		assert.equal(f.stats().claims, 1)
		assert.equal(f.writes.length, 1)
	}
})

it("refuses grouped posts, wrong peer or channel, missing rights and cancelled requests", async () => {
	const unauthorised = new Api.ChatAdminRights({ postMessages: true })
	for (const f of [
		fixture(post({ groupedId: bigInt(2) })),
		fixture(post({ peerId: new Api.PeerChannel({ channelId: bigInt(99) }) })),
		fixture(post({ post: false })),
		fixture(post({ id: 78 })),
		fixture(post(), unauthorised),
	]) {
		await assert.rejects(editChannelPost({ ...f.edit, removeLinks: true }))
		assert.equal(f.stats().claims, 0)
	}
	const f = fixture()
	await assert.rejects(
		editChannelPost({ ...f.edit, publication: { ...pub, id: "-10041236" }, removeLinks: true }),
	)
	await assert.rejects(editChannelPost({ ...f.edit, current: () => false, removeLinks: true }))
	assert.equal(f.stats().claims, 0)
})
