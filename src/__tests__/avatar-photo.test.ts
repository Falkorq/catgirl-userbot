import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import { encodePngRgba, resizeToJpeg } from "openclaw/plugin-sdk/media-runtime"
import { Api, TelegramClient } from "telegram"
import { loadAvatarPhoto } from "../avatar-photo.js"

const webp = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64")
const png = encodePngRgba(Buffer.alloc(32 * 32 * 4), 32, 32)
const avatarId = bigInt("9000000000000000011")
const hash = bigInt("-9000000000000000012")
const photo = (patch: Partial<ConstructorParameters<typeof Api.UserProfilePhoto>[0]> = {}) =>
	new Api.UserProfilePhoto({ photoId: avatarId, dcId: 4, ...patch })
const person = (patch: Partial<ConstructorParameters<typeof Api.User>[0]> = {}) =>
	new Api.User({ id: bigInt(17), accessHash: hash, photo: photo(), ...patch })

function clientFor(...chunks: Buffer[]) {
	const state = {
		connected: true,
		calls: [] as Parameters<TelegramClient["iterDownload"]>[0][],
		read: 0,
		onRead: () => {},
	}
	const client = {
		get connected() {
			return state.connected
		},
		async *iterDownload(p: Parameters<TelegramClient["iterDownload"]>[0]) {
			state.calls.push(p)
			for (const chunk of chunks) {
				state.read++
				state.onRead()
				yield chunk
			}
		},
	} as unknown as TelegramClient
	return { client, state }
}

it("pins the exact full user and photo ID in an in-memory request to its DC", async () => {
	const { client, state } = clientFor(png.subarray(0, 32), png.subarray(32))
	assert.deepEqual(await loadAvatarPhoto(client, person()), png)
	assert.equal(state.calls.length, 1)
	const options = state.calls[0]
	assert.equal(options.dcId, 4)
	assert.ok(options.file instanceof Api.InputPeerPhotoFileLocation)
	assert.ok(options.file.peer instanceof Api.InputPeerUser)
	assert.equal(String(options.file.peer.userId), "17")
	assert.equal(String(options.file.peer.accessHash), String(hash))
	assert.equal(String(options.file.photoId), String(avatarId))
	assert.equal(options.file.big, true)
	assert.ok(!("outputFile" in options))
})

it("accepts JPEG and WebP stills and never follows a video, URL, or a thumbnail", async () => {
	const jpeg = await resizeToJpeg({ buffer: png, quality: 80, maxSide: 32 })
	for (const bytes of [jpeg, webp]) {
		const { client } = clientFor(bytes)
		assert.deepEqual(
			await loadAvatarPhoto(
				client,
				person({ photo: photo({ hasVideo: true, strippedThumb: Buffer.from("ignored") }) }),
			),
			bytes,
		)
	}
})

it("skips missing, assigned or invalid photos, partial users and disconnected clients before any RPC", async () => {
	const { client, state } = clientFor(png)
	for (const user of [
		person({ self: true }),
		person({ bot: true }),
		person({ deleted: true }),
		person({ min: true }),
		person({ id: bigInt.zero }),
		person({ id: bigInt(-17) }),
		person({ id: bigInt("9007199254740992") }),
		person({ accessHash: undefined }),
		person({ accessHash: bigInt.zero }),
		person({ photo: undefined }),
		person({ photo: new Api.UserProfilePhotoEmpty() }),
		person({ photo: photo({ personal: true }) }),
		person({ photo: photo({ photoId: bigInt.zero }) }),
		person({ photo: photo({ dcId: 0 }) }),
		person({ photo: photo({ photoId: bigInt("9223372036854775808") }) }),
	]) {
		assert.equal(await loadAvatarPhoto(client, user), undefined)
	}
	state.connected = false
	assert.equal(await loadAvatarPhoto(client, person()), undefined)
	assert.equal(state.calls.length, 0)
})

it("bounds bytes during the download, rejects oversized dimensions and incomplete or non-image bytes", async () => {
	const block = Buffer.alloc(128 * 1024)
	const { state, client } = clientFor(...Array<Buffer>(20).fill(block))
	assert.equal(await loadAvatarPhoto(client, person()), undefined)
	assert.equal(state.read, 9)
	for (const data of [
		Buffer.alloc(0),
		Buffer.from("https://example.invalid/file.jpg"),
		Buffer.from("GIF89a"),
		png.subarray(0, -1),
		webp.subarray(0, -1),
		encodePngRgba(Buffer.alloc(1025 * 4), 1025, 1),
	]) {
		assert.equal(await loadAvatarPhoto(clientFor(data).client, person()), undefined)
	}
})

it("drops a result if identity, photo, visibility or live connection changes in flight", async () => {
	for (const change of ["user", "photo", "personal", "disconnect"]) {
		const { client, state } = clientFor(png)
		const user = person()
		state.onRead = () => {
			if (change === "user") user.id = bigInt(19)
			if (change === "photo") user.photo = photo({ photoId: bigInt(99) })
			if (change === "personal") user.photo = photo({ personal: true })
			if (change === "disconnect") state.connected = false
		}
		assert.equal(await loadAvatarPhoto(client, user), undefined)
	}
})
it("propagates Telegram throttle and RPC errors unchanged", async () => {
	for (const errorMessage of ["FLOOD_WAIT_120", "PHOTO_ID_INVALID"]) {
		const rpcError = Object.assign(Error(errorMessage), { errorMessage })
		const { client, state } = clientFor(png)
		state.onRead = () => {
			throw rpcError
		}
		await assert.rejects(loadAvatarPhoto(client, person()), (e) => e === rpcError)
		assert.equal(state.calls.length, 1)
	}
})

it("uses the installed GramJS iterator with a simulated Telegram sender", async () => {
	const requests: Api.upload.GetFile[] = []
	const client = {
		connected: true,
		_log: { info: () => {}, debug: () => {} },
		getSender: async (dcId: number) => ({ dcId }),
		invokeWithSender: async (req: Api.upload.GetFile, sender: { dcId: number }) => {
			assert.equal(sender.dcId, 4)
			requests.push(req)
			return { bytes: png }
		},
		iterDownload: TelegramClient.prototype.iterDownload,
	} as unknown as TelegramClient
	assert.deepEqual(await loadAvatarPhoto(client, person()), png)
	assert.equal(requests.length, 1)
	assert.ok(requests[0] instanceof Api.upload.GetFile)
	assert.ok(requests[0].location instanceof Api.InputPeerPhotoFileLocation)
	assert.equal(String(requests[0].location.photoId), String(avatarId))
})
