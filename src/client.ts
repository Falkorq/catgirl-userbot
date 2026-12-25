import { Api, TelegramClient } from "telegram"
import { LogLevel } from "telegram/extensions/Logger.js"
import { MTProtoSender } from "telegram/network/MTProtoSender.js"
import { StringSession } from "telegram/sessions/index.js"

import type { PluginConfig } from "./config.js"
import {
	clampConnectionRetries,
	isAbortError,
	raceWithAbort,
	TelegramUserbotAbortError,
	throwIfAborted,
} from "./lifecycle.js"

let gramJsSafetyPatched = false

function installGramJsSafetyPatch(): void {
	if (gramJsSafetyPatched) return
	gramJsSafetyPatched = true
	const proto = MTProtoSender.prototype as unknown as {
		_handleRPCResult: (
			this: {
				_pendingState?: {
					getAndDelete?: (id: unknown) => { reject?: (err: unknown) => void } | undefined
				}
			},
			message: { obj?: { body?: unknown; error?: unknown; reqMsgId?: unknown } },
		) => void
		_handleContainer: (
			this: {
				_processMessage: (msg: unknown) => Promise<void>
				_log?: { debug?: (m: string) => void }
			},
			message: { obj?: { messages?: unknown[] } },
		) => Promise<void>
	}
	const originalHandleRpc = proto._handleRPCResult
	if (typeof originalHandleRpc === "function") {
		proto._handleRPCResult = function patchedHandleRPCResult(message) {
			const result = message?.obj
			if (!result) return
			if (!result.error && (!(result.body instanceof Uint8Array) || result.body.byteLength < 4)) {
				const pending = this._pendingState?.getAndDelete?.(result.reqMsgId)
				pending?.reject?.(new Error("Empty or truncated MTProto RPC result body"))
				return
			}
			return originalHandleRpc.call(this, message)
		}
	}
	const originalHandleContainer = proto._handleContainer
	if (typeof originalHandleContainer === "function") {
		proto._handleContainer = async function patchedHandleContainer(
			this: {
				_processMessage: (msg: unknown) => Promise<void>
				_log?: { debug?: (m: string) => void }
			},
			message,
		) {
			const items = message?.obj?.messages
			if (!Array.isArray(items)) return
			for (const innerMessage of items) {
				try {
					await this._processMessage(innerMessage)
				} catch {
					// Already rejected to the pending RPC caller if applicable.
					// Keep processing remaining messages in the container.
				}
			}
		}
	}
}

export interface ClientLogger {
	info?: (message: string) => void
	warn?: (message: string) => void
	error?: (message: string) => void
}

interface PendingConnection {
	client: TelegramClient
	promise: Promise<TelegramClient>
	waiters: number
}

const clients = new Map<string, TelegramClient>()
const pendingConnections = new Map<string, PendingConnection>()
const ephemeralClients = new Set<TelegramClient>()

export interface CreateClientOptions {
	signal?: AbortSignal
	log?: ClientLogger
	/** When false, creates a private client that is never registered for reuse. */
	reuseExisting?: boolean
}

function normalizeAccountId(accountId?: string): string {
	return accountId?.trim() || "default"
}

function redactSensitiveText(value: string): string {
	return value
		.replace(/@[a-zA-Z0-9_]{3,}/g, "@<user>")
		.replace(/\+?\d[\d\s().-]{8,}\d/g, "<phone>")
		.replace(/\+?\d{7,}/g, "<id>")
		.slice(0, 300)
}

function summarizeError(error: unknown): string {
	if (error instanceof Error) {
		const name = error.name || "Error"
		return redactSensitiveText(`${name}: ${error.message}`)
	}
	return redactSensitiveText(String(error))
}

function isTransientTelegramError(error: unknown): boolean {
	if (!(error instanceof Error)) return false
	const message = error.message.toUpperCase()
	return (
		message === "TIMEOUT" ||
		message.includes("ECONNRESET") ||
		message.includes("ECONNREFUSED") ||
		message.includes("ETIMEDOUT") ||
		message.includes("ENETUNREACH") ||
		message.includes("SOCKET HANG UP") ||
		message.includes("CONNECTION CLOSED") ||
		message.includes("DISCONNECT") ||
		message.includes("RECONNECT")
	)
}

async function withinDeadline<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
	return await new Promise<T | undefined>((resolve) => {
		let settled = false
		const finish = (value: T | undefined): void => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			resolve(value)
		}
		const timer = setTimeout(() => finish(undefined), timeoutMs)
		timer.unref?.()
		promise.then(
			(value) => finish(value),
			() => finish(undefined),
		)
	})
}

async function destroyClient(client: TelegramClient): Promise<void> {
	if (!client || client._destroyed) return
	// A reconnect in progress can keep GramJS teardown waiting for a dead
	// socket. Bound both steps so reload/stop never blocks the Gateway.
	try {
		await withinDeadline(client.disconnect(), 3000)
	} catch {}
	try {
		await withinDeadline(client.destroy(), 3000)
	} catch {}
	client._destroyed = true
}

export async function connectClient(
	client: TelegramClient,
	accountId: string,
	log?: ClientLogger,
): Promise<TelegramClient> {
	client.setLogLevel(LogLevel.NONE)
	client.onError = async (error) => {
		if (isTransientTelegramError(error)) return
		log?.warn?.(`[telegram-userbot] Telegram client error (${accountId}): ${summarizeError(error)}`)
	}

	try {
		const connected = await client.connect()
		// GramJS returns false both for exhausted retries and an existing connection.
		const ready = connected ? client.connected !== false : await probeTelegramClient(client)
		if (client._destroyed) throw new TelegramUserbotAbortError()
		if (!ready) throw new Error("[telegram-userbot] Telegram connection could not be established")
		log?.info?.(`[telegram-userbot] Connected to Telegram (${accountId})`)
		return client
	} catch (error) {
		await destroyClient(client)
		throw error
	}
}

