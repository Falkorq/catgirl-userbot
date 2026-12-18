import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { resolveAgentWorkspaceDir } from "openclaw/plugin-sdk/agent-runtime"
import type { OpenClawConfig } from "openclaw/plugin-sdk/core"
import {
	type Character,
	characterHint,
	feel,
	normalizeCharacter,
	recoverCharacter,
} from "./character.js"
import { isQuestion } from "./questions.js"

export type YukiOutcome = "text" | "nonverbal" | "silence"

export interface YukiGlobalState {
	sociability: number
	playfulness: number
	patience: number
	activity: number
}

export interface YukiProvocationRecord {
	count: number
	windowStartedAt: string
}

export interface YukiChatState {
	character?: Character
	topic: string
	topicKeywords: string[]
	topicUpdatedAt: string
	interest: number
	patience: number
	/** Temporary conversation mood. Older callers may omit both values. */
	energy?: number
	playfulness?: number
	provocationsBySender: Record<string, YukiProvocationRecord>
	ignoredStreak: number
	lastReplyAt?: string
	lastParticipationAt?: string
	lastDispatchAt?: string
}

export interface YukiState {
	version: 2
	updatedAt: string
	global: YukiGlobalState
	chats: Record<string, YukiChatState>
}

export interface YukiStatePaths {
	workspaceDir: string
	statePath: string
	chatDir(chatId: string): string
	chatMemoryPath(chatId: string, fileName: string): string
}

const STATE_VERSION = 2
const AGENT_ID = "userbot"
const MAX_STATE_VALUE = 100
const MAX_TOPIC_KEYWORDS = 3
const MAX_TOPIC_KEYWORD_LENGTH = 32
const MAX_TOPIC_SUMMARY_LENGTH = 40
const URL_TOKEN_PATTERN = /\S*:\/\/\S+/g
const GLOBAL_BASELINES: YukiGlobalState = {
	sociability: 60,
	playfulness: 60,
	patience: 60,
	activity: 60,
}
const CHAT_INTEREST_BASELINE = 50
const CHAT_PATIENCE_BASELINE = 60
const GLOBAL_DECAY_INTERVAL_MS = 10 * 60 * 1000
const CHAT_PATIENCE_RECOVERY_INTERVAL_MS = 5 * 60 * 1000
const CHAT_INTEREST_DECAY_INTERVAL_MS = 10 * 60 * 1000
const ENERGY_RECOVERY_INTERVAL_MS = 60 * 1000
const PLAYFULNESS_DECAY_INTERVAL_MS = 2 * 60 * 1000
// Keep a conversation through a short break, but don't carry it into the next part of the day.
const TOPIC_TTL_MS = 2 * 60 * 60 * 1000
const PROVOCATION_WINDOW_MS = 10 * 60 * 1000
const PROVOCATION_WORDS = new Set([
	"дура",
	"дурак",
	"тупая",
	"плешив",
	"плешивый",
	"плешивая",
	"заткнись",
	"инцел",
	"дебил",
	"дебилка",
	"идиот",
	"идиотка",
])
const WORD_SEPARATOR = /[^\p{L}\p{N}]+/u
const TOPIC_STOPWORDS = new Set(
	`просто щас чо шо типа типо понятно ага неа ладно вроде короче юки вообще чёт чет пока тоже время
и в во не что он на я с со как а то все она так его но да ты к у же вы за бы по только ее мне было вот от меня еще нет о из ему теперь когда даже ну вдруг ли если уже или ни быть был него до вас нибудь опять уж вам ведь там потом себя ничего ей может они тут где есть надо ней для мы тебя их чем была сам чтоб без будто чего раз тоже себе под будет ж тогда кто этот того потому этого какой совсем ним здесь этом один почти мой тем чтобы нее сейчас были куда зачем сказать всех никогда сегодня можно при наконец два об другой хоть после над больше тот через эти нас про всего них какая много разве три эту моя впрочем хорошо свою этой перед иногда лучше чуть том нельзя такой им более всегда конечно всю между
the and for are but not you all any can had her was one our out day get has him his how its new now old see two way who boy did she use with have this will your from they know want been good much some time very when come here just like long make many more only over such take than them well were what into that also about would there their which could other these those then because while should through where being under after before between both each few most own same too does doing`
		.split(/\s+/)
		.filter(Boolean),
)

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
	return value as Record<string, unknown>
}

