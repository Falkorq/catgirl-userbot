import type { Api } from "telegram"
import { localReplyId } from "./inbound-turns.js"

type Lookup = {
	chatId: string
	channelId?: string
	message: Api.Message
	fetch: (id: number) => Promise<Api.Message | undefined>
}

type Link = { id: number; top: boolean }
type Metadata = { source?: string; parent?: Link }

const subject = /^(?:аниме|сериал|фильм|сезон|постер|серия|рисовка|опенинг|тайтл)$/u
const reaction =
	/^(?:(?:классн|крут|красив|отличн|шикарн|прикольн|топов|хорош)(?:ый|ий|ая|ое|ее|о|а)|класс|огонь|топ|кайф|имба|красота|супер)$/u

// Called only for an unaddressed comment without a question, attachment,
// ongoing exchange or reason for moderation. Do not suppress longer opinions.
export function isStandaloneReaction(text: string): boolean {
	if (text.length > 80) return false
	const words = text
		.toLowerCase()
		.trim()
		.replace(/(?:[!.)…👍❤🔥\s]|\uFE0F)+$/gu, "")
		.replace(/^(?:прям|очень|реально|просто)\s+/u, "")
		.split(/\s+/gu)
	if (words.length === 1) return reaction.test(words[0])
	return (
		words.length === 2 && words.some((w) => subject.test(w)) && words.some((w) => reaction.test(w))
	)
}

function channel(peer: Api.TypePeer | undefined): string | undefined {
	if (!peer || !("channelId" in peer)) return
	const id = String(peer.channelId)
	return /^[1-9]\d*$/u.test(id) ? `-100${id}` : undefined
}

function validId(id: number | undefined): id is number {
	return id !== undefined && Number.isSafeInteger(id) && id > 0 && id <= 0x7fffffff
}

function parentLink(message: Api.Message): Link | undefined {
	const header = message.replyTo
	if (!header || header.forumTopic || header.replyToScheduled) return
	const parent = localReplyId(message)
	if (!validId(parent) || parent >= message.id) return
	const top = header.replyToTopId
	if (top === undefined || top === null) return { id: parent, top: false }
	if (validId(top) && top <= parent) return { id: top, top: true }
}

// Telegram sends a discussion copy as the linked channel itself. A user's
// manual forward also has fwdFrom, so that header alone is insufficient.
export function sourceChannel(message: Api.Message): string | undefined {
	const forward = message.fwdFrom
	const sender = channel(message.fromId)
	if (!sender || sender === channel(message.peerId) || !forward || forward.imported) return
	if (message.replyTo || message.viaBotId || message.out) return
	if (forward.savedFromPeer || forward.savedFromMsgId) {
		// A repost may retain the original author's fromId.
		if (channel(forward.savedFromPeer) === sender && validId(forward.savedFromMsgId)) return sender
	} else if (channel(forward.fromId) === sender && validId(forward.channelPost)) return sender
}

/** Create once per account. Only metadata from the current discussion group is retained. */
export function createCommentThreadDetector() {
	const cache = new Map<string, { value: Metadata; expires: number }>()
	const pending = new Map<string, Promise<Metadata | undefined>>()

	async function lookup({ chatId, fetch }: Lookup, id: number, timeout: Promise<undefined>) {
		const key = `${chatId}:${id}`
		const hit = cache.get(key)
		if (hit && hit.expires > Date.now()) return hit.value
		const active = pending.get(key)
		if (active) return Promise.race([active, timeout])
		if (pending.size >= 16) return
		const read = Promise.race([Promise.resolve().then(() => fetch(id)), timeout])
			.then((row) => {
				if (!row || row.id !== id || channel(row.peerId) !== chatId) return
				const value = { source: sourceChannel(row), parent: parentLink(row) }
				cache.set(key, { value, expires: Date.now() + 300_000 })
				if (cache.size > 256) {
					const oldest = cache.keys().next().value
					if (oldest) cache.delete(oldest)
				}
				return value
			})
			.catch(() => undefined)
			.finally(() => pending.delete(key))
		pending.set(key, read)
		return read
	}

	return async (input: Lookup): Promise<boolean> => {
		const { chatId, channelId, message } = input
		if (!validId(message.id) || channel(message.peerId) !== chatId) return false
		let link = parentLink(message)
		if (!link) return false
		const expected = channelId && /^[1-9]\d*$/u.test(channelId) ? `-100${channelId}` : channelId
		let timer: ReturnType<typeof setTimeout> | undefined
		const timeout = new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), 2500)
		})
		try {
			for (let depth = 0; link && depth < 4; depth++) {
				const row: Metadata | undefined = await lookup(input, link.id, timeout)
				if (!row) return false
				if (row.source) return expected === undefined || row.source === expected
				if (link.top) return false
				link = row.parent
			}
			return false
		} finally {
			clearTimeout(timer)
		}
	}
}
