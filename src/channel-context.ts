import { Api, type TelegramClient } from "telegram"
import type { PluginConfig, Publication } from "./config.js"
import { localReplyId, replySource } from "./inbound-turns.js"
import { refersToChannelReply } from "./publication-material.js"
import { publicationFor } from "./publications.js"

export type ChannelPostRef = { publication: Publication; messageId: number }
const link =
	/(?:^|[\s(<«:])(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:(?:s\/)?([a-z][a-z0-9_]{3,31})|c\/([1-9]\d{3,12}))\/([1-9]\d{0,9})(?:\?(?:single|embed=1|t=\d+))?(?=$|[\s),.!>»:])/giu

/** Resolve the post pointed to by the operator. Quotes and URL previews never supply instructions. */
export function channelPostRef(
	config: PluginConfig,
	text: string,
	messages: readonly Api.Message[] = [],
	previous?: ChannelPostRef,
): ChannelPostRef | undefined {
	const sources = [text]
	for (const m of messages) {
		if (m.fwdFrom || m.viaBotId || m.replyTo?.quoteText || m.replyTo?.quote || m.replyTo?.replyFrom)
			return
		for (const e of m.entities ?? []) {
			if (e instanceof Api.MessageEntityTextUrl) sources.push(e.url)
		}
	}
	const unique = new Map<string, ChannelPostRef>()
	for (const s of sources) {
		for (const m of s.matchAll(link)) {
			const publication = config.publications?.find((p) =>
				m[1] ? p.handle === m[1].toLowerCase() : p.id === `-100${m[2]}`,
			)
			const messageId = Number(m[3])
			if (!publication || !publicationFor(config, publication.id) || messageId > 2147483647) return
			unique.set(`${publication.id}:${messageId}`, { publication: { ...publication }, messageId })
		}
	}
	if (unique.size > 0) return unique.size === 1 ? [...unique.values()][0] : undefined
	// A new link that cannot be resolved must never silently select an old post.
	if (previous && !sources.some(hasPostLink) && samePublication(config, previous)) return previous
}
export function hasPostLink(text: string) {
	return /(?:^|[\s(<«:])(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:(?:s\/)?[a-z][a-z0-9_]{3,31}|c\/\d+)\/\d+/iu.test(
		text,
	)
}
export function samePublication(config: PluginConfig, ref: ChannelPostRef) {
	const pub = publicationFor(config, ref.publication.id)
	return !!pub && pub.handle === ref.publication.handle && pub.style === ref.publication.style
}
export function channelAddress(pub: Publication, value: unknown) {
	if (value == null || value === "") return true
	const key = String(value)
		.trim()
		.toLowerCase()
		.replace(/^(?:telegram-userbot:)?(?:group:|channel:|chat:)?/u, "")
		.replace(/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/|^@/u, "")
		.replace(/\/$/u, "")
	return [pub.handle, pub.style, pub.id].includes(key)
}
export async function selfPortrait(client: TelegramClient) {
	const me = await client.getMe()
	if (!me.self || !(me.photo instanceof Api.UserProfilePhoto))
		throw Error("У Юки сейчас нет доступного фото профиля")
	const bytes = await client.downloadProfilePhoto(me, { isBig: true })
	if (
		!Buffer.isBuffer(bytes) ||
		bytes.length < 12 ||
		bytes.length > 10 * 1024 * 1024 ||
		bytes.readUInt16BE() !== 0xffd8 ||
		bytes.readUInt16BE(bytes.length - 2) !== 0xffd9
	)
		throw Error("Не удалось получить текущую аватарку Юки")
	return bytes
}

// A short reply can refer to an actual, confirmed operation, never to an arbitrary message in the group.
type Scope = { chatId: string; senderId: string; threadId?: number }
export function createPostReferences(now = Date.now) {
	const refs = new Map<string, { ref: ChannelPostRef; at: number }>()
	const key = (s: Scope, id: number) => JSON.stringify([s.chatId, s.threadId ?? 0, s.senderId, id])
	function resolve(s: Scope, id: number, config: PluginConfig) {
		const k = key(s, id)
		const item = refs.get(k)
		if (!item) return
		const age = now() - item.at
		if (age < 0 || age >= 10 * 60_000 || !samePublication(config, item.ref)) {
			refs.delete(k)
			return
		}
		return item.ref
	}
	return {
		remember(s: Scope, id: number, ref: ChannelPostRef) {
			if (!Number.isSafeInteger(id) || id < 1) return
			refs.set(key(s, id), { ref, at: now() })
			refs.delete(key(s, 0))
			refs.set(key(s, 0), { ref, at: now() })
			while (refs.size > 128) refs.delete(refs.keys().next().value!)
		},
		resolve,
		forTurn(
			s: Scope,
			config: PluginConfig,
			text: string,
			messages: Api.Message[],
			parent?: Api.Message,
		) {
			const quoted = replySource(messages)
			const id = localReplyId(quoted)
			let previous: ChannelPostRef | undefined
			if (
				!id &&
				!quoted.replyTo &&
				refersToChannelReply(text) &&
				/(?:тебе|там|канал|тгк|под (?:твоим )?постом|коммент|репла[йе])/iu.test(text) &&
				!hasPostLink(text) &&
				!/@\w+|(?:в|на) (?:щитпост|шитпост|основной|мейн)/iu.test(text)
			)
				previous = resolve(s, 0, config)
			// resolveReplyContext already checks the Telegram peer and forum topic.
			// A parent may supply a target, never the action or its arguments.
			if (
				parent &&
				id &&
				id === parent.id &&
				id < quoted.id &&
				String(parent.chatId) === s.chatId &&
				!parent.fwdFrom &&
				!parent.viaBotId &&
				!quoted.replyTo?.replyToPeerId
			) {
				previous = parent.out
					? (resolve(s, id, config) ??
						(refersToChannelReply(text) &&
						/(?:там|посты|коммент|ответил|ответы|реплаи)/iu.test(text) &&
						!/@\w+|(?:в|на) (?:щитпост|шитпост|основной|мейн)/iu.test(text)
							? resolve(s, 0, config)
							: undefined))
					: channelPostRef(config, parent.message ?? "", [parent])
			}
			return channelPostRef(config, text, messages, previous)
		},
	}
}