export async function createTelegramClient(
	config: PluginConfig,
	accountId?: string,
	options: CreateClientOptions = {},
): Promise<TelegramClient> {
	throwIfAborted(options.signal)
	const key = normalizeAccountId(accountId)
	const reuseExisting = options.reuseExisting !== false

	if (reuseExisting) {
		const existing = clients.get(key)
		if (existing) {
			if (!existing._destroyed) return existing
			clients.delete(key)
			await destroyClient(existing)
		}

		const pending = pendingConnections.get(key)
		if (pending) {
			pending.waiters += 1
			try {
				return await raceWithAbort(pending.promise, options.signal)
			} finally {
				pending.waiters -= 1
			}
		}
	}

	installGramJsSafetyPatch()
	const session = new StringSession(config.sessionString)
	const retries = clampConnectionRetries(config.connectionRetries)
	const client = new TelegramClient(session, config.apiId, config.apiHash, {
		connectionRetries: retries,
		reconnectRetries: retries,
		retryDelay: 1000,
		autoReconnect: true,
		useWSS: false,
	})

	const promise = connectClient(client, key, options.log)
	const entry: PendingConnection = { client, promise, waiters: 1 }
	if (reuseExisting) pendingConnections.set(key, entry)

	try {
		const connected = await raceWithAbort(promise, options.signal)
		throwIfAborted(options.signal)
		if (connected._destroyed) throw new TelegramUserbotAbortError()

		if (reuseExisting) {
			clients.set(key, connected)
		} else {
			ephemeralClients.add(connected)
		}
		return connected
	} catch (error) {
		entry.waiters -= 1
		if (entry.waiters <= 0) {
			if (reuseExisting && pendingConnections.get(key) === entry) pendingConnections.delete(key)
			ephemeralClients.delete(client)
			await destroyClient(client)
		}
		if (isAbortError(error)) throw error
		throw error
	} finally {
		if (entry.waiters <= 0 && pendingConnections.get(key) === entry) pendingConnections.delete(key)
		else if (clients.get(key) === client && pendingConnections.get(key) === entry)
			pendingConnections.delete(key)
	}
}

export function getClient(accountId?: string): TelegramClient | null {
	const key = normalizeAccountId(accountId)
	const client = clients.get(key)
	if (!client) return null
	if (client._destroyed) {
		clients.delete(key)
		return null
	}
	return client
}

export function getPendingClient(accountId?: string): TelegramClient | null {
	return pendingConnections.get(normalizeAccountId(accountId))?.client ?? null
}

/** Destroys a client that is still connecting and makes its start promise fail. */
export async function cancelPendingClient(accountId?: string): Promise<boolean> {
	const key = normalizeAccountId(accountId)
	const pending = pendingConnections.get(key)
	if (!pending) return false
	pendingConnections.delete(key)
	await destroyClient(pending.client)
	return true
}

export async function disconnectClient(accountId?: string): Promise<void> {
	const key = normalizeAccountId(accountId)
	const client = clients.get(key)
	if (!client) {
		await cancelPendingClient(key)
		return
	}
	await disconnectClientInstance(client, key)
}

export async function disconnectClientInstance(
	client: TelegramClient,
	accountId?: string,
): Promise<void> {
	const key = normalizeAccountId(accountId)
	if (clients.get(key) === client) clients.delete(key)
	ephemeralClients.delete(client)
	await destroyClient(client)
}

export async function disconnectAllClients(): Promise<void> {
	const known = new Set<TelegramClient>([
		...clients.values(),
		...[...pendingConnections.values()].map((entry) => entry.client),
		...ephemeralClients,
	])
	clients.clear()
	pendingConnections.clear()
	ephemeralClients.clear()
	await Promise.all([...known].map(async (client) => await destroyClient(client)))
}

export function isClientAlive(client: TelegramClient | null | undefined): boolean {
	return Boolean(client && !client._destroyed)
}

/**
 * Sends a cheap MTProto round-trip to prove the socket is actually alive.
 * `client.connected` alone is not reliable after a silent network drop.
 */
export async function probeTelegramClient(
	client: TelegramClient | null | undefined,
	timeoutMs = 10_000,
): Promise<boolean> {
	if (!client || client._destroyed || !client.connected) return false
	try {
		const state = await withinDeadline(client.invoke(new Api.updates.GetState()), timeoutMs)
		return state !== undefined && !client._destroyed && Boolean(client.connected)
	} catch {
		return false
	}
}

/**
 * Reconnects the same GramJS client in place so registered event handlers and
 * runtime state (catch-up pointers, queues) survive. Returns true only when a
 * fresh probe succeeds after reconnecting.
 */
export async function reconnectTelegramClient(
	client: TelegramClient | null | undefined,
	timeoutMs = 10_000,
): Promise<boolean> {
	if (!client || client._destroyed) return false
	try {
		await withinDeadline(client.disconnect(), timeoutMs)
	} catch {}
	if (client._destroyed) return false
	try {
		const connected = await withinDeadline(client.connect(), timeoutMs)
		// An explicit false can mean the auto-reconnect already won the race.
		if (connected === undefined) return false
		return await probeTelegramClient(client, timeoutMs)
	} catch {
		return false
	}
}
