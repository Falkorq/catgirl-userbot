import { randomInt } from "node:crypto"

import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { drawingById, reviewedSet } from "./sticker-drawings.js"

const STICKER_CACHE_TTL_MS = 15 * 60 * 1000
const RECENT_STICKER_LIMIT = 12
const MAX_INSTALLED_SETS = 24
const MAX_INSTALLED_STICKERS = 1536
const CATALOG_BUDGET_MS = 6000
const MAX_CACHED_ACCOUNTS = 8

export interface InstalledSticker {
	document: Api.Document
	emoji: string
	aliases?: string[]
	keywords?: string[]
	setId: string
	setName: string
}

interface StickerCacheEntry {
	expires: number
	stickers: readonly InstalledSticker[]
}

const stickerCache = new Map<string, StickerCacheEntry>()
const catalogLoads = new Map<string, Promise<readonly InstalledSticker[]>>()
const recentStickers = new Map<string, string[]>()

function normalizeEmoji(value: string | undefined): string {
	return (value ?? "").replace(/\uFE0F/g, "").trim()
}

export const emotionTags = {
	laugh: ["😹", "😂", "🤣", "😆", "😄", "😁"],
	play: ["😼", "🤭", "😜", "😛", "😸", "😋"],
	cheer: ["🥳", "🎉", "🙌", "👏", "🎊", "😎", "🤩"],
	thanks: ["🙏", "🤝", "🫶", "😊"],
	agree: ["👌", "👍", "🫡"],
	peek: ["👀"],
	deadpan: ["😐", "😑", "🫤"],
	pout: ["🥺", "😾"],
	oops: ["🙈", "😅"],
	sleep: ["😴", "💤", "🌙", "🥱", "🛌"],
	wave: ["🙋", "🙋‍♀", "🖐", "👋"],
	bye: ["👋"],
	cat: ["🐱", "🐈", "😺", "😸", "🐾"],
	surprise: ["🙀", "😮", "😲", "😯", "🤯"],
	think: ["🤔", "🧐", "💭"],
} as const
export type Emotion = keyof typeof emotionTags
export const unsuitable =
	/[❤💕💋💞💖💗💘😻😍🥰😘😡🤬🖕💔😢😭☠💀🔞]|(?:флирт|поцелу|романтик|люблю тебя|секс|матерн|пошл|сука|бля|хуй|пизд|kiss|nsfw|fuck|sexy|love you)/iu
export function requestedEmotion(emoji: string): Emotion | undefined {
	const value = normalizeReactionEmoji(emoji)
	if (!value || unsuitable.test(value)) return
	return (Object.keys(emotionTags) as Emotion[]).find((k) =>
		(emotionTags[k] as readonly string[]).includes(value),
	)
}

function matchesStickerAlias(s: InstalledSticker, wanted: string) {
	if (!s.aliases?.some((tag) => normalizeEmoji(tag) === wanted)) return false
	if (unsuitable.test([s.emoji, s.setName, ...(s.keywords ?? [])].join(" "))) return false
	const mood = requestedEmotion(wanted)
	return (
		!mood ||
		!requestedEmotion(s.emoji) ||
		(emotionTags[mood] as readonly string[]).includes(normalizeEmoji(s.emoji))
	)
}