function clampScore(value: number): number {
	return Math.min(MAX_STATE_VALUE, Math.max(0, value))
}

function normalizeScore(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback
	return clampScore(value)
}

function normalizeNonNegativeInteger(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 0
	return Math.max(0, Math.floor(value))
}

function normalizeTimestamp(value: unknown, fallback: string): string {
	if (typeof value !== "string") return fallback
	const trimmed = value.trim()
	if (!trimmed || Number.isNaN(Date.parse(trimmed))) return fallback
	return trimmed
}

function maybeTimestamp(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const trimmed = value.trim()
	if (!trimmed || Number.isNaN(Date.parse(trimmed))) return undefined
	return trimmed
}

function normalizeTopicKeywords(value: unknown): string[] {
	if (!Array.isArray(value)) return []
	const keywords: string[] = []
	for (const entry of value) {
		if (typeof entry !== "string") continue
		const keyword = entry.trim()
		if (!isTopicKeyword(keyword.toLowerCase())) continue
		if (keywords.includes(keyword)) continue
		keywords.push(keyword)
		if (keywords.length === MAX_TOPIC_KEYWORDS) break
	}
	return keywords
}

function normalizeProvocations(value: unknown): Record<string, YukiProvocationRecord> {
	const raw = asRecord(value)
	if (!raw) return {}
	const provocations: Record<string, YukiProvocationRecord> = {}
	for (const [senderId, entry] of Object.entries(raw)) {
		const record = asRecord(entry)
		if (!record) continue
		const count = normalizeNonNegativeInteger(record.count)
		if (count === 0) continue
		const windowStartedAt = maybeTimestamp(record.windowStartedAt)
		if (!windowStartedAt) continue
		provocations[senderId] = { count, windowStartedAt }
	}
	return provocations
}

function normalizeChatState(value: unknown, fallbackTimestamp: string): YukiChatState | undefined {
	const raw = asRecord(value)
	if (!raw) return undefined

	const chat: YukiChatState = {
		topic: typeof raw.topic === "string" ? raw.topic.trim() : "",
		topicKeywords: normalizeTopicKeywords(raw.topicKeywords),
		topicUpdatedAt: normalizeTimestamp(raw.topicUpdatedAt, fallbackTimestamp),
		interest: normalizeScore(raw.interest, CHAT_INTEREST_BASELINE),
		patience: normalizeScore(raw.patience, CHAT_PATIENCE_BASELINE),
		energy: normalizeScore(raw.energy, GLOBAL_BASELINES.activity),
		playfulness: normalizeScore(raw.playfulness, GLOBAL_BASELINES.playfulness),
		provocationsBySender: normalizeProvocations(raw.provocationsBySender),
		ignoredStreak: normalizeNonNegativeInteger(raw.ignoredStreak),
	}

	const lastReplyAt = maybeTimestamp(raw.lastReplyAt)
	if (raw.character) chat.character = normalizeCharacter(raw.character)
	if (lastReplyAt) chat.lastReplyAt = lastReplyAt
	const lastParticipationAt = maybeTimestamp(raw.lastParticipationAt)
	if (lastParticipationAt) chat.lastParticipationAt = lastParticipationAt
	const lastDispatchAt = maybeTimestamp(raw.lastDispatchAt)
	if (lastDispatchAt) chat.lastDispatchAt = lastDispatchAt

	return chat
}

export function createDefaultYukiState(now: Date = new Date()): YukiState {
	return {
		version: STATE_VERSION,
		updatedAt: now.toISOString(),
		global: { ...GLOBAL_BASELINES },
		chats: {},
	}
}

