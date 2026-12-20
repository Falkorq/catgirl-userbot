import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Api } from "telegram"
import { type Emotion, requestedEmotion } from "./actions.js"
import { raceWithAbort } from "./lifecycle.js"
import { type SocialObservation, socialMemoryCommand } from "./social-memory.js"
import { drawingById } from "./sticker-drawings.js"

const DAY = 86_400_000
const RETENTION = 90 * DAY
const MAX_CONTACTS = 256
const MAX_STICKERS_PER_CONTACT = 12

export type StickerPreferenceScope = { chatId: string; senderId: string }
export type StickerPreference = {
	chatId: string
	senderId: string
	stickers: Array<{ documentId: string; count: number; lastAt: number; emotion?: Emotion }>
}

type StoredPreference = StickerPreference & { lastAt: number; lastId?: number }
type Options = {
	workspaceDir: string
	accountId: string
	onError?: (error: unknown) => void
	now?: () => number
	dryRun?: boolean
}

const hash = (...parts: string[]) =>
	createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32)
const validId = (value: unknown) => typeof value === "string" && /^[1-9]\d{0,30}$/u.test(value)
const validScope = (scope: StickerPreferenceScope) =>
	/^-?[1-9]\d{0,18}$/u.test(scope.chatId) &&
	/^[1-9]\d{0,18}$/u.test(scope.senderId) &&
	(scope.chatId.startsWith("-") || scope.senderId === scope.chatId)

/** Return the document and its broad semantic tag without downloading the sticker. */
export function incomingStickerPreference(
	message: Api.Message,
): { documentId: string; emotion?: Emotion } | undefined {
	if (
		message.out ||
		message.fwdFrom ||
		message.viaBotId ||
		!(message.media instanceof Api.MessageMediaDocument) ||
		!(message.media.document instanceof Api.Document)
	)
		return
	const document = message.media.document
	const sticker = document.attributes?.find(
		(attribute): attribute is Api.DocumentAttributeSticker =>
			attribute instanceof Api.DocumentAttributeSticker,
	)
	if (!sticker) return
	const documentId = document.id.toString()
	if (!validId(documentId)) return
	const emotion =
		drawingById.get(documentId)?.mood ??
		(typeof sticker.alt === "string" ? requestedEmotion(sticker.alt) : undefined)
	return emotion ? { documentId, emotion } : { documentId }
}

/**
 * Small, local preference store. It keeps only sticker document IDs and coarse
 * counts. It never writes message text, names, pack titles or media bytes.
 */