const emojiSegments = new Intl.Segmenter("und", { granularity: "grapheme" })
function metadataEmoji(raw: unknown): string[] {
	if (typeof raw !== "string" || raw.length > 128) return []
	const values = new Set<string>()
	for (const { segment } of emojiSegments.segment(raw)) {
		if (
			!/^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[0-9#*]\uFE0F?\u20E3)/u.test(segment)
		)
			continue
		if (segment.length <= 32) values.add(normalizeEmoji(segment))
		if (values.size >= 12) break
	}
	return [...values]
}

function usableSet(set: Api.StickerSet) {
	return !!set && !set.archived && !set.masks && !set.emojis && !set.channelEmojiStatus
}

function rememberSticker(accountId: string, documentId: string): void {
	const recent = recentStickers.get(accountId) ?? []
	const next = [documentId, ...recent.filter((id) => id !== documentId)]
	recentStickers.set(accountId, next.slice(0, RECENT_STICKER_LIMIT))
}

// Keep public sets in their original order for explicit indexes. Apply the
// allowlist before a drawing can enter any automatic, recent or indexed pick.
export function stickerForUse(
	item: InstalledSticker,
	requestedSet?: string,
): InstalledSticker | undefined {
	const known = drawingById.get(String(item.document.id))
	const attr = item.document.attributes?.find((a) => a instanceof Api.DocumentAttributeSticker)
	const ref = attr?.stickerset
	const source =
		ref instanceof Api.InputStickerSetID
			? String(ref.id)
			: ref instanceof Api.InputStickerSetShortName
				? ref.shortName
				: undefined
	if (known) {
		const matches = (id: string) =>
			id === known.setId || id.toLowerCase() === known.pack.toLowerCase()
		if (
			(requestedSet && !matches(requestedSet)) ||
			(source && !matches(source)) ||
			(item.setId !== "recent" && !matches(item.setId)) ||
			unsuitable.test([item.setName, ...(item.keywords ?? [])].join(" "))
		)
			return
		return { ...item, emoji: emotionTags[known.mood][0], aliases: [], keywords: [] }
	}
	if (
		reviewedSet(item.setId) ||
		(requestedSet && reviewedSet(requestedSet)) ||
		(source && reviewedSet(source))
	)
		return
	return item
}

// Same live account, three send paths. Record at the Telegram handoff so
// previews, cancelled turns and startup verification cannot consume a favorite.
const sentDrawings = new WeakMap<TelegramClient, Map<string, number>>()
export function recentDrawingIds(client: TelegramClient): string[] {
	const sent = sentDrawings.get(client)
	if (!sent) return []
	const now = Date.now()
	for (const [id, at] of sent) if (now - at >= 3_600_000) sent.delete(id)
	return [...sent.keys()]
}

async function withinCatalogBudget<T>(request: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			request,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("STICKER_CATALOG_TIMEOUT")), ms)
			}),
		])
	} finally {
		clearTimeout(timer)
	}
}

// Read only metadata from the installed ordinary sticker sets. Selection and
// transmission are separate. Do not look up a set mentioned by a keyword.
async function readInstalledCatalog(client: TelegramClient, current: () => boolean) {
	const deadline = performance.now() + CATALOG_BUDGET_MS
	const all = await withinCatalogBudget(
		client.invoke(new Api.messages.GetAllStickers({ hash: bigInt.zero })),
		CATALOG_BUDGET_MS,
	)
	const sets = "sets" in all && Array.isArray(all.sets) ? all.sets : []
	const loaded = new Set<string>()
	const stickers = new Map<string, InstalledSticker>()
	for (const set of sets.slice(0, 512)) {
		const remaining = deadline - performance.now()
		if (
			!current() ||
			remaining <= 0 ||
			loaded.size >= MAX_INSTALLED_SETS ||
			stickers.size >= MAX_INSTALLED_STICKERS
		)
			break
		if (!usableSet(set) || !set.id || set.accessHash == null || set.count === 0) continue
		const id = String(set.id)
		if (!/^-?[1-9]\d{0,18}$/u.test(id) || loaded.has(id)) continue
		loaded.add(id)
		try {
			const detail = await withinCatalogBudget(
				client.invoke(
					new Api.messages.GetStickerSet({
						stickerset: new Api.InputStickerSetID({ id: set.id, accessHash: set.accessHash }),
						hash: 0,
					}),
				),
				remaining,
			)
			if (!("documents" in detail) || !Array.isArray(detail.documents)) continue
			if (detail.set && (!usableSet(detail.set) || String(detail.set.id) !== id)) continue
			for (const raw of documentsToStickers(detail.documents, id, set.title, detail)) {
				const sticker = stickerForUse(raw, set.shortName)
				if (!sticker) continue
				const docId = String(sticker.document.id)
				if (!stickers.has(docId)) stickers.set(docId, sticker)
				if (stickers.size >= MAX_INSTALLED_STICKERS) break
			}
		} catch (error) {
			// A single unavailable pack is harmless. Stop on a global limit or timeout.
			if (
				/FLOOD|STICKER_CATALOG_TIMEOUT|AUTH_KEY|SESSION_REVOKED|TIMEOUT|disconnect/i.test(
					String(error),
				)
			)
				break
		}
	}
	return [...stickers.values()]
}