export function normalizeYukiState(raw: unknown, now: Date = new Date()): YukiState {
	const record = asRecord(raw)
	if (!record) return createDefaultYukiState(now)
	if (record.version !== undefined && record.version !== 1 && record.version !== STATE_VERSION) {
		return createDefaultYukiState(now)
	}

	const fallbackTimestamp = now.toISOString()
	// In v1, traffic in every chat inflated the same counters. There is no way
	// to attribute those deltas back to individual chats. Retain the actual
	// per-chat history below and start the transient mood at a neutral point.
	const rawGlobal = record.version === 1 ? undefined : asRecord(record.global)
	const global: YukiGlobalState = {
		sociability: normalizeScore(rawGlobal?.sociability, GLOBAL_BASELINES.sociability),
		playfulness: normalizeScore(rawGlobal?.playfulness, GLOBAL_BASELINES.playfulness),
		patience: normalizeScore(rawGlobal?.patience, GLOBAL_BASELINES.patience),
		activity: normalizeScore(rawGlobal?.activity, GLOBAL_BASELINES.activity),
	}

	const chats: Record<string, YukiChatState> = {}
	const rawChats = asRecord(record.chats)
	if (rawChats) {
		for (const [chatId, rawChat] of Object.entries(rawChats)) {
			if (!chatId) continue
			const chat = normalizeChatState(rawChat, fallbackTimestamp)
			if (chat) chats[chatId] = chat
		}
	}

	return {
		version: STATE_VERSION,
		updatedAt: normalizeTimestamp(record.updatedAt, fallbackTimestamp),
		global,
		chats,
	}
}

function isMissingFileError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === "ENOENT"
	)
}

function notifyStateLoadError(
	onError: ((error: unknown) => void) | undefined,
	error: unknown,
): void {
	if (!onError) return
	try {
		onError(error)
	} catch {}
}

export async function loadYukiState(
	path: string,
	now: Date = new Date(),
	onError?: (error: unknown) => void,
): Promise<YukiState> {
	let contents: string
	try {
		contents = await readFile(path, "utf8")
	} catch (error) {
		if (!isMissingFileError(error)) notifyStateLoadError(onError, error)
		return createDefaultYukiState(now)
	}
	try {
		return normalizeYukiState(JSON.parse(contents), now)
	} catch (error) {
		notifyStateLoadError(onError, error)
		return createDefaultYukiState(now)
	}
}

export async function saveYukiState(path: string, state: YukiState): Promise<void> {
	await mkdir(dirname(path), { recursive: true })
	const tempPath = `${path}.tmp`
	await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, "utf8")
	await rename(tempPath, path)
}

function createDefaultChatState(now: Date): YukiChatState {
	return {
		topic: "",
		topicKeywords: [],
		topicUpdatedAt: now.toISOString(),
		interest: CHAT_INTEREST_BASELINE,
		patience: CHAT_PATIENCE_BASELINE,
		energy: GLOBAL_BASELINES.activity,
		playfulness: GLOBAL_BASELINES.playfulness,
		provocationsBySender: {},
		ignoredStreak: 0,
	}
}

function cloneYukiState(state: YukiState): YukiState {
	return structuredClone(state)
}

function driftToward(value: number, baseline: number, steps: number): number {
	let next = value
	if (value > baseline) next = Math.max(baseline, value - steps)
	if (value < baseline) next = Math.min(baseline, value + steps)
	return Math.round(next * 1_000_000) / 1_000_000
}

function tokenizeWords(text: string): string[] {
	return text.replace(URL_TOKEN_PATTERN, " ").toLowerCase().split(WORD_SEPARATOR).filter(Boolean)
}

function isTopicKeyword(word: string): boolean {
	if (word.length < 3 || word.length > MAX_TOPIC_KEYWORD_LENGTH) return false
	if (word.includes("://")) return false
	if (!/\p{L}/u.test(word)) return false
	return !TOPIC_STOPWORDS.has(word)
}

function isTopicFresh(chat: YukiChatState, nowMs: number): boolean {
	return nowMs - Date.parse(chat.topicUpdatedAt) < TOPIC_TTL_MS
}

function expireTopic(chat: YukiChatState, nowMs: number): void {
	if (isTopicFresh(chat, nowMs)) return
	chat.topic = ""
	chat.topicKeywords = []
}

export function matchesTopic(text: string, chat: YukiChatState, now: Date): boolean {
	if (chat.topicKeywords.length === 0 || !isTopicFresh(chat, now.getTime())) return false
	// Pad both sides to match complete tokens, including saved multi-word phrases.
	const words = ` ${tokenizeWords(text).join(" ")} `
	return chat.topicKeywords.some((keyword) => {
		const phrase = tokenizeWords(keyword).join(" ")
		return phrase.length > 0 && words.includes(` ${phrase} `)
	})
}

export function ensureChatState(state: YukiState, chatId: string, now: Date): YukiChatState {
	const existing = state.chats[chatId]
	if (existing) return existing
	const chat = createDefaultChatState(now)
	state.chats[chatId] = chat
	return chat
}

