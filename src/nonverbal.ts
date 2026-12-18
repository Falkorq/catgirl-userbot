import { chatIdsMatch } from "./config.js"

export function rememberNonverbalAction(
	actions: Map<string, number>,
	chatId: string,
	now: number,
): void {
	actions.set(chatId, now)
}

export function consumeNonverbalAction(
	actions: Map<string, number>,
	chatId: string,
	now: number,
	ttlMs: number,
): boolean {
	let fresh = false
	for (const [storedChatId, timestamp] of actions) {
		if (!chatIdsMatch(storedChatId, chatId)) continue
		actions.delete(storedChatId)
		if (now - timestamp < ttlMs) fresh = true
	}
	return fresh
}

export function clearNonverbalActionsForChat(actions: Map<string, number>, chatId: string): void {
	for (const storedChatId of actions.keys()) {
		if (chatIdsMatch(storedChatId, chatId)) actions.delete(storedChatId)
	}
}