export async function installedStickerCatalog(
	client: TelegramClient,
	accountId: string,
): Promise<readonly InstalledSticker[]> {
	const cached = stickerCache.get(accountId)
	if (cached && Date.now() < cached.expires) return cached.stickers
	const inFlight = catalogLoads.get(accountId)
	if (inFlight) return inFlight
	if (catalogLoads.size >= MAX_CACHED_ACCOUNTS) return []
	const current = (): boolean => catalogLoads.get(accountId) === job
	const job: Promise<readonly InstalledSticker[]> = Promise.resolve()
		.then(async () => {
			if (!current()) return []
			const stickers = await readInstalledCatalog(client, current).catch(() => [])
			if (!current()) return []
			stickerCache.delete(accountId)
			stickerCache.set(accountId, {
				expires: Date.now() + (stickers.length ? STICKER_CACHE_TTL_MS : 60_000),
				stickers,
			})
			if (stickerCache.size > MAX_CACHED_ACCOUNTS)
				stickerCache.delete(stickerCache.keys().next().value!)
			return stickers
		})
		.finally(() => {
			if (current()) catalogLoads.delete(accountId)
		})
	catalogLoads.set(accountId, job)
	return job
}

export function invalidateStickerCache(accountId: string): void {
	catalogLoads.delete(accountId)
	stickerCache.delete(accountId)
	for (const key of stickerSetCache.keys()) {
		if (key.startsWith(`${accountId}:`)) stickerSetCache.delete(key)
	}
}

export interface StickerSelection<T extends InstalledSticker = InstalledSticker> {
	sticker: T
	matchedEmoji: boolean
	usedFallback: boolean
}

/**
 * Pure sticker pool selector. With `fallbackToAny` a requested emoji that has
 * no matching installed sticker falls back to any installed sticker instead of
 * returning undefined. Recent stickers are avoided when possible.
 */
export function selectInstalledSticker<T extends InstalledSticker>(
	stickers: readonly T[],
	options: {
		emoji?: string
		recentIds?: ReadonlySet<string>
		/** Document IDs the current conversation partner uses often. */
		preferredIds?: readonly string[]
		pickIndex?: (maxExclusive: number) => number
		fallbackToAny?: boolean
	} = {},
): StickerSelection<T> | undefined {
	if (stickers.length === 0) return undefined
	const wanted = normalizeEmoji(options.emoji)
	const matching = wanted
		? stickers.filter(
				(sticker) =>
					normalizeEmoji(sticker.emoji) === wanted || matchesStickerAlias(sticker, wanted),
			)
		: stickers
	let pool = matching
	let usedFallback = false
	if (wanted && matching.length === 0) {
		if (!options.fallbackToAny) return undefined
		pool = stickers
		usedFallback = true
	}
	const recentIds = options.recentIds ?? new Set<string>()
	const fresh = pool.filter((sticker) => !recentIds.has(String(sticker.document.id)))
	const candidates = fresh.length > 0 ? fresh : pool
	const preferredRank = new Map(
		(options.preferredIds ?? []).map((id, index, list) => [String(id), list.length - index]),
	)
	// Bias toward a person's familiar stickers without making the same sticker
	// mandatory. A preferred sticker gets a few weighted slots, while recent
	// stickers are still excluded whenever another matching choice exists.
	const weighted = candidates.flatMap((sticker) => {
		const rank = preferredRank.get(String(sticker.document.id)) ?? 0
		const weight = rank > 0 ? Math.min(4, 1 + rank) : 1
		return Array.from({ length: weight }, () => sticker)
	})
	const pickIndex = options.pickIndex ?? ((maxExclusive: number) => randomInt(maxExclusive))
	const rawIndex = pickIndex(weighted.length)
	const index =
		Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < weighted.length ? rawIndex : 0
	const chosen = weighted[index] ?? candidates[0]
	if (!chosen) return undefined
	return {
		sticker: chosen,
		matchedEmoji: wanted ? !usedFallback : true,
		usedFallback,
	}
}

export function formatStickerEmojiHint(available: readonly string[], maxEmoji: number = 6): string {
	const unique: string[] = []
	for (const value of available) {
		const normalized = normalizeEmoji(value)
		if (!normalized || unique.includes(normalized)) continue
		unique.push(normalized)
		if (unique.length >= maxEmoji) break
	}
	if (unique.length === 0) {
		return "No sticker packs are installed on this Telegram account. Install a sticker pack in Telegram, or use a reaction instead."
	}
	return `If none fits, send nothing. Otherwise choose a matching emoji from ${unique.join(" ")}`
}

