import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { normalizeChatId } from "./config.js"

export const CATCHUP_STORE_VERSION = 2
export const CATCHUP_STORE_MAX_ENTRIES = 50
export const CATCHUP_MAX_RECENT_PER_CHAT = 2_000

export type CatchUpState = {
	cursors: Map<string, number>
	recent: Map<string, Set<number>>
}

export function resolveCatchUpStorePath(workspaceDir: string): string {
	return join(workspaceDir, ".yuki", "telegram", "catchup.json")
}

export function normalizeCatchUpEntries(raw: unknown): Map<string, number> {
	const result = new Map<string, number>()
	if (!raw || typeof raw !== "object") return result
	const chats = (raw as { chats?: unknown }).chats
	if (!chats || typeof chats !== "object" || Array.isArray(chats)) return result
	for (const [rawChatId, rawLastId] of Object.entries(chats as Record<string, unknown>)) {
		if (typeof rawLastId !== "number" || !Number.isFinite(rawLastId)) continue
		const lastId = Math.floor(rawLastId)
		if (!Number.isSafeInteger(lastId) || lastId <= 0) continue
		const chatId = normalizeChatId(rawChatId)
		if (!chatId) continue
		result.delete(chatId)
		result.set(chatId, lastId)
	}
	return result
}

function validRecentIds(ids: Iterable<unknown>, cursor: number): Set<number> {
	const result = new Set<number>()
	for (const id of ids) {
		if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= cursor) continue
		result.add(id)
		if (result.size > CATCHUP_MAX_RECENT_PER_CHAT) {
			const oldest = result.values().next().value
			if (oldest !== undefined) result.delete(oldest)
		}
	}
	return result
}

// Version 1 stores only `chats`. Its pointers are valid starting positions.
export async function loadCatchUpState(path: string): Promise<CatchUpState> {
	try {
		const raw = JSON.parse(await readFile(path, "utf8")) as unknown
		const cursors = normalizeCatchUpEntries(raw)
		const recent = new Map<string, Set<number>>()
		const entries = (raw as { recent?: unknown } | null)?.recent
		if (entries && typeof entries === "object" && !Array.isArray(entries)) {
			for (const [rawChatId, ids] of Object.entries(entries)) {
				const chatId = normalizeChatId(rawChatId)
				const cursor = cursors.get(chatId)
				if (cursor === undefined || !Array.isArray(ids)) continue
				const valid = validRecentIds(ids, cursor)
				if (valid.size) recent.set(chatId, valid)
			}
		}
		return { cursors, recent }
	} catch {
		return { cursors: new Map(), recent: new Map() }
	}
}

export async function loadCatchUpStore(path: string): Promise<Map<string, number>> {
	return (await loadCatchUpState(path)).cursors
}

export async function saveCatchUpStore(
	path: string,
	entries: Map<string, number>,
	options: { maxEntries?: number } = {},
): Promise<void> {
	await saveCatchUpState(path, { cursors: entries, recent: new Map() }, options)
}

export async function saveCatchUpState(
	path: string,
	state: CatchUpState,
	options: { maxEntries?: number } = {},
): Promise<void> {
	const maxEntries = Math.max(1, options.maxEntries ?? CATCHUP_STORE_MAX_ENTRIES)
	const kept = [...state.cursors]
		.filter(
			([chatId, lastId]) => chatId.trim().length > 0 && Number.isSafeInteger(lastId) && lastId > 0,
		)
		.slice(-maxEntries)
	const recent = new Map<string, number[]>()
	for (const [chatId, cursor] of kept) {
		const ids = state.recent.get(chatId)
		if (!ids) continue
		const valid = validRecentIds(ids, cursor)
		if (valid.size) recent.set(chatId, [...valid])
	}
	const payload = {
		version: CATCHUP_STORE_VERSION,
		chats: Object.fromEntries(kept),
		recent: Object.fromEntries(recent),
	}
	await mkdir(dirname(path), { recursive: true, mode: 0o700 })
	const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`
	try {
		await writeFile(tempPath, JSON.stringify(payload), { mode: 0o600, flag: "wx" })
		for (let attempt = 0; ; attempt++) {
			try {
				await rename(tempPath, path)
				return
			} catch (error) {
				// A Windows reader may briefly hold the destination without
				// delete sharing. Retain the old cursor until atomic replacement.
				const code = (error as NodeJS.ErrnoException).code
				if (attempt >= 5 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error
				await delay(10 * 2 ** attempt)
			}
		}
	} finally {
		await rm(tempPath, { force: true }).catch(() => {})
	}
}
