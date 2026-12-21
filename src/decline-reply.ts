import { setTimeout as pause } from "node:timers/promises"
import type { TelegramClient } from "telegram"
import {
	getStickerSetDocuments,
	invalidateStickerCache,
	isFileReferenceExpiredError,
	sendStickerDocument,
	stickerForUse,
} from "./actions.js"
import { resolveExpressionPeer } from "./expressions.js"
import { raceWithAbort } from "./lifecycle.js"
import { drawings } from "./sticker-drawings.js"
import { createDeclineWindow } from "./task-policy.js"

type Request = {
	client: TelegramClient
	accountId: string
	chatId: string
	senderId: string
	threadId?: number
	messageId: number
	signal: AbortSignal
	current: () => boolean
	sendText: (text: string) => Promise<string>
}

const choices = drawings.filter((d) => d.mood === "deadpan")

// This is an explicit reply, not an optional expression. Rotate the small
// reviewed selection even when every drawing was used in the past hour.
export function createDeclineReplies(now = Date.now, gapMs = 750) {
	const reserve = createDeclineWindow(now)
	let next = 0
	return async (p: Request) => {
		const { client, accountId, chatId, senderId, threadId, messageId, signal } = p
		if (signal.aborted || !p.current() || !reserve(chatId, senderId, threadId)) return
		const receipt = await p.sendText("не")
		if (!/^[1-9]\d*$/u.test(receipt)) return
		const result: { receipt: string; stickerId?: string; unknown?: boolean } = { receipt }
		if (!choices.length || signal.aborted || !p.current()) return result
		const choice = choices[next++ % choices.length]
		const load = async () => {
			const rows = await getStickerSetDocuments(client, accountId, choice.pack)
			const item = rows.find((row) => String(row.document.id) === choice.id)
			return item && stickerForUse(item, choice.pack)
		}
		const deadline = AbortSignal.any([signal, AbortSignal.timeout(6000)])
		try {
			const [peer, first] = await raceWithAbort(
				Promise.all([
					resolveExpressionPeer(client, accountId, {
						chatId,
						chatType: chatId.startsWith("-") ? "group" : "direct",
					}),
					load(),
					pause(gapMs, undefined, { signal: deadline }),
				]),
				deadline,
			)
			let sticker = first
			for (let attempt = 0; attempt < 2 && sticker && !deadline.aborted && p.current(); attempt++) {
				try {
					const sent = await sendStickerDocument(client, peer, sticker, {
						replyToMessageId: messageId,
						threadId,
					})
					if (sent?.id > 0) result.stickerId = choice.id
					else result.unknown = true
					break
				} catch (error) {
					// Only an expired reference proves Telegram did not accept the send.
					if (!isFileReferenceExpiredError(error)) {
						result.unknown = true
						break
					}
					if (attempt || deadline.aborted) break
					invalidateStickerCache(accountId)
					sticker = await raceWithAbort(load(), deadline)
				}
			}
		} catch {
			// A missing pack or inaccessible peer must not turn a refusal into a model turn.
		}
		return result
	}
}