export function isFileReferenceExpiredError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error)
	return (
		message.includes("FILE_REFERENCE_EXPIRED") ||
		message.includes("FILE_REFERENCE_INVALID") ||
		message.includes("FILE_REFERENCE_EMPTY")
	)
}

export async function pickInstalledSticker(
	client: TelegramClient,
	accountId: string,
	emoji?: string,
	options: { fallbackToAny?: boolean; preferredIds?: readonly string[] } = {},
): Promise<InstalledSticker | undefined> {
	const stickers = await installedStickerCatalog(client, accountId)
	if (stickers.length === 0) return undefined
	const selected = selectInstalledSticker(stickers, {
		emoji,
		recentIds: new Set(recentStickers.get(accountId) ?? []),
		preferredIds: options.preferredIds,
		fallbackToAny: options.fallbackToAny === true,
	})
	if (!selected) return undefined
	rememberSticker(accountId, String(selected.sticker.document.id))
	return selected.sticker
}

export async function pickInstalledStickerForRequest(
	client: TelegramClient,
	accountId: string,
	emoji?: string,
	options: { preferredIds?: readonly string[] } = {},
): Promise<StickerSelection | undefined> {
	const stickers = await installedStickerCatalog(client, accountId)
	if (stickers.length === 0) return undefined
	const selected = selectInstalledSticker(stickers, {
		emoji,
		recentIds: new Set(recentStickers.get(accountId) ?? []),
		preferredIds: options.preferredIds,
		fallbackToAny: false,
	})
	if (!selected) return undefined
	rememberSticker(accountId, String(selected.sticker.document.id))
	return selected
}

export async function listStickerEmoji(
	client: TelegramClient,
	accountId: string,
): Promise<string[]> {
	const stickers = await installedStickerCatalog(client, accountId)
	return Array.from(
		new Set(
			stickers
				.flatMap((sticker) => [sticker.emoji, ...(sticker.aliases ?? [])].map(normalizeEmoji))
				.filter((emoji): emoji is string => Boolean(emoji)),
		),
	)
}

export interface StickerSetSummary {
	title: string
	shortName: string
	count: number
}

export interface ReactionSummary {
	emoji: string
	count: number
	me: boolean
}

interface StickerSetCacheEntry {
	loadedAt: number
	stickers: InstalledSticker[]
}

const stickerSetCache = new Map<string, StickerSetCacheEntry>()
const reactionEmojiCache = new Map<string, { loadedAt: number; emoji: string[] }>()

function stickerSetCacheKey(accountId: string, shortName: string): string {
	return `${accountId}:${shortName.toLowerCase()}`
}