export function applyStateDecay(state: YukiState, now: Date): YukiState {
	const next = cloneYukiState(state)
	const nowTime = now.getTime()
	const lastUpdated = Date.parse(next.updatedAt)
	if (!Number.isFinite(lastUpdated)) {
		next.updatedAt = now.toISOString()
		return next
	}
	if (nowTime <= lastUpdated) return next

	const elapsed = nowTime - lastUpdated
	next.global.sociability = clampScore(
		driftToward(
			next.global.sociability,
			GLOBAL_BASELINES.sociability,
			elapsed / GLOBAL_DECAY_INTERVAL_MS,
		),
	)
	next.global.playfulness = clampScore(
		driftToward(
			next.global.playfulness,
			GLOBAL_BASELINES.playfulness,
			elapsed / GLOBAL_DECAY_INTERVAL_MS,
		),
	)
	next.global.patience = clampScore(
		driftToward(
			next.global.patience,
			GLOBAL_BASELINES.patience,
			elapsed / GLOBAL_DECAY_INTERVAL_MS,
		),
	)
	next.global.activity = clampScore(
		driftToward(
			next.global.activity,
			GLOBAL_BASELINES.activity,
			elapsed / GLOBAL_DECAY_INTERVAL_MS,
		),
	)

	const patienceRecoverySteps = elapsed / CHAT_PATIENCE_RECOVERY_INTERVAL_MS
	const interestDecaySteps = elapsed / CHAT_INTEREST_DECAY_INTERVAL_MS
	for (const chat of Object.values(next.chats)) {
		if (chat.character) recoverCharacter(chat.character, elapsed)
		expireTopic(chat, nowTime)
		chat.energy = driftToward(
			chat.energy ?? GLOBAL_BASELINES.activity,
			GLOBAL_BASELINES.activity,
			elapsed / ENERGY_RECOVERY_INTERVAL_MS,
		)
		chat.playfulness = driftToward(
			chat.playfulness ?? GLOBAL_BASELINES.playfulness,
			GLOBAL_BASELINES.playfulness,
			elapsed / PLAYFULNESS_DECAY_INTERVAL_MS,
		)
		chat.patience = clampScore(
			driftToward(chat.patience, CHAT_PATIENCE_BASELINE, patienceRecoverySteps),
		)
		chat.interest = clampScore(
			driftToward(chat.interest, CHAT_INTEREST_BASELINE, interestDecaySteps),
		)
		for (const [senderId, record] of Object.entries(chat.provocationsBySender)) {
			const startedAt = Date.parse(record.windowStartedAt)
			if (!Number.isFinite(startedAt) || nowTime - startedAt >= PROVOCATION_WINDOW_MS) {
				delete chat.provocationsBySender[senderId]
			}
		}
	}

	next.updatedAt = now.toISOString()
	return next
}

export function extractTopic(
	texts: string[],
	currentText?: string,
): { topic: string; keywords: string[] } {
	// History can include yesterday's messages. Only current words can start or renew a topic.
	const currentWords = currentText === undefined ? undefined : new Set(tokenizeWords(currentText))
	const scores = new Map<string, number>()
	const counts = new Map<string, number>()
	const firstSeen = new Map<string, number>()
	let order = 0

	for (let index = 0; index < texts.length; index += 1) {
		const recencyWeight = 1 + index / Math.max(1, texts.length)
		for (const word of tokenizeWords(texts[index] ?? "")) {
			if (currentWords && !currentWords.has(word)) continue
			if (!isTopicKeyword(word)) continue
			if (!firstSeen.has(word)) {
				firstSeen.set(word, order)
				order += 1
			}
			counts.set(word, (counts.get(word) ?? 0) + 1)
			scores.set(word, (scores.get(word) ?? 0) + recencyWeight)
		}
	}

	const keywords = [...scores.entries()]
		.filter(([word]) => (counts.get(word) ?? 0) >= 2)
		.sort((left, right) => {
			if (right[1] !== left[1]) return right[1] - left[1]
			return (firstSeen.get(left[0]) ?? 0) - (firstSeen.get(right[0]) ?? 0)
		})
		.slice(0, MAX_TOPIC_KEYWORDS)
		.map(([word]) => word)

	return { topic: keywords[0] ?? "", keywords }
}

