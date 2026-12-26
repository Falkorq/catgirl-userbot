import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { peerCache, resolveHistoryPeer } from "./peer-cache.js"
import {
	type SpamBotProfileInput,
	spamBotBio,
	spamBotChannel,
	spamBotJudgeCandidate,
	spamBotProfile,
} from "./spam-bots.js"

type ChannelCheck = "marked" | "clear" | "unknown"

export type PersonalChannelSource = "bio" | "avatar" | "channel" | "spam"

export type PersonalChannelExtra = {
	comment?: { chatId: string; message: Api.Message }
	bio?: boolean
	avatar?: (user: Api.User) => Promise<ChannelCheck>
	spamJudge?: (input: SpamBotProfileInput) => Promise<boolean>
	onSource?: (source: PersonalChannelSource) => void
	diagnose?: (code: string) => void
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

function normalizeBadgeText(raw: string): string {
	const stripped = raw.replace(
		/\u00ad|\u200b|\u200c|\u200d|\u200e|\u200f|\u2060|\ufeff|[\ufe00-\ufe0f]/gu,
		"",
	)
	let out = ""
	for (const ch of stripped) {
		const cp = ch.codePointAt(0)!
		// Fullwidth digits ０-９
		if (cp >= 0xff10 && cp <= 0xff19) out += String(cp - 0xff10)
		// Mathematical bold/double-struck/sans/mono digits 𝟎-𝟿
		else if (cp >= 0x1d7ce && cp <= 0x1d7ff) out += String((cp - 0x1d7ce) % 10)
		// Circled digits ①-⑨, ⓪
		else if (cp >= 0x2460 && cp <= 0x2468) out += String(cp - 0x245f)
		else if (cp === 0x24ea) out += "0"
		// Plus variants
		else if (ch === "＋" || ch === "➕" || ch === "⁺") out += "+"
		else out += ch
	}
	return out
}

function hasBadge(normalized: string): boolean {
	if (/🔞/u.test(normalized)) return true
	if (/(?<!\d)(?<!\d[.,])18\s*\+(?!\s*[\d+])/u.test(normalized)) return true
	if (/(?<!\d)(?<!\d[.,])18\s*\+\s+(?:20\d\d(?![\d])|\d{1,2}\/\d{1,2})/u.test(normalized))
		return true
	if (/(?<![\p{L}\d+])\+18(?![\d+])/u.test(normalized)) return true
	return false
}

// In a bio an 18+ badge is only a mark when the same text has unambiguous
// NSFW context. "Мне 18+", "18+ студент", "18+ игры" and "18+ арт" are
// ordinary text; a false negative here is safer than a wrongful permanent ban.
const BIO_NSFW_CONTEXT =
	/(?<![\p{L}\p{N}])(?:nsfw|porn\p{L}*|xxx|порн\p{L}*|онлифанс\p{L}*|онли|onlyfans|only\s*fans|только\s+для\s+взрослых|слив(?![\p{L}])\s+(?:фото|приват\p{L}*|порн\p{L}*|видео)|(?:секс|интим|эрот)[- ]?бот\p{L}*|вебкам\p{L}*|проститут\p{L}*|эскортниц\p{L}*|шлю[хш]\p{L}*|похотлив\p{L}*)(?![\p{L}])/iu

function bioMarked(normalized: string): boolean {
	if (/🔞/u.test(normalized)) return true
	const badgeText = normalized
		.replace(
			/(?<![\p{L}\d])(?:node(?:\.?js)?|python|go|java|rust|ubuntu|debian|ios|android|xcode|sdk|api|react|vue|next(?:\.?js)?|postgres(?:ql)?|cuda|php)\s*18\+(?![\d+])/giu,
			" ",
		)
		.replace(/18\+\s*(?:час\p{L}*|лет|год\p{L}*|yrs?|years?|hrs?|hours?|days?|дн\p{L}*)/giu, " ")
		.replace(/(?<![\p{L}\d])dni\s*18\+(?![\d+])/giu, " ")
	if (!hasBadge(badgeText)) return false
	return BIO_NSFW_CONTEXT.test(normalized)
}

// Match the literal badge, including full-width/math digits and plus variants.
// Do not turn other Unicode numerals into a badge or match the tail of a year or a sum.
export function markedTitle(title: string, context: "channel" | "bio" = "channel"): boolean {
	const normalized = normalizeBadgeText(title)
	return context === "bio" ? bioMarked(normalized) : hasBadge(normalized)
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
	if (fullUser.profilePhoto instanceof Api.Photo && fromUser !== fromFull) return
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

// Extra channel details are best-effort: a failure here must never turn a
// clear profile into unknown or marked, because the channel itself was already
// verified by GetChannels.
async function readChannelDetails(
	client: TelegramClient,
	channelId: string,
	linked: bigInt.BigInteger,
	accessHash: bigInt.BigInteger,
	postId: unknown,
	diagnose?: (code: string) => void,
): Promise<{ about: string; postText: string }> {
	let about = ""
	let postText = ""
	try {
		const data = await client.invoke(
			new Api.channels.GetFullChannel({
				channel: new Api.InputChannel({ channelId: linked, accessHash }),
			}),
		)
		const fullChat = data?.fullChat
		if (fullChat instanceof Api.ChannelFull && String(fullChat.id) === channelId)
			about = typeof fullChat.about === "string" ? fullChat.about : ""
	} catch {
		diagnose?.("channel-about-failed")
	}
	if (
		typeof postId === "number" &&
		Number.isSafeInteger(postId) &&
		postId > 0 &&
		postId <= 2_147_483_647
	) {
		try {
			const [post] = await client.getMessages(
				new Api.InputPeerChannel({ channelId: linked, accessHash }),
				{ ids: [postId] },
			)
			if (
				post instanceof Api.Message &&
				post.id === postId &&
				post.peerId instanceof Api.PeerChannel &&
				String(post.peerId.channelId) === channelId
			)
				postText = typeof post.message === "string" ? post.message : ""
		} catch {
			diagnose?.("channel-post-failed")
		}
	}
	return { about, postText }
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
	const bioMarkedText = (about: string | undefined) =>
		markedTitle(about ?? "", "bio") || spamBotBio(about)
	const reread = async (source: "bio" | "avatar", photoId?: string) => {
		const fresh = profile(await read(), userId)
		if (!fresh) return false
		if (hasPersonalPhoto(fresh.author, fresh.fullUser) !== hasPersonalPhoto(author, fullUser))
			return false
		if (source === "bio")
			return fresh.fullUser.about === fullUser.about && bioMarkedText(fresh.fullUser.about)
		if (hasPersonalPhoto(fresh.author, fresh.fullUser)) return false
		return !!photoId && userPhotoId(fresh.author, fresh.fullUser) === photoId
	}
	if (extra?.bio && bioMarkedText(fullUser.about)) {
		if (!(await reread("bio"))) return "unknown"
		extra.onSource?.("bio")
		return "marked"
	}
	const linked = fullUser.personalChannelId
	let result: ChannelCheck = "clear"
	let linkedChannel = false
	let channelTitle = ""
	let channelAbout = ""
	let channelPostText = ""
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
				else if (markedTitle(current.title) || spamBotChannel(current.title, fullUser.about)) {
					extra?.onSource?.("channel")
					return "marked"
				} else {
					linkedChannel = true
					channelTitle = current.title
					const details = await readChannelDetails(
						client,
						id,
						linked,
						accessHash,
						fullUser.personalChannelMessage,
						extra?.diagnose,
					)
					channelAbout = details.about
					channelPostText = details.postText
					const context = [fullUser.about, channelAbout, channelPostText]
						.filter((part): part is string => typeof part === "string" && part.trim().length > 0)
						.join("\n")
					if (
						markedTitle(channelAbout, "bio") ||
						markedTitle(channelPostText, "bio") ||
						spamBotChannel(current.title, context)
					) {
						extra?.onSource?.("channel")
						return "marked"
					}
				}
			}
		}
	}
	if (result === "clear" && extra?.comment) {
		const facts: SpamBotProfileInput = {
			commentText: extra.comment.message.message,
			firstName: author.firstName,
			lastName: author.lastName,
			username: author.username,
			bio: fullUser.about,
			channelTitle: linkedChannel ? channelTitle : undefined,
			channelAbout: linkedChannel ? channelAbout : undefined,
			channelPostText: linkedChannel ? channelPostText : undefined,
			commonChatsCount: fullUser.commonChatsCount,
			premium: author.premium === true,
			hasPhoto: author.photo instanceof Api.UserProfilePhoto || fullUser.personalPhoto != null,
			personalPhoto: hasPersonalPhoto(author, fullUser),
			linkedChannel,
		}
		if (spamBotProfile(facts)) {
			extra.onSource?.("spam")
			return "marked"
		}
		// Deterministic rules stay first and win. The isolated judge only sees
		// comments that pass the narrow candidate prefilter; any rejection or
		// timeout is a clear verdict and never escapes to the caller.
		if (extra.spamJudge && spamBotJudgeCandidate(facts)) {
			let judged = false
			try {
				judged = (await extra.spamJudge(facts)) === true
			} catch {
				judged = false
			}
			if (judged) {
				extra.onSource?.("spam")
				return "marked"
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
