import { normalizeIdentifier } from "./config.js"

export function formatTelegramTarget(chatId: string, chatType: "direct" | "group"): string {
	return `${chatType === "group" ? "group" : "user"}:${chatId}`
}

export function parseTelegramTarget(raw: string): {
	chatId: string
	chatType: "direct" | "group"
	target: string
} | null {
	let value = raw.trim()
	if (!value) return null

	value = value
		.replace(/^telegram-userbot:/i, "")
		.replace(/^telegram:/i, "")
		.trim()
	if (!value) return null

	let chatType: "direct" | "group" = "direct"
	const lower = value.toLowerCase()

	if (
		lower.startsWith("group:") ||
		lower.startsWith("g:") ||
		lower.startsWith("channel:") ||
		lower.startsWith("chat:")
	) {
		chatType = "group"
		value = value.slice(value.indexOf(":") + 1).trim()
	} else if (lower.startsWith("user:") || lower.startsWith("u:") || lower.startsWith("dm:")) {
		chatType = "direct"
		value = value.slice(value.indexOf(":") + 1).trim()
	} else if (value.startsWith("-")) {
		chatType = "group"
	}

	value = normalizeIdentifier(value)
	if (!value) return null

	return {
		chatId: value,
		chatType,
		target: formatTelegramTarget(value, chatType),
	}
}

export function parseNumericId(value?: string | number | null): number | undefined {
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value
	if (typeof value !== "string") return undefined
	const parsed = Number(normalizeIdentifier(value))
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

export function indexReplyTo(value: string | number | null | undefined): string | null {
	if (value === null || value === undefined) return null
	const text = String(value).trim()
	return text || null
}