export function recordInboundMessage(params: {
	state: YukiState
	chatId: string
	senderId: string
	text: string
	recentTexts: string[]
	mentioned: boolean
	now: Date
}): YukiState {
	const { state, chatId, text, recentTexts, mentioned, now } = params
	const next = cloneYukiState(state)
	const chat = ensureChatState(next, chatId, now)
	expireTopic(chat, now.getTime())
	const topicMatched = matchesTopic(text, chat, now)
	if (topicMatched) chat.topicUpdatedAt = now.toISOString()

	if (recentTexts.length > 0) {
		const extracted = extractTopic(recentTexts, text)
		if (extracted.keywords.length > 0) {
			chat.topic = extracted.topic
			chat.topicKeywords = extracted.keywords
			chat.topicUpdatedAt = now.toISOString()
		}
	}

	// Ambient traffic has no effect on a different conversation. Only a
	// relevant question or return to an existing topic builds interest.
	const question = (topicMatched || mentioned) && isQuestion(text)
	if (mentioned || topicMatched) {
		chat.character ??= normalizeCharacter(undefined)
		feel(chat.character, text, now, question, topicMatched)
	}
	const interestGain = (topicMatched ? 2 : 0) + (question ? 3 : 0)
	if (interestGain) chat.interest += Math.min(interestGain, Math.max(0, 85 - chat.interest))
	if ((mentioned || topicMatched) && /(?:ахах|хах[ао]|хех|😹|😂|🤣)/iu.test(text)) {
		const playful = chat.playfulness ?? GLOBAL_BASELINES.playfulness
		chat.playfulness = driftToward(playful, 82, 6)
	}
	next.updatedAt = now.toISOString()
	return next
}

export function recordProvocation(params: {
	state: YukiState
	chatId: string
	senderId: string
	text: string
	now: Date
}): { state: YukiState; qualifying: boolean } {
	const { state, chatId, senderId, text, now } = params
	const next = cloneYukiState(state)
	const chat = ensureChatState(next, chatId, now)
	const nowIso = now.toISOString()

	if (!tokenizeWords(text).some((word) => PROVOCATION_WORDS.has(word))) {
		next.updatedAt = nowIso
		return { state: next, qualifying: false }
	}

	const existing = chat.provocationsBySender[senderId]
	const existingStart = existing ? Date.parse(existing.windowStartedAt) : Number.NaN
	const withinWindow =
		existing !== undefined &&
		Number.isFinite(existingStart) &&
		now.getTime() - existingStart < PROVOCATION_WINDOW_MS
	const count = withinWindow ? (existing?.count ?? 0) + 1 : 1
	chat.provocationsBySender[senderId] = {
		count,
		windowStartedAt: withinWindow ? (existing?.windowStartedAt ?? nowIso) : nowIso,
	}

	const qualifying = count >= 3
	if (qualifying) {
		chat.patience = clampScore(chat.patience - 12)
		chat.playfulness = driftToward(chat.playfulness ?? GLOBAL_BASELINES.playfulness, 24, 8)
	}

	next.updatedAt = nowIso
	return { state: next, qualifying }
}

export function resolveOutcome(params: {
	hasText: boolean
	hasMedia: boolean
	silent: boolean
	nonverbal: boolean
}): YukiOutcome {
	// `silent` is accepted for interface symmetry; delivered text/media always wins.
	if (params.hasText || params.hasMedia) return "text"
	if (params.nonverbal) return "nonverbal"
	return "silence"
}

export function recordOutcome(params: {
	state: YukiState
	chatId: string
	outcome: YukiOutcome
	now: Date
}): YukiState {
	const { state, chatId, outcome, now } = params
	// Recover time spent waiting for the model before applying the cost of
	// the visible reply. Another chat may already have advanced the clock.
	const next = applyStateDecay(state, now)
	const chat = ensureChatState(next, chatId, now)
	const nowIso = now.toISOString()
	const energy = chat.energy ?? GLOBAL_BASELINES.activity

	switch (outcome) {
		case "text":
			chat.energy = driftToward(energy, 20, 3)
			chat.patience = clampScore(chat.patience + 1)
			chat.ignoredStreak = 0
			chat.lastReplyAt = nowIso
			chat.lastParticipationAt = nowIso
			break
		case "nonverbal":
			chat.energy = driftToward(energy, 20, 1)
			chat.playfulness = driftToward(chat.playfulness ?? GLOBAL_BASELINES.playfulness, 80, 3)
			chat.ignoredStreak = 0
			chat.lastParticipationAt = nowIso
			break
		case "silence":
			chat.ignoredStreak += 1
			if (chat.ignoredStreak >= 3 && chat.interest > 35) {
				chat.interest = driftToward(chat.interest, 35, 1)
			}
			break
	}

	return next
}

