import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"

import { chatIdVariants } from "./config.js"

export type PeerKey = string

const MAX_PEERS_PER_ACCOUNT = 2000

function isNonZeroAccessHash(accessHash: unknown): boolean {
	if (!accessHash) return false
	if (typeof accessHash === "object" && "isZero" in accessHash) {
		return !(accessHash as { isZero: () => boolean }).isZero()
	}
	try {
		return BigInt(String(accessHash)) !== 0n
	} catch {
		return false
	}
}

export function hasValidAccessHash(peer: Api.TypeInputPeer): boolean {
	if (peer instanceof Api.InputPeerUser) return isNonZeroAccessHash(peer.accessHash)
	if (peer instanceof Api.InputPeerChannel) return isNonZeroAccessHash(peer.accessHash)
	return true
}

function sameSignChatIdVariants(chatId: string): string[] {
	const trimmed = chatId.trim()
	const isNegative = trimmed.startsWith("-")
	return chatIdVariants(chatId).filter((variant) =>
		isNegative ? variant.startsWith("-") : !variant.startsWith("-"),
	)
}

/**
 * Per-account InputPeer cache. Access hashes are account-bound and must never be
 * shared between Telegram accounts.
 */
export class PeerCacheStore {
	private readonly caches = new Map<string, Map<PeerKey, Api.TypeInputPeer>>()

	private cacheFor(accountId: string): Map<PeerKey, Api.TypeInputPeer> {
		let cache = this.caches.get(accountId)
		if (!cache) {
			cache = new Map()
			this.caches.set(accountId, cache)
		}
		return cache
	}

	private touchSet(cache: Map<PeerKey, Api.TypeInputPeer>, key: PeerKey, peer: Api.TypeInputPeer) {
		if (!hasValidAccessHash(peer)) return
		if (cache.has(key)) cache.delete(key)
		cache.set(key, peer)
		while (cache.size > MAX_PEERS_PER_ACCOUNT) {
			const oldest = cache.keys().next().value
			if (oldest === undefined) break
			cache.delete(oldest)
		}
	}

	get(accountId: string, peerKey: string): Api.TypeInputPeer | undefined {
		const cache = this.cacheFor(accountId)
		const peer = cache.get(peerKey)
		if (!peer) return undefined
		if (!hasValidAccessHash(peer)) {
			cache.delete(peerKey)
			return undefined
		}
		cache.delete(peerKey)
		cache.set(peerKey, peer)
		return peer
	}

	set(accountId: string, peerKey: string, peer: Api.TypeInputPeer): void {
		this.touchSet(this.cacheFor(accountId), peerKey, peer)
	}

	setForChat(accountId: string, chatId: string, peer: Api.TypeInputPeer): void {
		if (!hasValidAccessHash(peer)) return
		const cache = this.cacheFor(accountId)
		for (const variant of sameSignChatIdVariants(chatId)) this.touchSet(cache, variant, peer)
	}

	clear(accountId: string): void {
		this.caches.delete(accountId)
	}

	clearAll(): void {
		this.caches.clear()
	}
}

export const peerCache = new PeerCacheStore()

/** History cursors contain canonical Telegram IDs, never ambiguous configuration aliases. */
export async function resolveHistoryPeer(
	client: TelegramClient,
	accountId: string,
	chatId: string,
): Promise<Api.TypeInputPeer> {
	if (!/^-?[1-9]\d*$/.test(chatId)) throw new Error("Invalid Telegram history identifier")
	const channel = /^-100([1-9]\d*)$/.exec(chatId)
	const expected = channel
		? new Api.PeerChannel({ channelId: bigInt(channel[1]) })
		: chatId.startsWith("-")
			? new Api.PeerChat({ chatId: bigInt(chatId.slice(1)) })
			: new Api.PeerUser({ userId: bigInt(chatId) })
	const matches = (peer: Api.TypeInputPeer): boolean => {
		if (expected instanceof Api.PeerUser) {
			return peer instanceof Api.InputPeerUser && String(peer.userId) === chatId
		}
		if (expected instanceof Api.PeerChannel) {
			return (
				peer instanceof Api.InputPeerChannel &&
				String(peer.channelId) === String(expected.channelId)
			)
		}
		return peer instanceof Api.InputPeerChat && String(peer.chatId) === String(expected.chatId)
	}
	const cached = peerCache.get(accountId, chatId)
	if (cached && matches(cached)) return cached
	// GramJS accepts a negative numeric fallback as a basic group even when
	// the original peer was a user. Never issue GetHistory against that guess.
	const resolved = await client.getInputEntity(expected)
	if (!matches(resolved)) throw new Error("Telegram history peer type or ID mismatch")
	peerCache.set(accountId, chatId, resolved)
	return resolved
}

/**
 * Selects a cacheable peer for an inbound message.
 *
 * Group messages must never cache the sender user under the group chat id:
 * sending to that cached peer would deliver the reply to the sender's DM.
 */
export function selectMessagePeer(message: Api.Message): Api.TypeInputPeer | undefined {
	const isGroup = isGroupPeer(message)
	const inputChat = (message as { inputChat?: Api.TypeInputPeer }).inputChat
	if (inputChat && hasValidAccessHash(inputChat)) return inputChat

	const inputSender = (message as { inputSender?: Api.TypeInputPeer }).inputSender
	if (!isGroup && inputSender && hasValidAccessHash(inputSender)) return inputSender

	if (!isGroup) {
		const sender = message.sender
		if (
			sender instanceof Api.User &&
			!(sender as { min?: boolean }).min &&
			isNonZeroAccessHash(sender.accessHash)
		) {
			return new Api.InputPeerUser({ userId: sender.id, accessHash: sender.accessHash! })
		}
	}

	const chat = message.chat
	if (
		chat instanceof Api.Channel &&
		!(chat as { min?: boolean }).min &&
		isNonZeroAccessHash(chat.accessHash)
	) {
		return new Api.InputPeerChannel({ channelId: chat.id, accessHash: chat.accessHash! })
	}
	if (chat instanceof Api.Chat) {
		return new Api.InputPeerChat({ chatId: chat.id })
	}

	return undefined
}

export function isGroupPeer(message: Api.Message): boolean {
	return message.peerId instanceof Api.PeerChat || message.peerId instanceof Api.PeerChannel
}

export function cacheMessagePeer(accountId: string, chatId: string, message: Api.Message): boolean {
	const peer = selectMessagePeer(message)
	if (!peer) return false
	peerCache.setForChat(accountId, chatId, peer)
	return true
}

export function peerKeyCandidates(chatId: string): Array<string | number> {
	const candidates = new Set<string | number>()
	for (const variant of sameSignChatIdVariants(chatId)) {
		candidates.add(variant)
		if (/^-?\d+$/.test(variant)) {
			const numeric = Number(variant)
			if (Number.isSafeInteger(numeric)) candidates.add(numeric)
		}
	}
	return [...candidates]
}
