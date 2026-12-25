import type { GroupParticipation } from "./config.js"
import { isQuestion } from "./questions.js"
import { matchesTopic, type YukiChatState, type YukiGlobalState } from "./state.js"

export interface GroupDecisionInput {
	isGroup: boolean
	isMentioned: boolean
	isCommand: boolean
	isReply?: boolean
	text: string
	senderId: string
	chat: YukiChatState
	global: YukiGlobalState
	now: Date
	threshold: number
	cooldownMs: number
	/** Probability of taking a qualifying smart-mode opening (0..1, default 1). */
	participationChance?: number
	/** Injectable RNG in [0, 1) for the participationChance roll. */
	random?: () => number
}

export interface GroupDecision {
	dispatch: boolean
	score: number
	reasons: string[]
}

export interface GroupTurnGateInput {
	isMentioned: boolean
	isCommand: boolean
	/** Matched to an active conversation, without changing WasMentioned or requiring a reply. */
	isContinuation?: boolean
	isReply?: boolean
	participation: GroupParticipation
	text: string
	senderId: string
	chat: YukiChatState
	global: YukiGlobalState
	now: Date
	threshold: number
	cooldownMs: number
	participationChance?: number
	random?: () => number
}

export interface GroupTurnGate {
	dispatch: boolean
	reason:
		| "mention"
		| "command"
		| "mention-mode"
		| "continuation"
		| "always"
		| "smart"
		| "smart-silent"
	decision?: GroupDecision
}

function clamp01(value: number): number {
	return Math.min(1, Math.max(0, value))
}

function cooldownPenalty(chat: YukiChatState, now: Date, cooldownMs: number): number {
	const lastVisible = chat.lastParticipationAt ?? chat.lastReplyAt
	if (!lastVisible) return 0
	const elapsed = now.getTime() - Date.parse(lastVisible)
	if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= cooldownMs) return 0
	return 0.3
}

export function computeGroupDecision(input: GroupDecisionInput): GroupDecision {
	if (!input.isGroup) {
		return { dispatch: true, score: 1, reasons: ["direct"] }
	}

	if (input.isMentioned || input.isCommand) {
		const reasons: string[] = []
		if (input.isMentioned) reasons.push("mention")
		if (input.isCommand) reasons.push("command")
		return { dispatch: true, score: 1, reasons }
	}

	const { chat, global } = input
	const topicMatch = matchesTopic(input.text, chat, input.now)
	const question = isQuestion(input.text)
	const provocations = chat.provocationsBySender[input.senderId]?.count ?? 0
	const ignoredStreak = Math.min(3, Math.max(0, chat.ignoredStreak))
	const cooldown = cooldownPenalty(chat, input.now, input.cooldownMs)

	const rawScore =
		0.15 +
		0.27 * (topicMatch ? 1 : 0) +
		0.27 * (question ? 1 : 0) +
		0.1 * (input.isReply ? 1 : 0) +
		0.15 * ((global.sociability + (chat.energy ?? global.activity)) / 200) +
		0.1 * (chat.interest / 100) +
		0.05 * (ignoredStreak / 3) -
		0.08 * Math.min(provocations, 4) -
		0.2 * (Math.max(0, 30 - chat.patience) / 30) -
		cooldown
	const score = clamp01(rawScore)

	const reasons: string[] = []
	if (topicMatch) reasons.push("topic")
	if (question) reasons.push("question")
	if (input.isReply) reasons.push("reply")
	if (ignoredStreak > 0) reasons.push("ignored-streak")
	if (provocations > 0) reasons.push("provocation")
	if (chat.patience < 30) reasons.push("low-patience")
	if (cooldown > 0) reasons.push("cooldown")

	// A visible reply starts a hard cooldown for smart mode; state drift and
	// participationChance cannot bypass the documented minimum gap.
	if (cooldown > 0) return { dispatch: false, score, reasons }
	if (score < input.threshold) return { dispatch: false, score, reasons }
	// Topic OR question alone now reaches the threshold. participationChance
	// is the probability of speaking when a turn qualifies; default stays 1.
	const chance =
		input.participationChance === undefined
			? 1
			: Number.isFinite(input.participationChance)
				? clamp01(input.participationChance)
				: 0
	if (chance < 1) {
		reasons.push("chance")
		const roll = (input.random ?? Math.random)()
		if (!(Number.isFinite(roll) && roll >= 0 && roll < chance))
			return { dispatch: false, score, reasons }
	}
	return { dispatch: true, score, reasons }
}

export function resolveGroupTurnGate(input: GroupTurnGateInput): GroupTurnGate {
	if (input.isMentioned) return { dispatch: true, reason: "mention" }
	if (input.isCommand) return { dispatch: true, reason: "command" }
	if (input.participation === "mention") return { dispatch: false, reason: "mention-mode" }
	if (input.isContinuation) return { dispatch: true, reason: "continuation" }
	if (input.participation === "always") return { dispatch: true, reason: "always" }

	const decision = computeGroupDecision({
		isGroup: true,
		isMentioned: false,
		isCommand: false,
		isReply: input.isReply,
		text: input.text,
		senderId: input.senderId,
		chat: input.chat,
		global: input.global,
		now: input.now,
		threshold: input.threshold,
		cooldownMs: input.cooldownMs,
		participationChance: input.participationChance,
		random: input.random,
	})
	return decision.dispatch
		? { dispatch: true, reason: "smart", decision }
		: { dispatch: false, reason: "smart-silent", decision }
}
