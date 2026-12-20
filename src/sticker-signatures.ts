import { randomInt } from "node:crypto"
import type { TelegramClient } from "telegram"
import {
	type Emotion,
	emotionTags,
	getStickerSetDocuments,
	type InstalledSticker,
	recentDrawingIds,
	stickerForUse,
	unsuitable,
} from "./actions.js"
import { drawingById, drawings } from "./sticker-drawings.js"

// Old, visually checked documents remain recognizable in incoming replies.
// A missing drawing can use the previous sleep/surprise pick, never a neighbor.
const legacy = {
	sleep: { id: "5417950550681463500", description: "персонаж уснул рядом с телефоном" },
	surprise: {
		id: "5418283221668341291",
		description: "персонаж с широко раскрытыми глазами поднял руку",
	},
}

export function checkedDrawing(id: string): string | undefined {
	if (id === "5361816479173996633") return "персонаж плачет и трёт глаза"
	if (id === "5300852304625280076") return "кошка хитро ухмыляется"
	return (
		drawingById.get(id)?.description ?? Object.values(legacy).find((d) => d.id === id)?.description
	)
}

export function pickDrawing(
	mood: Emotion,
	recent: readonly string[],
	preferred: readonly string[] = [],
	pick: (n: number) => number = randomInt,
) {
	const eligible = drawings.filter((d) => d.mood === mood && !recent.includes(d.id))
	const weighted = eligible.flatMap((d) =>
		Array.from({ length: d.weight + (preferred.includes(d.id) ? 4 : 0) }, () => d),
	)
	return weighted.length ? weighted[pick(weighted.length)] : undefined
}

export async function checkedSignature(
	client: TelegramClient,
	accountId: string,
	mood: Emotion,
	recent: readonly string[],
	preferred: readonly string[] = [],
	pick: (n: number) => number = randomInt,
	lastPick?: string,
): Promise<InstalledSticker | undefined> {
	const excluded = [...recent, ...recentDrawingIds(client)]
	const choice =
		(lastPick ? pickDrawing(mood, [...excluded, lastPick], preferred, pick) : undefined) ??
		pickDrawing(mood, excluded, preferred, pick)
	if (!choice) return
	try {
		const items = await getStickerSetDocuments(client, accountId, choice.pack)
		const match = items.find((s) => String(s.document.id) === choice.id)
		if (match) return stickerForUse(match, choice.pack)
		if (mood !== "sleep" && mood !== "surprise") return
		const old = legacy[mood]
		if (excluded.includes(old.id)) return
		const fallback = (await getStickerSetDocuments(client, accountId, "mukou_aoi")).find(
			(s) => String(s.document.id) === old.id,
		)
		if (fallback && !unsuitable.test([fallback.setName, ...(fallback.keywords ?? [])].join(" ")))
			return { ...fallback, emoji: emotionTags[mood][0], aliases: [], keywords: [] }
	} catch {
		// Optional decoration. Do not retry RPC errors against the other packs.
		return
	}
}

// An explicitly requested history check verifies each set once, without
// touching its images or calling Telegram once per mood or per drawing.
export async function verifyDrawings(
	client: TelegramClient,
	accountId: string,
	active: () => boolean,
) {
	let verified = 0
	for (const pack of new Set(drawings.map((d) => d.pack))) {
		if (!active()) break
		try {
			const items = await getStickerSetDocuments(client, accountId, pack)
			for (const item of items) {
				if (drawingById.has(String(item.document.id)) && stickerForUse(item, pack)) verified++
			}
		} catch {
			break
		}
	}
	return { verified, total: drawings.length }
}
