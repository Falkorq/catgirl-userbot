import { randomInt } from "node:crypto"
import type { TelegramClient } from "telegram"
import {
	getRecentStickerDocuments,
	getStickerSetDocuments,
	type InstalledSticker,
	installedStickerCatalog,
	listInstalledStickerSets,
	pickRecentSticker,
	recentDrawingIds,
	requestedEmotion,
	type StickerSelection,
	selectInstalledSticker,
	stickerForUse,
	unsuitable,
} from "./actions.js"
import { selectExpression, supportsInstalledMood } from "./expressions.js"
import { drawingById, reviewedSet } from "./sticker-drawings.js"
import { checkedSignature } from "./sticker-signatures.js"

type Request = {
	setName?: string
	index?: number
	emoji?: string
	recent?: boolean
	preferredIds?: readonly string[]
	allowMoodFallback?: boolean
	/** Trusted owner explicitly asked for this pack; otherwise only installed/reviewed sets. */
	allowUnreviewedSet?: boolean
}

function exact(sticker?: InstalledSticker): StickerSelection | undefined {
	if (sticker) return { sticker, matchedEmoji: true, usedFallback: false }
}
function allowed(item: InstalledSticker) {
	return !unsuitable.test([item.emoji, item.setName, ...(item.keywords ?? [])].join(" "))
}

export async function selectStickerRequest(
	client: TelegramClient,
	accountId: string,
	request: Request,
	pick: (n: number) => number = randomInt,
): Promise<StickerSelection | undefined> {
	const { setName, index, emoji, recent, preferredIds = [], allowUnreviewedSet = false } = request
	if (setName && !allowUnreviewedSet && !reviewedSet(setName)) {
		const installed = await listInstalledStickerSets(client).catch(() => [])
		const wanted = setName.toLowerCase()
		if (!installed.some((set) => set.shortName.toLowerCase() === wanted)) return
	}
	if (setName || (recent && emoji)) {
		const rows = setName
			? await getStickerSetDocuments(client, accountId, setName)
			: await getRecentStickerDocuments(client)
		if (setName && index !== undefined) {
			if (!Number.isSafeInteger(index) || index < 0 || index >= rows.length)
				throw new Error("[telegram-userbot] Sticker index is out of range")
			const sticker = stickerForUse(rows[index], setName)
			return sticker && allowed(sticker) ? exact(sticker) : undefined
		}
		if (emoji && unsuitable.test(emoji)) return
		const checked = rows.flatMap((row) => {
			const sticker = stickerForUse(row, setName)
			return sticker && allowed(sticker) ? [sticker] : []
		})
		const mood = emoji ? requestedEmotion(emoji) : undefined
		if (mood) {
			const selected = selectExpression(checked, mood, recentDrawingIds(client), pick, preferredIds)
			if (selected) return exact(selected)
			// An explicitly requested set without reviewed drawings or keywords can
			// still be filtered by its emoji when the mood has no keyword rules.
			if (
				!setName ||
				supportsInstalledMood(mood) ||
				checked.some((item) => drawingById.has(String(item.document.id)))
			)
				return
			return selectInstalledSticker(checked, {
				emoji,
				preferredIds,
				pickIndex: pick,
				recentIds: new Set(recentDrawingIds(client)),
			})
		}
		return selectInstalledSticker(checked, {
			emoji,
			pickIndex: pick,
			recentIds: new Set(recentDrawingIds(client)),
		})
	}
	if (recent) {
		const sticker = await pickRecentSticker(client, accountId)
		if (!sticker) throw new Error("[telegram-userbot] No suitable recent sticker. Nothing sent.")
		return exact(sticker)
	}
	if (emoji && unsuitable.test(emoji)) return
	const mood = emoji ? requestedEmotion(emoji) : "cat"
	if (mood) {
		const signature = await checkedSignature(client, accountId, mood, [], preferredIds, pick)
		if (signature || !supportsInstalledMood(mood)) return exact(signature)
	}
	// The installed catalog is a fallback for ordinary, matching expressions.
	// Never use the original pack-wide tags to bring a skipped drawing back.
	const pool = (await installedStickerCatalog(client, accountId)).filter(
		(item) => !drawingById.has(String(item.document.id)) && allowed(item),
	)
	if (emoji) {
		const direct = selectInstalledSticker(pool, {
			emoji,
			preferredIds,
			recentIds: new Set(recentDrawingIds(client)),
			pickIndex: pick,
		})
		if (direct || !request.allowMoodFallback) return direct
	}
	if (!mood) return
	const sticker = selectExpression(pool, mood, recentDrawingIds(client), pick, preferredIds)
	if (sticker) return { sticker, matchedEmoji: !emoji, usedFallback: !!emoji }
}

// FILE_REFERENCE_EXPIRED is definitive. Refresh only that exact document,
// even if an administrator has changed the order of the set in the meantime.
export async function refreshSticker(
	client: TelegramClient,
	accountId: string,
	previous: InstalledSticker,
	setName?: string,
) {
	const id = String(previous.document.id)
	const pack = setName ?? drawingById.get(id)?.pack
	const rows = pack
		? await getStickerSetDocuments(client, accountId, pack)
		: previous.setId === "recent"
			? await getRecentStickerDocuments(client)
			: await installedStickerCatalog(client, accountId)
	const row = rows.find((item) => String(item.document.id) === id)
	const sticker = row && stickerForUse(row, pack)
	return sticker && allowed(sticker) ? sticker : undefined
}
