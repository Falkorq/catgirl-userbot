import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { peerCache, resolveHistoryPeer } from "./peer-cache.js"

type ChannelCheck = "marked" | "clear" | "unknown"

export type PersonalChannelExtra = {
	comment?: { chatId: string; message: Api.Message }
	bio?: boolean
	avatar?: (user: Api.User) => Promise<ChannelCheck>
	onSource?: (source: "bio" | "avatar" | "channel") => void
}

async function profileUser(
	client: TelegramClient,
	accountId: string,
	userId: string,
	comment?: PersonalChannelExtra["comment"],
) {
	const m = comment?.message
	if (comment) {
		if (
			!m ||
			!(m.peerId instanceof Api.PeerChannel) ||
			`-100${m.peerId.channelId}` !== comment.chatId ||
			!(m.fromId instanceof Api.PeerUser) ||
			String(m.fromId.userId) !== userId ||
			!Number.isSafeInteger(m.id) ||
			m.id <= 0 ||
			m.out ||
			m.fwdFrom ||
			m.viaBotId ||
			m.post
		)
			return
		const sender = m.sender
		if (sender) {
			if (
				!(sender instanceof Api.User) ||
				String(sender.id) !== userId ||
				sender.self ||
				sender.deleted ||
				sender.bot
			)
				return
			if (!sender.min && bigInt.isInstance(sender.accessHash) && !sender.accessHash.isZero()) {
				const peer = new Api.InputPeerUser({ userId: sender.id, accessHash: sender.accessHash })
				peerCache.set(accountId, userId, peer)
				return new Api.InputUser({ userId: peer.userId, accessHash: peer.accessHash })
			}
		}
	}
	if (!(m?.sender instanceof Api.User && m.sender.min)) {
		try {
			const peer = await resolveHistoryPeer(client, accountId, userId)
			if (!(peer instanceof Api.InputPeerUser) || String(peer.userId) !== userId) return
			if (bigInt.isInstance(peer.accessHash) && !peer.accessHash.isZero())
				return new Api.InputUser({ userId: peer.userId, accessHash: peer.accessHash })
		} catch (error) {
			if (error instanceof Error && error.message === "Telegram history peer type or ID mismatch")
				return
			if (
				!comment ||
				!(error instanceof Error) ||
				!/(?:could not find the input entity|cannot find any entity|USER_ID_INVALID|PEER_ID_INVALID)/iu.test(
					error.message,
				) ||
				Number((error as { seconds?: number }).seconds) > 0
			)
				throw error
		}
	}
	if (!comment || !m || !(m.fromId instanceof Api.PeerUser)) return
	// A min access hash is scoped to the message. Do not use it as an account-wide hash.
	const peer = await resolveHistoryPeer(client, accountId, comment.chatId)
	if (!(peer instanceof Api.InputPeerChannel)) return
	// GramJS resolves GetFullUser.id through getInputEntity first, then converts
	// the peer to InputUserFromMessage. Passing the latter directly fails there.
	return new Api.InputPeerUserFromMessage({ peer, msgId: m.id, userId: m.fromId.userId })
}

// Match the literal badge, including full-width digits and plus. Do not turn
// other Unicode numerals into a badge or match the tail of a year or a sum.
export function markedTitle(title: string): boolean {
	return /🔞|(?<!\p{N})(?<!\p{N}[.,])[1１][8８]\s*[+＋](?!\s*[\p{N}+＋])/u.test(title)
}

type Profile = { fullUser: Api.UserFull; author: Api.User }

function profile(data: Api.users.UserFull | undefined, userId: string): Profile | undefined {
	if (
		!(data?.fullUser instanceof Api.UserFull) ||
		String(data.fullUser.id) !== userId ||
		!Array.isArray(data.users)
	)
		return
	const matches = data.users.filter((u) => String(u?.id) === userId)
	const author = matches[0]
	if (
		matches.length !== 1 ||
		!(author instanceof Api.User) ||
		author.min ||
		author.bot ||
		author.deleted ||
		author.self
	)
		return
	return { fullUser: data.fullUser, author }
}

function userPhotoId(author: Api.User, fullUser: Api.UserFull): string | undefined {
	if (!(author.photo instanceof Api.UserProfilePhoto)) return
	const id = author.photo.photoId
	if (!bigInt.isInstance(id) || id.isZero()) return
	const fromUser = String(id)
	const fromFull =
		fullUser.profilePhoto instanceof Api.Photo ? String(fullUser.profilePhoto.id) : undefined
	if (fullUser.profilePhoto != null && fromUser !== fromFull) return
	return fromUser
}

