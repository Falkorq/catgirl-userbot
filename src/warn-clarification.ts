/**
 * Small, deterministic gate for a moderator who first asks for a warning and
 * then supplies the reason in the same reply chain.  It deliberately knows
 * nothing about Telegram or moderation permissions.  The caller must verify
 * the author, target, peer and message chain before consuming a pending item.
 */

export type WarnClarificationReason =
	"оскорбление" | "травля" | "угрозы" | "спам" | "провокация" | "реклама"

const reasonPatterns: ReadonlyArray<readonly [WarnClarificationReason, RegExp]> = [
	[
		"оскорбление",
		/^оскорблени[ея](?: (?:(?:личных )?индивидуальных интересов|личных интересов|участника|участников|владельца))?(?: в сторону владельца)?$/u,
	],
	["травля", /^(?:травл[яю]|буллинг)(?: участника)?$/u],
	["угрозы", /^угроз[ыау](?: в адрес участника)?$/u],
	["спам", /^(?:спам|флуд)$/u],
	["провокация", /^провокаци[яю]$/u],
	["реклама", /^(?:(?:несогласованн|запрещ[её]нн)(?:ая|ую) )?реклам[ау]$/u],
]

/** Only a complete affirmative noun phrase qualifies. Never extract a keyword from prose. */
export function classifyWarnClarification(text: string): WarnClarificationReason | undefined {
	if (text.length > 180 || /[\r\n\u2028\u2029]/u.test(text)) return
	const value = text
		.trim()
		.toLowerCase()
		.replace(/[ \t]+/gu, " ")
		.replace(/^(?:причина|(?:фиксирую )?нарушение)(?: ?[:—–-] ?| )/u, "")
		.replace(/^за /u, "")
		.replace(/ ?(?:[.!]|:\()$/u, "")
	return reasonPatterns.find(([, pattern]) => pattern.test(value))?.[0]
}

export interface WarnClarificationKey {
	accountId: string
	chatId: string
	threadId?: string | number
	actorId: string
}

export interface PendingWarnClarification {
	key: WarnClarificationKey
	originalMessageId: number
	targetUserId: string
	requestMessageId: number
	questionMessageId: number
	openedAt: number
	expiresAt: number
	originalHash?: string
	requestHash?: string
}

export interface WarnClarificationStore {
	open(
		item: Omit<PendingWarnClarification, "openedAt" | "expiresAt">,
		now?: number,
	): PendingWarnClarification
	get(key: WarnClarificationKey, now?: number): PendingWarnClarification | undefined
	consume(
		key: WarnClarificationKey,
		options?: { questionMessageId?: number; now?: number },
	): PendingWarnClarification | undefined
	cancel(key: WarnClarificationKey): boolean
	prune(now?: number): void
	size(): number
}

function keyOf(key: WarnClarificationKey): string {
	return [key.accountId, key.chatId, key.threadId ?? "", key.actorId].join("\u001f")
}

/** In-memory pending requests. Nothing is persisted across a restart. */
export function createWarnClarificationStore(
	nowProvider: () => number = () => Date.now(),
	ttlMs = 10 * 60_000,
): WarnClarificationStore {
	const items = new Map<string, PendingWarnClarification>()
	const validNow = (now?: number) => now ?? nowProvider()
	const prune = (now = validNow()) => {
		for (const [key, item] of items) if (item.expiresAt <= now) items.delete(key)
	}
	return {
		open(raw, now = validNow()) {
			prune(now)
			const item: PendingWarnClarification = {
				...raw,
				openedAt: now,
				expiresAt: now + Math.max(1, ttlMs),
			}
			items.set(keyOf(raw.key), item)
			return item
		},
		get(key, now = validNow()) {
			const item = items.get(keyOf(key))
			if (!item || item.expiresAt <= now) {
				if (item) items.delete(keyOf(key))
				return
			}
			return item
		},
		consume(key, options = {}) {
			const now = validNow(options.now)
			const item = items.get(keyOf(key))
			if (!item || item.expiresAt <= now) {
				if (item) items.delete(keyOf(key))
				return
			}
			if (
				options.questionMessageId !== undefined &&
				options.questionMessageId !== item.questionMessageId
			)
				return
			items.delete(keyOf(key))
			return item
		},
		cancel(key) {
			return items.delete(keyOf(key))
		},
		prune,
		size: () => items.size,
	}
}