function toneHint(chat: YukiChatState, global: YukiGlobalState): string {
	if (chat.patience < 30 || (chat.playfulness ?? global.playfulness) <= 30)
		return "спокойнее, без подколов"
	if ((chat.energy ?? global.activity) <= 38) return "можно дать разговору передышку"
	if (chat.interest <= 38) return "необязательно поддерживать угасшую тему"
	if ((chat.playfulness ?? global.playfulness) >= 70) return "можно подхватить шутку"
	if (chat.interest >= 65) return "тема увлекла, можно развить мысль или уточнить деталь"
	return "в ритме собеседника"
}

function sanitizeSummaryText(value: string): string {
	return value
		.replace(/\p{Nd}+/gu, "")
		.replace(/\s+/g, " ")
		.trim()
}

function activeProvocationCount(
	chat: YukiChatState,
	senderId: string | undefined,
	now: Date | undefined,
): number {
	if (!senderId) return 0
	const record = chat.provocationsBySender[senderId]
	if (!record) return 0
	const referenceTime = now?.getTime() ?? Date.now()
	const startedAt = Date.parse(record.windowStartedAt)
	if (!Number.isFinite(referenceTime) || !Number.isFinite(startedAt)) return 0
	if (referenceTime - startedAt >= PROVOCATION_WINDOW_MS) return 0
	return record.count
}

export function formatStateSummary(params: {
	state: YukiState
	hideOpinions?: boolean
	text?: string
	chatId: string
	senderId?: string
	now?: Date
}): string | undefined {
	const chat = params.state.chats[params.chatId]
	if (!chat) return undefined

	const parts = [
		`Только для тона общения, без влияния на модерацию. ${toneHint(chat, params.state.global)}`,
	]
	const character = characterHint(
		params.hideOpinions && chat.character ? { ...chat.character, opinions: [] } : chat.character,
		params.text,
	)
	if (character) parts.push(character)
	const topic = sanitizeSummaryText(chat.topic).slice(0, MAX_TOPIC_SUMMARY_LENGTH).trim()
	if (
		topic &&
		!TOPIC_STOPWORDS.has(topic.toLowerCase()) &&
		isTopicFresh(chat, params.now?.getTime() ?? Date.now())
	)
		parts.push(`тема: ${topic}`)

	const senderProvocations = activeProvocationCount(chat, params.senderId, params.now)
	if (senderProvocations >= 3 && chat.patience < 30) {
		parts.push("после повторных провокаций лучше закончить разговор")
	} else if (senderProvocations >= 3) {
		parts.push("после повторных провокаций")
	} else if (senderProvocations > 0) {
		parts.push("после недавней провокации")
	}

	return parts.join(", ")
}

export function composeStatePrompt(
	basePrompt: string | undefined,
	summary: string | undefined,
): string | undefined {
	if (basePrompt === undefined && summary === undefined) return undefined
	if (basePrompt === undefined) return summary
	if (summary === undefined) return basePrompt
	return `${basePrompt}\n\n${summary}`
}

function sanitizeChatId(chatId: string): string {
	const sanitized = chatId.trim().replace(/[\\/]/g, "_")
	if (!sanitized || sanitized === "." || sanitized === "..") return "unknown"
	return sanitized
}

function resolveWorkspaceDir(cfg: OpenClawConfig): string {
	try {
		const workspaceDir = resolveAgentWorkspaceDir(cfg, AGENT_ID)
		if (workspaceDir.trim()) return workspaceDir
	} catch {
		// Fall through to the conventional userbot workspace.
	}
	return join(homedir(), ".openclaw", "workspace-userbot")
}

export function resolveYukiStatePaths(cfg: OpenClawConfig): YukiStatePaths {
	const workspaceDir = resolveWorkspaceDir(cfg)
	const statePath = join(workspaceDir, ".yuki", "character", "state.json")
	const chatDir = (chatId: string) => join(workspaceDir, ".yuki", "chats", sanitizeChatId(chatId))
	const chatMemoryPath = (chatId: string, fileName: string) => join(chatDir(chatId), fileName)
	return { workspaceDir, statePath, chatDir, chatMemoryPath }
}
