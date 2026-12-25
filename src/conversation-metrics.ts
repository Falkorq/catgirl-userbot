import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { writeJsonAtomic } from "./atomic-write.js"
import { isQuestion } from "./questions.js"

type Sample = {
	cancelled?: boolean
	addressed: boolean
	queueMs: number
	generationMs: number
	composingMs?: number
	deliveryMs: number
	failed: boolean
	question: boolean
	outcome: "text" | "silence" | "nonverbal"
	continued: boolean
	text: string
}
type StickerSource =
	"requested" | "unclear" | "model" | "standalone" | "afterText" | "initiative" | "decline"
type Counters = {
	skips: Record<"stale" | "cancelled" | "partial" | "unconfirmed", number>
	deliberateSilence: number
	stickerSources: Record<string, Partial<Record<StickerSource, number>>>
	start: number
	turns: number
	directed: number
	silence: number
	unansweredQuestions: number
	errors: number
	texts: number
	lower: number
	questions: number
	continued: number
	responses: number
	initiatives: number
	expressions: Record<"reaction" | "sticker" | "unavailable" | "unknown", number>
	backgroundTokens: number
	wordCounts: number[]
	queue: number[]
	generation: number[]
	composing: number[]
	totalText: number[]
	longText: number[]
	dashes: number
	delivery: number[]
}
const median = (series: number[]) =>
	series.length ? [...series].sort((a, b) => a - b)[Math.floor(series.length / 2)] : null
const duration = (ms: number) => (Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0)
// Count only requests made in the parent turn. A call is not proof of a
// successful spawn or of delivery. Never store a task, argument or session ID.
export function countHelperCalls(content: unknown) {
	let spawnCalls = 0,
		yieldCalls = 0
	if (Array.isArray(content)) {
		for (const item of content) {
			if (item?.type !== "toolCall") continue
			const name = item.name === "dispatch_action" ? item.arguments?.id : item.name
			if (name === "sessions_spawn" || name === "openclaw:core:sessions_spawn") spawnCalls++
			if (name === "sessions_yield" || name === "openclaw:core:sessions_yield") yieldCalls++
		}
	}
	return { spawnCalls, yieldCalls }
}
const MAX_TRANSCRIPT_ROWS = 4096
const MAX_TRANSCRIPT_MS = 150
const MAX_ZSTD_OUTPUT_BYTES = 262_144