function documentsToStickers(
	documents: Api.TypeDocument[],
	setId: string,
	setName: string,
	detail?: Pick<Api.messages.StickerSet, "packs" | "keywords">,
): InstalledSticker[] {
	const rows = new Map<string, InstalledSticker>()
	for (const candidate of documents.slice(0, 256)) {
		if (!(candidate instanceof Api.Document) || !/^-?[1-9]\d{0,18}$/u.test(String(candidate.id)))
			continue
		if (rows.has(String(candidate.id))) continue
		if (
			candidate.fileReference?.length === 0 ||
			(candidate.mimeType &&
				!/^(?:image\/webp|application\/x-tgsticker|video\/webm)$/iu.test(candidate.mimeType))
		)
			continue
		const attributes = candidate.attributes ?? []
		if (
			attributes.some(
				(a) =>
					a instanceof Api.DocumentAttributeCustomEmoji ||
					(a instanceof Api.DocumentAttributeSticker && (a.mask || a.maskCoords)),
			)
		)
			continue
		const sticker = attributes.find(
			(a): a is Api.DocumentAttributeSticker => a instanceof Api.DocumentAttributeSticker,
		)
		if (!sticker) continue
		if (
			setId !== "recent" &&
			sticker.stickerset instanceof Api.InputStickerSetID &&
			String(sticker.stickerset.id) !== setId
		)
			continue
		// Keep the original document intact, including Premium video thumbnails.
		const [emoji = "", ...aliases] = metadataEmoji(sticker.alt)
		rows.set(String(candidate.id), {
			document: candidate,
			emoji,
			aliases,
			keywords: [],
			setId,
			setName,
		})
	}
	for (const pack of (detail?.packs ?? []).slice(0, 512)) {
		if (!Array.isArray(pack?.documents)) continue
		const tags = metadataEmoji(pack.emoticon)
		for (const id of pack.documents.slice(0, 256)) {
			const row = rows.get(String(id))
			if (!row?.aliases) continue
			for (const tag of tags) {
				if (!row.emoji) row.emoji = tag
				else if (tag !== row.emoji && row.aliases.length < 12 && !row.aliases.includes(tag))
					row.aliases.push(tag)
			}
		}
	}
	for (const group of (detail?.keywords ?? []).slice(0, 512)) {
		const row = rows.get(String(group?.documentId))
		if (!row?.keywords || row.keywords.length >= 16 || !Array.isArray(group.keyword)) continue
		for (const raw of group.keyword.slice(0, 32)) {
			if (typeof raw !== "string" || raw.length > 36) continue
			const word = raw.trim().toLowerCase().replace(/ +/gu, " ")
			if (!/^\p{L}[\p{L}\p{M}\d-]*(?: \p{L}[\p{L}\p{M}\d-]*){0,2}$/u.test(word)) continue
			if (!row.keywords.includes(word)) row.keywords.push(word)
			if (row.keywords.length >= 16) break
		}
	}
	return [...rows.values()]
}

export async function getStickerSetDocuments(
	client: TelegramClient,
	accountId: string,
	shortName: string,
): Promise<InstalledSticker[]> {
	const key = stickerSetCacheKey(accountId, shortName)
	const cached = stickerSetCache.get(key)
	if (cached && Date.now() - cached.loadedAt < STICKER_CACHE_TTL_MS) {
		return cached.stickers
	}

	const detail = await client.invoke(
		new Api.messages.GetStickerSet({
			stickerset: new Api.InputStickerSetShortName({ shortName }),
			hash: 0,
		}),
	)
	if (!("documents" in detail) || !Array.isArray(detail.documents)) return []
	if (detail.set && !usableSet(detail.set)) return []
	const setId = "set" in detail ? String(detail.set.id) : shortName
	const setName = "set" in detail ? detail.set.title : shortName
	const stickers = documentsToStickers(detail.documents, setId, setName, detail)
	stickerSetCache.set(key, { loadedAt: Date.now(), stickers })
	return stickers
}

export async function listInstalledStickerSets(
	client: TelegramClient,
): Promise<StickerSetSummary[]> {
	const all = await client.invoke(new Api.messages.GetAllStickers({ hash: bigInt(0) }))
	const sets = "sets" in all && Array.isArray(all.sets) ? all.sets : []
	return sets.map((set) => ({
		title: set.title,
		shortName: set.shortName,
		count: set.count,
	}))
}

export async function searchStickerSets(
	client: TelegramClient,
	query: string,
): Promise<StickerSetSummary[]> {
	const result = await client.invoke(
		new Api.messages.SearchStickerSets({ q: query, hash: bigInt(0) }),
	)
	const sets = "sets" in result && Array.isArray(result.sets) ? result.sets : []
	return sets.map((covered) => ({
		title: covered.set.title,
		shortName: covered.set.shortName,
		count: covered.set.count,
	}))
}

export async function getRecentStickerDocuments(
	client: TelegramClient,
): Promise<InstalledSticker[]> {
	const result = await client.invoke(new Api.messages.GetRecentStickers({ hash: bigInt(0) }))
	if (!("stickers" in result) || !Array.isArray(result.stickers)) return []
	return documentsToStickers(result.stickers, "recent", "recent")
}

export async function pickRecentSticker(
	client: TelegramClient,
	accountId: string,
): Promise<InstalledSticker | undefined> {
	const stickers = (await getRecentStickerDocuments(client)).flatMap((raw) => {
		const item = stickerForUse(raw)
		return item && !unsuitable.test([item.emoji, ...(item.keywords ?? [])].join(" ")) ? [item] : []
	})
	if (stickers.length === 0) return undefined
	const recent = new Set(recentStickers.get(accountId) ?? [])
	const fresh = stickers.filter((sticker) => !recent.has(String(sticker.document.id)))
	const candidates = fresh.length > 0 ? fresh : stickers
	const chosen = candidates[randomInt(candidates.length)]
	if (!chosen) return undefined
	rememberSticker(accountId, String(chosen.document.id))
	return chosen
}

