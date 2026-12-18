import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"

const maxBytes = 1024 * 1024
const maxSide = 1024
const chunkSize = 128 * 1024
const minLong = bigInt("-9223372036854775808")
const maxLong = bigInt("9223372036854775807")

function nonzeroLong(n: unknown): n is bigInt.BigInteger {
	return bigInt.isInstance(n) && !n.isZero() && n.geq(minLong) && n.leq(maxLong)
}

function eligible(
	user: Api.User,
): user is Api.User & { accessHash: bigInt.BigInteger; photo: Api.UserProfilePhoto } {
	return (
		user instanceof Api.User &&
		!user.self &&
		!user.bot &&
		!user.deleted &&
		!user.min &&
		nonzeroLong(user.id) &&
		user.id.isPositive() &&
		user.id.leq(Number.MAX_SAFE_INTEGER) &&
		nonzeroLong(user.accessHash) &&
		user.photo instanceof Api.UserProfilePhoto &&
		!user.photo.personal &&
		nonzeroLong(user.photo.photoId) &&
		Number.isSafeInteger(user.photo.dcId) &&
		user.photo.dcId > 0
	)
}

// Metadata probes can recognize a truncated image just from its header.
function complete(data: Buffer, type: string | undefined) {
	if (type === "image/jpeg")
		return data.length >= 4 && data.readUInt16BE(data.length - 2) === 0xffd9
	if (type === "image/png")
		return data.length >= 12 && data.subarray(-12).toString("hex") === "0000000049454e44ae426082"
	if (type === "image/webp") return data.length >= 12 && data.readUInt32LE(4) + 8 === data.length
	return false
}

/** Read only the current photo visible to this account. Never enumerate older
 * photos or use a contact's locally assigned replacement. No files or URLs.
 * RPC errors, including flood waits, must reach the caller's backoff policy. */
export async function loadAvatarPhoto(
	client: TelegramClient,
	user: Api.User,
): Promise<Buffer | undefined> {
	if (client.connected !== true || !eligible(user)) return
	const {
		id,
		accessHash,
		photo: { photoId, dcId },
	} = user
	const current = () =>
		client.connected === true &&
		eligible(user) &&
		user.id.eq(id) &&
		user.accessHash.eq(accessHash) &&
		user.photo.photoId.eq(photoId) &&
		user.photo.dcId === dcId
	const file = new Api.InputPeerPhotoFileLocation({
		peer: new Api.InputPeerUser({ userId: id, accessHash }),
		photoId,
		big: true,
	})
	const chunks: Buffer[] = []
	let size = 0
	// A full final chunk needs one additional request to distinguish EOF from overflow.
	for await (const chunk of client.iterDownload({
		file,
		dcId,
		requestSize: chunkSize,
		limit: maxBytes / chunkSize + 1,
	})) {
		if (
			!current() ||
			!Buffer.isBuffer(chunk) ||
			chunk.length > chunkSize ||
			size + chunk.length > maxBytes
		)
			return
		if (!chunk.length) break
		size += chunk.length
		chunks.push(chunk)
	}
	if (!size || !current()) return
	const data = Buffer.concat(chunks, size)
	const { detectMime, getImageMetadata } = await import("openclaw/plugin-sdk/media-runtime")
	try {
		if (!complete(data, await detectMime({ buffer: data }))) return
		const meta = await getImageMetadata(data)
		if (
			!meta ||
			![meta.width, meta.height].every((n) => Number.isSafeInteger(n) && n > 0 && n <= maxSide)
		)
			return
		return current() ? data : undefined
	} catch {
		return
	}
}