function hasPersonalPhoto(author: Api.User, fullUser: Api.UserFull): boolean {
	return (
		(author.photo instanceof Api.UserProfilePhoto && author.photo.personal === true) ||
		fullUser.personalPhoto != null
	)
}

function broadcast(chat: Api.TypeChat | undefined, id: string): chat is Api.Channel {
	return (
		chat instanceof Api.Channel &&
		String(chat.id) === id &&
		chat.broadcast === true &&
		!chat.megagroup &&
		!chat.gigagroup &&
		!chat.forum &&
		!chat.min &&
		bigInt.isInstance(chat.accessHash) &&
		!chat.accessHash.isZero() &&
		typeof chat.title === "string" &&
		!!chat.title.trim()
	)
}

/** Check only the verified author's profile. Confirm a positive against a second read. */
export async function readPersonalChannel(
	client: TelegramClient,
	accountId: string,
	userId: string,
	extra?: PersonalChannelExtra,
): Promise<ChannelCheck> {
	if (!accountId.trim() || !/^[1-9]\d*$/u.test(userId) || !Number.isSafeInteger(Number(userId)))
		return "unknown"
	const id = await profileUser(client, accountId, userId, extra?.comment)
	if (!id) return "unknown"
	// Request.resolve mutates its id. Start fresh for a confirming second read.
	const read = () => client.invoke(new Api.users.GetFullUser({ id }))
	const data = await read()
	const first = profile(data, userId)
	if (!first || !Array.isArray(data.chats)) return "unknown"
	const { fullUser, author } = first
	if (
		id instanceof Api.InputPeerUserFromMessage &&
		bigInt.isInstance(author.accessHash) &&
		!author.accessHash.isZero()
	)
		peerCache.set(
			accountId,
			userId,
			new Api.InputPeerUser({ userId: author.id, accessHash: author.accessHash }),
		)
	const reread = async (source: "bio" | "avatar", photoId?: string) => {
		const fresh = profile(await read(), userId)
		if (!fresh) return false
		if (hasPersonalPhoto(fresh.author, fresh.fullUser) !== hasPersonalPhoto(author, fullUser))
			return false
		if (source === "bio")
			return fresh.fullUser.about === fullUser.about && markedTitle(fresh.fullUser.about ?? "")
		if (hasPersonalPhoto(fresh.author, fresh.fullUser)) return false
		return !!photoId && userPhotoId(fresh.author, fresh.fullUser) === photoId
	}
	if (extra?.bio && markedTitle(fullUser.about ?? "")) {
		if (!(await reread("bio"))) return "unknown"
		extra.onSource?.("bio")
		return "marked"
	}
	const linked = fullUser.personalChannelId
	let result: ChannelCheck = "clear"
	if (linked == null) result = fullUser.personalChannelMessage == null ? "clear" : "unknown"
	else {
		if (!bigInt.isInstance(linked) || !linked.isPositive()) return "unknown"
		const id = linked.toString()
		const channels = data.chats.filter((c) => String(c?.id) === id)
		const original = channels[0]
		if (channels.length !== 1 || !broadcast(original, id) || !original.accessHash)
			result = "unknown"
		else {
			const { title, accessHash } = original
			const check = await client.invoke(
				new Api.channels.GetChannels({
					id: [new Api.InputChannel({ channelId: linked, accessHash })],
				}),
			)
			if (
				!Array.isArray(check?.chats) ||
				check.chats.length !== 1 ||
				(check instanceof Api.messages.ChatsSlice && check.count !== 1)
			)
				result = "unknown"
			else {
				const current = check.chats[0]
				if (
					!broadcast(current, id) ||
					!current.accessHash?.equals(accessHash) ||
					current.title !== title
				)
					result = "unknown"
				else if (markedTitle(current.title)) {
					extra?.onSource?.("channel")
					return "marked"
				}
			}
		}
	}
	if (!extra?.avatar) return result
	if (hasPersonalPhoto(author, fullUser)) return result
	const photoId = userPhotoId(author, fullUser)
	if (!photoId) return author.photo instanceof Api.UserProfilePhoto ? "unknown" : result
	const avatar = await extra.avatar(author)
	if (avatar !== "marked") return avatar === "unknown" || result === "unknown" ? "unknown" : "clear"
	if (!(await reread("avatar", photoId))) return "unknown"
	extra.onSource?.("avatar")
	return "marked"
}