export const REACTION_FALLBACK_EMOJIS = ["👍", "🔥", "😂", "🎉"] as const

export function normalizeReactionEmoji(value: string): string {
	return value.replace(/\uFE0F/g, "").trim()
}

const heartEmoji = /[❤💜💛💚💙🧡🩷🩵💕💞💓💗💖💘💝]/u

/** Explicit reactions obey the same persona boundary as automatic expressions. */
export function assertReactionEmojisAllowed(emojis: readonly string[]): void {
	const blocked = emojis
		.map(normalizeReactionEmoji)
		.filter((emoji) => emoji.length > 0 && (unsuitable.test(emoji) || heartEmoji.test(emoji)))
	if (blocked.length > 0)
		throw new Error(
			`[telegram-userbot] Reaction ${blocked.join(" ")} is not allowed by the persona rules. Do not retry hearts or kisses.`,
		)
}

/** Automatic substitutions must preserve sentiment, especially for sad or serious messages. */
export function matchingReactionFallbacks(emojis: readonly string[]): string[] {
	if (emojis.length !== 1) return []
	const emoji = normalizeReactionEmoji(emojis[0])
	if (["🤣", "😹"].includes(emoji)) return ["😂"]
	return []
}

export function isReactionInvalidError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error)
	return message.toUpperCase().includes("REACTION_INVALID")
}

export interface ReactionAttempt {
	emojis: string[]
	fallback: boolean
}

export function buildReactionAttempts(
	requested: readonly string[],
	fallbacks: readonly string[] = REACTION_FALLBACK_EMOJIS,
): ReactionAttempt[] {
	const normalizedRequested: string[] = []
	for (const value of requested) {
		const emoji = normalizeReactionEmoji(value)
		if (emoji && !normalizedRequested.includes(emoji)) normalizedRequested.push(emoji)
	}
	const attempts: ReactionAttempt[] = []
	if (normalizedRequested.length > 0) {
		attempts.push({ emojis: normalizedRequested, fallback: false })
	}
	const tried = new Set(normalizedRequested)
	for (const value of fallbacks) {
		const emoji = normalizeReactionEmoji(value)
		if (!emoji || tried.has(emoji)) continue
		tried.add(emoji)
		attempts.push({ emojis: [emoji], fallback: true })
	}
	return attempts
}

export type ReactionFallbackResult =
	| {
			ok: true
			emojis: string[]
			usedFallback: boolean
			requestedEmojis: string[]
			tried: string[]
	  }
	| {
			ok: false
			tried: string[]
			error: unknown
			requestedEmojis: string[]
	  }

export async function sendReactionWithFallback(params: {
	emojis: readonly string[]
	addToExisting?: boolean
	send: (emojis: string[], addToExisting: boolean) => Promise<void>
	fallbacks?: readonly string[]
}): Promise<ReactionFallbackResult> {
	const attempts = buildReactionAttempts(params.emojis, params.fallbacks).filter(
		(attempt) =>
			!attempt.fallback ||
			attempt.emojis.every((emoji) => !unsuitable.test(normalizeReactionEmoji(emoji))),
	)
	const requestedEmojis = attempts[0]?.fallback ? [] : (attempts[0]?.emojis ?? [])
	const tried: string[] = []
	let lastError: unknown = new Error("REACTION_EMPTY")
	for (const attempt of attempts) {
		tried.push(...attempt.emojis)
		try {
			await params.send(attempt.emojis, params.addToExisting === true)
			return {
				ok: true,
				emojis: attempt.emojis,
				usedFallback: attempt.fallback,
				requestedEmojis,
				tried,
			}
		} catch (error) {
			lastError = error
			if (!isReactionInvalidError(error)) {
				return { ok: false, tried, error, requestedEmojis }
			}
		}
	}
	return { ok: false, tried, error: lastError, requestedEmojis }
}