export async function openStickerPreferences(options: Options) {
	const account = hash(options.accountId)
	const path = join(options.workspaceDir, ".yuki", "stickers", `${account}.json`)
	const now = options.now ?? Date.now
	const rows = new Map<string, StoredPreference>()
	const imported = new Set<string>()
	const lastDrawing = new Map<string, { id: string; at: number }>()
	const withdrawn = new Set<string>()
	let failed = false
	let tail = Promise.resolve()

	const report = (error: unknown) => {
		failed = true
		try {
			options.onError?.(error)
		} catch {}
	}
	const key = (scope: StickerPreferenceScope) => hash(account, scope.chatId, scope.senderId)
	const prune = (at: number) => {
		for (const [id, row] of rows) {
			row.stickers = row.stickers
				.filter((item) => Number.isSafeInteger(item.lastAt) && at - item.lastAt < RETENTION)
				.sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
				.slice(0, MAX_STICKERS_PER_CONTACT)
			if (row.stickers.length === 0 || at - row.lastAt >= RETENTION) rows.delete(id)
		}
		while (rows.size > MAX_CONTACTS) rows.delete(rows.keys().next().value!)
	}

	try {
		const data = JSON.parse(await readFile(path, "utf8"))
		if (data?.version !== 1 || data.account !== account || !Array.isArray(data.rows))
			throw new Error("Invalid sticker preference record")
		if (Array.isArray(data.lastDrawing))
			for (const item of data.lastDrawing.slice(-32)) {
				const drawing = item && drawingById.get(item.id)
				if (
					drawing &&
					Number.isSafeInteger(item.at) &&
					item.at <= now() &&
					now() - item.at < 86400000
				)
					lastDrawing.set(drawing.mood, { id: item.id, at: item.at })
			}
		for (const [source, target] of [
			[data.importRevision === 2 ? data.imported : undefined, imported],
			[data.withdrawn, withdrawn],
		] as const) {
			if (Array.isArray(source))
				for (const id of source.slice(-512)) {
					if (typeof id === "string" && /^[a-f0-9]{32}$/u.test(id)) target.add(id)
				}
		}
		for (const raw of data.rows.slice(-MAX_CONTACTS)) {
			if (
				!raw ||
				!validScope(raw) ||
				!Number.isSafeInteger(raw.lastAt) ||
				!Array.isArray(raw.stickers)
			)
				continue
			const stickers = raw.stickers
				.filter(
					(item: any) =>
						validId(item?.documentId) &&
						Number.isSafeInteger(item.count) &&
						item.count > 0 &&
						Number.isSafeInteger(item.lastAt) &&
						(item.emotion === undefined || typeof item.emotion === "string"),
				)
				.map((item: any) => ({
					documentId: item.documentId,
					count: Math.min(100, item.count),
					lastAt: item.lastAt,
					...(item.emotion ? { emotion: item.emotion as Emotion } : {}),
				}))
			rows.set(key(raw), {
				chatId: raw.chatId,
				senderId: raw.senderId,
				lastAt: raw.lastAt,
				lastId: Number.isSafeInteger(raw.lastId) ? raw.lastId : undefined,
				stickers,
			})
		}
		prune(now())
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") report(error)
	}

	async function writeSnapshot() {
		if (options.dryRun) return
		const body = JSON.stringify({
			version: 1,
			lastDrawing: [...lastDrawing.values()].filter((item) => now() - item.at < 86400000),
			account,
			rows: [...rows.values()],
			importRevision: 2,
			imported: [...imported],
			withdrawn: [...withdrawn],
		})
		const temp = `${path}.${randomUUID()}.tmp`
		await mkdir(dirname(path), { recursive: true, mode: 0o700 })
		try {
			await writeFile(temp, body, { encoding: "utf8", mode: 0o600, flag: "wx" })
			await rename(temp, path)
			failed = false
		} finally {
			await rm(temp, { force: true })
		}
	}
	function save() {
		if (options.dryRun) return
		tail = tail
			.catch(() => {})
			.then(writeSnapshot)
			.catch(report)
	}

	function observe(
		scope: StickerPreferenceScope,
		documentId: string,
		emotion?: Emotion,
		at = now(),
		messageId?: number,
	) {
		if (!validScope(scope) || !validId(documentId) || !Number.isSafeInteger(at)) return false
		prune(at)
		const id = key(scope)
		const row: StoredPreference = rows.get(id) ?? {
			chatId: scope.chatId,
			senderId: scope.senderId,
			lastAt: at,
			stickers: [],
		}
		if (messageId !== undefined) {
			if (!Number.isSafeInteger(messageId) || messageId <= (row.lastId ?? 0)) return false
			row.lastId = messageId
		}
		const item = row.stickers.find((candidate) => candidate.documentId === documentId)
		if (item) {
			item.count = Math.min(100, item.count + 1)
			item.lastAt = Math.max(item.lastAt, at)
			if (emotion) item.emotion = emotion
		} else {
			row.stickers.push({ documentId, count: 1, lastAt: at, ...(emotion ? { emotion } : {}) })
		}
		row.lastAt = Math.max(row.lastAt, at)
		row.stickers.sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
		row.stickers = row.stickers.slice(0, MAX_STICKERS_PER_CONTACT)
		rows.delete(id)
		rows.set(id, row)
		save()
		return true
	}

	function preferredIds(scope: StickerPreferenceScope, emotion?: Emotion): string[] {
		if (!validScope(scope)) return []
		const row = rows.get(key(scope))
		if (!row) return []
		const at = now()
		prune(at)
		return row.stickers
			.filter((item) => {
				const mood = drawingById.get(item.documentId)?.mood ?? item.emotion
				return item.count >= 2 && (!emotion || !mood || mood === emotion)
			})
			.sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
			.slice(0, 4)
			.map((item) => item.documentId)
	}

	function contacts(at = now()): StickerPreference[] {
		prune(at)
		return [...rows.values()].map(({ chatId, senderId, stickers }) => ({
			chatId,
			senderId,
			stickers: stickers.map((item) => ({ ...item })),
		}))
	}

	function forget(scope: StickerPreferenceScope) {
		if (!validScope(scope)) return
		const id = key(scope)
		rows.delete(id)
		withdrawn.add(id)
		save()
	}

	// Commit one whole chat and its completion mark in the same snapshot. Live
	// observations can overlap the scan, so never add historical totals to them.
	async function backfill(
		chatId: string,
		opts: {
			page: (offsetId: number, limit: number) => Promise<readonly Api.Message[]>
			allowed: (scope: StickerPreferenceScope) => boolean
			onExchange?: (input: SocialObservation) => void
			signal: AbortSignal
		},
	) {
		const room = hash(account, chatId)
		if (failed || imported.has(room) || !/^-?[1-9]\d{0,18}$/u.test(chatId)) return 0
		const at = now()
		const bySender = new Map<string, StoredPreference>()
		const stop = new Set<string>()
		const paused = new Set<string>()
		let offset = 0
		const seen = new Set<number>()
		const replies = new Set<number>()
		const outgoing = new Set<number>()
		const exchanges: Array<{ entry: SocialObservation; parent?: number }> = []
		let nextDirectAt: number | undefined
		for (let i = 0; i < 8; i++) {
			opts.signal.throwIfAborted()
			const page = await raceWithAbort(opts.page(offset, 100), opts.signal)
			let next = offset
			let end = false
			for (const m of page.slice(0, 100).sort((a, b) => (b?.id ?? 0) - (a?.id ?? 0))) {
				if (!m || !Number.isSafeInteger(m.id) || m.id <= 0 || seen.has(m.id)) continue
				seen.add(m.id)
				if (!next || next > m.id) next = m.id
				const directAnswer = nextDirectAt
				nextDirectAt = undefined
				if (m instanceof Api.MessageService || m instanceof Api.MessageEmpty) continue
				if (String(m.chatId) !== chatId) throw Error("Unexpected sticker history route")
				const date = m.date * 1000
				if (!Number.isSafeInteger(date) || date > at) continue
				if (date < at - 30 * DAY) {
					end = true
					continue
				}
				if (
					m.fwdFrom ||
					m.viaBotId ||
					m.post ||
					m.replyTo?.forumTopic ||
					m.replyTo?.replyToPeerId ||
					m.replyTo?.quoteText ||
					m.sender instanceof Api.Channel ||
					(m.sender instanceof Api.User && m.sender.bot)
				)
					continue
				if (m.out) {
					// Only the existence and routing of an actual reply matter here.
					// Neither old answer text nor tool output can supply a topic.
					if (m.message?.trim()) {
						outgoing.add(m.id)
						if (m.replyTo?.replyToMsgId) replies.add(m.replyTo.replyToMsgId)
						else if (!chatId.startsWith("-") && !m.replyTo) nextDirectAt = date
					}
					continue
				}
				const senderId = String(m.senderId)
				const scope = { chatId, senderId }
				if (!validScope(scope) || stop.has(senderId) || withdrawn.has(key(scope))) continue
				const control = socialMemoryCommand(m.message ?? "")
				if (control === "forget" || control === "pause" || control === "resume") {
					stop.add(senderId)
					if (control === "pause") {
						bySender.delete(senderId)
						paused.add(senderId)
					}
					continue
				}
				if (
					opts.onExchange &&
					(!m.replyTo || (m.replyTo.replyToMsgId && m.replyTo.replyToMsgId < m.id)) &&
					!m.media &&
					m.message &&
					m.message.length <= 150 &&
					!m.editDate &&
					(replies.has(m.id) ||
						(directAnswer && directAnswer >= date && directAnswer - date <= 90000)) &&
					opts.allowed(scope)
				) {
					exchanges.push({
						entry: { ...scope, messageId: m.id, now: new Date(date), text: m.message },
						parent: m.replyTo?.replyToMsgId,
					})
				}
				const sticker = incomingStickerPreference(m)
				if (!sticker || !opts.allowed(scope)) continue
				const row: StoredPreference = bySender.get(senderId) ?? {
					...scope,
					lastAt: date,
					lastId: m.id,
					stickers: [],
				}
				const hit = row.stickers.find((s) => s.documentId === sticker.documentId)
				if (hit) hit.count = Math.min(100, hit.count + 1)
				else row.stickers.push({ ...sticker, count: 1, lastAt: date })
				bySender.set(senderId, row)
			}
			if (end || page.length < 100) break
			if (!next || (offset && next >= offset)) throw Error("Sticker history did not advance")
			offset = next
		}
		opts.signal.throwIfAborted()
		for (const { entry, parent } of exchanges) {
			// Pages arrive newest first. Only the actual outgoing parent in the
			// same history can prove this was a reply to Yuki, including across pages.
			if (parent !== undefined && !outgoing.has(parent)) continue
			if (parent !== undefined) entry.isReply = entry.isReplyToSelf = true
			if (!paused.has(entry.senderId) && !withdrawn.has(key(entry)) && opts.allowed(entry))
				opts.onExchange?.(entry)
		}
		let total = 0
		for (const row of bySender.values()) {
			const id = key(row)
			if (!opts.allowed(row) || withdrawn.has(id)) continue
			const current = rows.get(id)
			if (current) {
				row.lastAt = Math.max(current.lastAt, row.lastAt)
				row.lastId = Math.max(current.lastId ?? 0, row.lastId ?? 0)
				for (const item of current.stickers) {
					const hit = row.stickers.find((s) => s.documentId === item.documentId)
					if (hit) {
						hit.count = Math.max(item.count, hit.count)
						hit.lastAt = Math.max(item.lastAt, hit.lastAt)
					} else row.stickers.push({ ...item })
				}
			}
			rows.set(id, row)
			total += row.stickers.filter((s) => s.count >= 2).length
		}
		prune(at)
		imported.add(room)
		save()
		await tail
		if (failed) throw Error("Sticker history unavailable")
		return total
	}

	return {
		observe,
		forget,
		backfill,
		preferredIds,
		noteDrawing(id: string) {
			const drawing = drawingById.get(id)
			if (!drawing) return
			lastDrawing.set(drawing.mood, { id, at: now() })
			save()
		},
		lastDrawing(mood: Emotion) {
			const item = lastDrawing.get(mood)
			return item && item.at <= now() && now() - item.at < 86400000 ? item.id : undefined
		},
		contacts,
		flush: async () => {
			await tail
			if (failed) throw new Error("Sticker preference write failed")
		},
	}
}

export type StickerPreferences = Awaited<ReturnType<typeof openStickerPreferences>>
