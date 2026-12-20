import { Api, type TelegramClient } from "telegram"
import { sourceChannel } from "./comment-thread.js"
import type { Publication } from "./config.js"
import { localReplyId } from "./inbound-turns.js"
import { raceWithAbort } from "./lifecycle.js"
import { publisherPeer } from "./publications.js"

export type PostLine = {
	id: number
	text: string
	byAccount: boolean
	replyTo?: number
	media?: string
}
function view(m: Api.Message): PostLine {
	return {
		id: m.id,
		text: (m.message ?? "").slice(0, 600),
		byAccount: !!m.out,
		replyTo: localReplyId(m),
		media: m.media?.className,
	}
}
const belongs = (m: Api.Message, id: string) =>
	m instanceof Api.Message &&
	m.peerId instanceof Api.PeerChannel &&
	`-100${m.peerId.channelId}` === id &&
	Number.isSafeInteger(m.id) &&
	m.id > 0 &&
	!m.noforwards
export function directChannelReplies(posts: Api.Message[], publication: Publication, root: number) {
	return posts.filter(
		(m) =>
			belongs(m, publication.id) &&
			m.post &&
			m.id > root &&
			localReplyId(m) === root &&
			!m.replyTo?.forumTopic &&
			!m.viaBotId,
	)
}
type Source = {
	client: TelegramClient
	accountId: string
	publication: Publication
	current: () => boolean
	signal: AbortSignal
}
export async function readChannelFeed(o: Source) {
	const sig = AbortSignal.any([o.signal, AbortSignal.timeout(8000)])
	const peer = await raceWithAbort(publisherPeer(o.client, o.accountId, o.publication), sig)
	if (!o.current()) throw Error("Запрос устарел")
	const posts = await raceWithAbort(o.client.getMessages(peer, { limit: 24 }), sig)
	if (!o.current()) throw Error("Запрос устарел")
	return posts
		.filter((m) => belongs(m, o.publication.id) && m.post)
		.slice(0, 12)
		.map(view)
}

// A reply posted in the broadcast uses the channel's own IDs. A linked
// discussion uses a different peer and a different root ID, even if its
// Telegram client displays both surfaces together.
export async function readPostReplies(o: Source, post: Api.Message) {
	const sig = AbortSignal.any([o.signal, AbortSignal.timeout(8500)])
	const { client, publication: p } = o
	if (!belongs(post, p.id) || !post.post) throw Error("Не удалось сверить пост")
	const check = () => {
		sig.throwIfAborted()
		if (!o.current()) throw Error("Запрос устарел")
	}
	const peer = await raceWithAbort(publisherPeer(client, o.accountId, p), sig)
	check()
	const result: {
		broadcast?: PostLine[]
		comments?: PostLine[]
		discussion?: string
		window: number
	} = { window: 40 }
	try {
		const tail = await raceWithAbort(client.getMessages(peer, { limit: result.window }), sig)
		result.broadcast = directChannelReplies(tail, p, post.id).slice(0, 8).map(view)
	} catch {
		/* Absence of a result means an unavailable read, not an empty thread. */
	}
	check()
	if (!post.replies?.comments) {
		result.discussion = "no-linked-thread"
		return result
	}
	try {
		const d = await raceWithAbort(
			client.invoke(new Api.messages.GetDiscussionMessage({ peer, msgId: post.id })),
			sig,
		)
		check()
		const root = d.messages.find(
			(m): m is Api.Message =>
				m instanceof Api.Message &&
				sourceChannel(m) === p.id &&
				(m.fwdFrom?.savedFromMsgId ?? m.fwdFrom?.channelPost) === post.id,
		)
		if (!root || !(root.peerId instanceof Api.PeerChannel)) throw Error()
		const groupId = root.peerId.channelId
		const group = d.chats.find(
			(c): c is Api.Channel => c instanceof Api.Channel && c.id.equals(groupId),
		)
		const id = `-100${groupId}`
		if (
			!group?.megagroup ||
			group.broadcast ||
			!belongs(root, id) ||
			id === p.id ||
			!post.replies.channelId?.equals(groupId)
		)
			throw Error()
		// Read only the comments exposed on this exact channel post. A
		// subscriber can read these without joining the linked private group.
		// Telegram enforces access. Never fall back to reading the group.
		const comments = await raceWithAbort(
			client.getMessages(peer, { replyTo: post.id, limit: 12 }),
			sig,
		)
		check()
		result.comments = comments
			.filter(
				(m) =>
					belongs(m, id) &&
					!m.post &&
					m.id > root.id &&
					!m.fwdFrom &&
					!m.viaBotId &&
					!m.replyTo?.forumTopic &&
					!!localReplyId(m) &&
					(m.replyTo?.replyToTopId ?? localReplyId(m)) === root.id,
			)
			.slice(0, 8)
			.map(view)
		if (comments.length && !result.comments.length) throw Error()
		result.discussion = "verified"
	} catch {
		delete result.comments
		result.discussion = "unavailable"
	}
	check()
	return result
}