export async function sendReaction(
	client: TelegramClient,
	peer: Api.TypeEntityLike,
	messageId: number,
	emoji?: string | string[],
	addToExisting = false,
): Promise<void> {
	const emojis = Array.isArray(emoji) ? emoji : emoji ? [emoji] : []
	assertReactionEmojisAllowed(emojis)
	const reactionList: Api.TypeReaction[] = []

	if (addToExisting && emojis.length > 0) {
		const [message] = await client.getMessages(peer, { ids: [messageId] })
		for (const result of message?.reactions?.results ?? []) {
			if (result.chosenOrder != null) reactionList.push(result.reaction)
		}
	}

	for (const value of emojis) {
		const normalized = normalizeReactionEmoji(value)
		if (normalized) reactionList.push(new Api.ReactionEmoji({ emoticon: normalized }))
	}

	await client.invoke(
		new Api.messages.SendReaction({
			peer,
			msgId: messageId,
			reaction: reactionList,
			addToRecent: true,
		}),
	)
}

export async function getMessageReactions(
	client: TelegramClient,
	peer: Api.TypeEntityLike,
	messageId: number,
): Promise<ReactionSummary[]> {
	const [message] = await client.getMessages(peer, { ids: [messageId] })
	const summaries: ReactionSummary[] = []
	for (const result of message?.reactions?.results ?? []) {
		const reaction = result.reaction
		if (reaction instanceof Api.ReactionEmoji) {
			summaries.push({
				emoji: reaction.emoticon,
				count: result.count,
				me: result.chosenOrder != null,
			})
		} else if (reaction instanceof Api.ReactionCustomEmoji) {
			summaries.push({
				emoji: `custom:${reaction.documentId}`,
				count: result.count,
				me: result.chosenOrder != null,
			})
		} else if (reaction instanceof Api.ReactionPaid) {
			summaries.push({ emoji: "★", count: result.count, me: result.chosenOrder != null })
		}
	}
	return summaries
}

export async function listReactionEmoji(
	client: TelegramClient,
	accountId: string,
): Promise<string[]> {
	const cached = reactionEmojiCache.get(accountId)
	if (cached && Date.now() - cached.loadedAt < STICKER_CACHE_TTL_MS) return cached.emoji

	const top = await client.invoke(new Api.messages.GetTopReactions({ limit: 30, hash: bigInt(0) }))
	const recent = await client.invoke(
		new Api.messages.GetRecentReactions({ limit: 30, hash: bigInt(0) }),
	)
	const emoji = new Set<string>()
	for (const result of [top, recent]) {
		if (!("reactions" in result) || !Array.isArray(result.reactions)) continue
		for (const reaction of result.reactions) {
			if (reaction instanceof Api.ReactionEmoji) emoji.add(reaction.emoticon)
		}
	}
	const values = Array.from(emoji)
	reactionEmojiCache.set(accountId, { loadedAt: Date.now(), emoji: values })
	return values
}

export async function sendTyping(
	client: TelegramClient,
	peer: Api.TypeEntityLike,
	kind: "typing" | "photo" | "document" | "voice" | "cancel" = "typing",
	threadId?: number,
): Promise<void> {
	const action =
		kind === "photo"
			? new Api.SendMessageUploadPhotoAction({ progress: 0 })
			: kind === "document"
				? new Api.SendMessageUploadDocumentAction({ progress: 0 })
				: kind === "voice"
					? new Api.SendMessageRecordAudioAction()
					: kind === "cancel"
						? new Api.SendMessageCancelAction()
						: new Api.SendMessageTypingAction()
	await client.invoke(new Api.messages.SetTyping({ peer, action, topMsgId: threadId }))
}

export async function sendStickerDocument(
	client: TelegramClient,
	peer: Api.TypeEntityLike,
	sticker: InstalledSticker,
	options: {
		replyToMessageId?: number
		threadId?: number
		silent?: boolean
	} = {},
): Promise<Api.Message> {
	const id = String(sticker.document.id)
	if (drawingById.has(id)) {
		const sent = sentDrawings.get(client) ?? new Map<string, number>()
		sent.set(id, Date.now())
		sentDrawings.set(client, sent)
	}
	return (await client.sendFile(peer, {
		file: sticker.document,
		replyTo: options.replyToMessageId ?? options.threadId,
		topMsgId: options.threadId,
		silent: options.silent,
	})) as Api.Message
}