async function transcriptUsage(workspace: string, accountId: string, start: number, end: number) {
	try {
		const { DatabaseSync } = await import("node:sqlite")
		const { zstdDecompressSync } = await import("node:zlib")
		const db = new DatabaseSync(
			join(dirname(workspace), "agents", "userbot", "agent", "openclaw-agent.sqlite"),
			{ readOnly: true, timeout: 50 },
		)
		try {
			const hasActive = Boolean(
				db
					.prepare(
						"SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_transcript_active_events'",
					)
					.get(),
			)
			const eventTable = hasActive ? "session_transcript_active_events" : "transcript_events"
			const rows = db.prepare(
				`SELECT e.event_json,e.event_zstd FROM ${eventTable} e INNER JOIN session_nodes n ON e.session_id=n.current_session_id WHERE (n.session_key LIKE ? OR (? = 'default' AND (n.session_key LIKE 'agent:userbot:telegram-userbot:group:%' OR n.session_key LIKE 'agent:userbot:telegram-userbot:direct:%' OR n.session_key LIKE 'agent:userbot:telegram-userbot:user:%'))) AND e.message_role='assistant' AND e.created_at BETWEEN ? AND ?`,
			)
			const prefix = `agent:userbot:telegram-userbot:${accountId}:%`
			const startedAt = Date.now()
			let seen = 0
			let tokens = 0,
				measurements = 0,
				helperSpawnCalls = 0,
				helperYieldCalls = 0
			for (const row of rows.iterate(prefix, accountId, start, end)) {
				seen += 1
				if (seen > MAX_TRANSCRIPT_ROWS || Date.now() - startedAt > MAX_TRANSCRIPT_MS) break
				const raw =
					row.event_json ??
					zstdDecompressSync(row.event_zstd as Uint8Array, {
						maxOutputLength: MAX_ZSTD_OUTPUT_BYTES,
					}).toString("utf8")
				const message = JSON.parse(String(raw))?.message
				const usage = message?.usage
				const counts = countHelperCalls(message?.content)
				helperSpawnCalls += counts.spawnCalls
				helperYieldCalls += counts.yieldCalls
				if (Number.isSafeInteger(usage?.totalTokens)) {
					tokens += usage.totalTokens
					measurements++
				}
			}
			return { tokens, measurements, helperSpawnCalls, helperYieldCalls }
		} finally {
			db.close()
		}
	} catch {
		return null
	}
}
export type ConversationMetrics = Awaited<ReturnType<typeof openConversationMetrics>>
export async function openConversationMetrics(options: {
	workspaceDir: string
	accountId: string
	onError: () => void
}) {
	const suffix = createHash("sha256").update(options.accountId).digest("hex").slice(0, 12)
	const dir = join(options.workspaceDir, ".yuki", "metrics")
	const path = join(dir, `turns-delivery-v2-${suffix}.json`)
	const report = join(dir, `first-100-delivery-v2-${suffix}.json`)
	let c: Counters = {
		skips: { stale: 0, cancelled: 0, partial: 0, unconfirmed: 0 },
		deliberateSilence: 0,
		stickerSources: {},
		start: Date.now(),
		turns: 0,
		directed: 0,
		silence: 0,
		unansweredQuestions: 0,
		errors: 0,
		texts: 0,
		lower: 0,
		questions: 0,
		continued: 0,
		responses: 0,
		initiatives: 0,
		expressions: { reaction: 0, sticker: 0, unavailable: 0, unknown: 0 },
		backgroundTokens: 0,
		wordCounts: [],
		queue: [],
		generation: [],
		composing: [],
		totalText: [],
		longText: [],
		dashes: 0,
		delivery: [],
	}
	try {
		const prior = JSON.parse(await readFile(path, "utf8"))
		if (Array.isArray(prior?.queue) && Number.isSafeInteger(prior.directed)) c = { ...c, ...prior }
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") options.onError()
	}
	let tail = Promise.resolve()
	let saveScheduled = false
	let pendingReport = false
	async function atomic(file: string, data: unknown) {
		await writeJsonAtomic(file, data, { dirMode: 0o700, spaces: 2 })
	}
	function store(first = false) {
		if (first) pendingReport = true
		if (saveScheduled) return
		saveScheduled = true
		tail = tail
			.catch(() => {})
			.then(async () => {
				saveScheduled = false
				const writeReport = pendingReport
				pendingReport = false
				const data = structuredClone(c)
				const end = Date.now()
				if (writeReport) {
					const usage = await transcriptUsage(
						options.workspaceDir,
						options.accountId,
						data.start,
						end,
					)
					await atomic(report, {
						from: new Date(data.start).toISOString(),
						to: new Date(end).toISOString(),
						addressed: data.directed,
						allTurns: data.turns,
						errors: data.errors,
						unansweredQuestions: data.unansweredQuestions,
						deliberateOrUnconfirmedSilence: data.silence,
						silentWithoutDeliveryError: data.deliberateSilence,
						skips: data.skips,
						stickerSources: data.stickerSources,
						continued: data.continued,
						continuedWithResponse: data.responses,
						initiatives: data.initiatives,
						expressions: data.expressions,
						backgroundTokens: data.backgroundTokens,
						activeTranscriptUsage: usage,
						texts: data.texts,
						startsLowercase: data.lower,
						asksQuestion: data.questions,
						textsWithLongDash: data.dashes,
						timedTexts: data.totalText.length,
						timedLongTexts: data.longText.length,
						medianWords: median(data.wordCounts),
						medianMs: {
							waitingAndPreparation: median(data.queue),
							generationWithTools: median(data.generation),
							composing: median(data.composing),
							textEndToEnd: median(data.totalText),
							textAtLeast20WordsEndToEnd: median(data.longText),
							delivery: median(data.delivery),
						},
					})
				}
				await atomic(path, data)
			})
			.catch(options.onError)
	}
	function observe(s: Sample) {
		c.turns++
		if (s.addressed) {
			c.directed++
			if (s.question && s.outcome === "silence") c.unansweredQuestions++
		}
		if (s.failed) c.errors++
		if (s.outcome === "silence") {
			c.silence++
			if (!s.cancelled && !s.failed) c.deliberateSilence++
		}
		if (s.continued) {
			c.continued++
			if (s.outcome !== "silence") c.responses++
		}
		if (s.text) {
			c.texts++
			if (/^\p{Ll}/u.test(s.text.trim())) c.lower++
			if (isQuestion(s.text)) c.questions++
			const words = s.text.trim().split(/\s+/u).length
			c.wordCounts.push(words)
			if (/[—―]/u.test(s.text)) c.dashes++
			const composing = duration(s.composingMs ?? 0)
			const total = duration(s.queueMs + s.generationMs + composing + s.deliveryMs)
			c.composing.push(composing)
			c.totalText.push(total)
			if (words >= 20) c.longText.push(total)
		}
		c.queue.push(duration(s.queueMs))
		c.generation.push(duration(s.generationMs))
		if (s.deliveryMs > 0) c.delivery.push(duration(s.deliveryMs))
		for (const series of [
			c.queue,
			c.generation,
			c.delivery,
			c.wordCounts,
			c.composing,
			c.totalText,
			c.longText,
		])
			if (series.length > 1000) series.shift()
		store(s.addressed && c.directed === 100)
	}
	return {
		observe,
		skipped(reason: keyof Counters["skips"]) {
			c.skips[reason]++
			store()
		},
		expression(kind: keyof Counters["expressions"], chatId?: string, source?: StickerSource) {
			c.expressions[kind]++
			if (kind === "sticker" && source && chatId && /^-\d+$/u.test(chatId)) {
				const key = createHash("sha256")
					.update(JSON.stringify([options.accountId, chatId]))
					.digest("hex")
					.slice(0, 16)
				c.stickerSources[key] ??= {}
				const room = c.stickerSources[key]
				room[source] = (room[source] ?? 0) + 1
			}
			store()
		},
		background(tokens: number) {
			c.backgroundTokens += duration(tokens)
			store()
		},
		initiative() {
			c.initiatives++
			store()
		},
		flush: () => tail,
	}
}
