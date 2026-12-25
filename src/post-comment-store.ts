import { createHash, randomUUID } from "node:crypto"
import { link, lstat, mkdir, open, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { DatabaseSync } from "node:sqlite"

const ttlMs = 7 * 86_400_000
const schema = `CREATE TABLE attempts (
	digest TEXT PRIMARY KEY CHECK(length(digest)=64 AND digest NOT GLOB '*[^a-f0-9]*'),
	at INTEGER NOT NULL CHECK(at>=0),
	receipt INTEGER CHECK(receipt BETWEEN 1 AND 2147483647)
) STRICT, WITHOUT ROWID`
const retrySchema = `CREATE TABLE IF NOT EXISTS retries (
	digest TEXT PRIMARY KEY CHECK(length(digest)=64 AND digest NOT GLOB '*[^a-f0-9]*'),
	room TEXT NOT NULL,
	source TEXT NOT NULL,
	origin_id INTEGER NOT NULL CHECK(origin_id BETWEEN 1 AND 2147483647),
	message_id INTEGER NOT NULL CHECK(message_id BETWEEN 1 AND 2147483647),
	message_date INTEGER NOT NULL CHECK(message_date>=0),
	album TEXT,
	attempts INTEGER NOT NULL CHECK(attempts BETWEEN 0 AND 10),
	next_at INTEGER NOT NULL CHECK(next_at>=0),
	saved_at INTEGER NOT NULL CHECK(saved_at>=0)
) STRICT, WITHOUT ROWID`
const digest = (s: string) => createHash("sha256").update(s).digest("hex")
const canonicalRoom = /^-100[1-9]\d{0,14}$/u
const validMessageId = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 0x7fffffff

function ensureRetrySchema(db: DatabaseSync) {
	const existing = db
		.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='retries'")
		.get() as { sql?: unknown } | undefined
	if (!existing) {
		db.exec(retrySchema)
		return
	}
	if (typeof existing.sql === "string" && existing.sql.includes("BETWEEN 0 AND 10")) return
	// Older intermediate ledger allowed only attempts >= 1; migrate so a
	// pending intent can be stored before its first failed attempt.
	db.exec("DROP TABLE IF EXISTS retries_legacy")
	db.exec("ALTER TABLE retries RENAME TO retries_legacy")
	db.exec(retrySchema)
	db.exec(`INSERT OR IGNORE INTO retries
		(digest, room, source, origin_id, message_id, message_date, album, attempts, next_at, saved_at)
		SELECT digest, room, source, origin_id, message_id, message_date, album, attempts, next_at, saved_at
		FROM retries_legacy`)
	db.exec("DROP TABLE retries_legacy")
}
export function postCommentStorePath(workspaceDir: string, accountId: string) {
	return join(workspaceDir, ".yuki", "telegram", `post-comments-${digest(accountId)}.sqlite`)
}

type Driver = typeof DatabaseSync

// Publish a fully initialized file without replacing a ledger another worker opened.
// An existing empty, corrupt or incompatible database must never become a fresh start.
async function ensureDatabase(path: string, Driver: Driver, busyTimeoutMs: number) {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 })
	const info = await lstat(path).catch((e: NodeJS.ErrnoException) => {
		if (e.code !== "ENOENT") throw e
	})
	if (info) {
		if (!info.isFile() || !info.size || (process.platform !== "win32" && (info.mode & 0o077) !== 0))
			throw Error("Invalid post comment ledger")
		return
	}
	const temp = `${path}.${randomUUID()}.tmp`
	try {
		await (await open(temp, "wx", 0o600)).close()
		const db = new Driver(temp)
		try {
			db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`)
			db.exec(schema)
		} finally {
			db.close()
		}
		await link(temp, path).catch((e: NodeJS.ErrnoException) => {
			if (e.code !== "EEXIST") throw e
		})
	} finally {
		await rm(temp, { force: true }).catch(() => {})
	}
}

export type PendingPostCommentRetry = {
	keyHash: string
	room: string
	source: string
	originId: number
	messageId: number
	messageDate: number
	album?: string
	attempts: number
	nextAt: number
}

export type PostCommentRetryInput = {
	key: string
	room: string
	source: string
	originId: number
	messageId: number
	messageDate: number
	album?: string
	attempts: number
	nextAt: number
}

export type PostCommentStore = {
	has(key: string): boolean
	claim(key: string): Promise<boolean>
	finish(key: string, receipt?: number): Promise<void>
	flush(): Promise<void>
	/** Reopens and validates the ledger; a transient startup error can recover. */
	ready(): Promise<boolean>
	/** True when the ledger can never be used (corrupt/incompatible file or runtime). */
	permanentFailure(): boolean
	/** Durable pending post-comment retries, restored after a restart. */
	pendingRetries(): Promise<PendingPostCommentRetry[]>
	saveRetry(retry: PostCommentRetryInput): Promise<void>
	deleteRetry(key: string): Promise<void>
}

// The caller bounds post age before claiming. A committed row without a receipt
// is an uncertain send and suppresses repeats for the same seven days as success.
export async function openPostCommentStore(
	workspaceDir: string,
	accountId: string,
	now = Date.now,
	options: { busyTimeoutMs?: number } = {},
): Promise<PostCommentStore> {
	const path = postCommentStorePath(workspaceDir, accountId)
	const busyTimeoutMs = Math.max(0, Math.min(60_000, Math.floor(options.busyTimeoutMs ?? 5000)))
	let driver: Driver | undefined
	let permanent = false
	let prepared = false
	let validated = false
	let preparing: Promise<boolean> | undefined
	let validating: Promise<boolean> | undefined
	try {
		const { DatabaseSync } = await import("node:sqlite")
		driver = DatabaseSync
	} catch {
		// Ordinary replies remain available when this optional feature cannot start.
		permanent = true
	}
	function isValidSchema(db: DatabaseSync): boolean {
		const cols = db.prepare("PRAGMA table_info(attempts)").all() as Array<{
			name?: unknown
			pk?: unknown
		}>
		if (cols.length !== 3) return false
		const byName = new Map(cols.map((c) => [String(c.name), c]))
		return (
			byName.has("digest") &&
			Number(byName.get("digest")?.pk) === 1 &&
			byName.has("at") &&
			byName.has("receipt")
		)
	}
	function isTransientSqliteError(error: unknown): boolean {
		const msg = error instanceof Error ? error.message : String(error)
		return /SQLITE_BUSY|SQLITE_LOCKED|EBUSY|database is locked/i.test(msg)
	}
	async function prepare(): Promise<boolean> {
		if (prepared) return true
		if (permanent || !driver) return false
		if (!preparing) {
			const Driver = driver
			preparing = (async () => {
				try {
					await ensureDatabase(path, Driver, busyTimeoutMs)
					prepared = true
					return true
				} catch (error) {
					if (!isTransientSqliteError(error)) permanent = true
					return false
				} finally {
					preparing = undefined
				}
			})()
		}
		return preparing
	}
	function attempt<T>(
		fn: (db: DatabaseSync, at: number) => T,
		fallback: T,
		readOnly = false,
	): { ok: boolean; value: T } {
		if (!driver || permanent) return { ok: false, value: fallback }
		const at = now()
		if (!Number.isSafeInteger(at) || at < 0) return { ok: false, value: fallback }
		let db: DatabaseSync | undefined
		try {
			db = new driver(path, { readOnly })
			db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`)
			if (!isValidSchema(db)) throw Error("Invalid post comment schema")
			if (!readOnly) {
				db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE")
			}
			const value = fn(db, at)
			if (!readOnly) db.exec("COMMIT")
			return { ok: true, value }
		} catch (error) {
			// A transient lock keeps the driver for a later reopen/retry; corrupt or
			// incompatible ledgers permanently fail closed.
			if (!isTransientSqliteError(error)) permanent = true
			return { ok: false, value: fallback }
		} finally {
			// Closing an unfinished transaction rolls it back.
			try {
				db?.close()
			} catch {}
		}
	}
	function transact<T>(fn: (db: DatabaseSync, at: number) => T, fallback: T, readOnly = false): T {
		return attempt(fn, fallback, readOnly).value
	}
	const prune = (db: DatabaseSync, at: number) =>
		db.prepare("DELETE FROM attempts WHERE at<=?").run(at - ttlMs)
	const pruneRetries = (db: DatabaseSync, at: number) =>
		db.prepare("DELETE FROM retries WHERE saved_at<=?").run(at - ttlMs)
	async function ensureValid(): Promise<boolean> {
		if (!(await prepare())) return false
		if (validated) return true
		if (!validating) {
			validating = (async () => {
				const result = attempt((db, at) => {
					if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
						throw Error("Invalid post comment ledger")
					prune(db, at)
					ensureRetrySchema(db)
					pruneRetries(db, at)
					return true
				}, false)
				if (result.ok) validated = true
				return result.ok
			})()
			try {
				return await validating
			} finally {
				validating = undefined
			}
		}
		return validating
	}
	await ensureValid()

	return {
		has(key) {
			if (!key.trim()) return true
			// Fail closed until the optional ledger has opened and validated once.
			if (!validated) return true
			return transact(
				(db, at) =>
					!!db
						.prepare("SELECT 1 FROM attempts WHERE digest=? AND at>?")
						.get(digest(key), at - ttlMs),
				true,
				true,
			)
		},
		async claim(key) {
			if (!key.trim()) return false
			if (!(await ensureValid())) return false
			return transact((db, at) => {
				prune(db, at)
				return (
					db
						.prepare("INSERT INTO attempts (digest,at) VALUES (?,?) ON CONFLICT(digest) DO NOTHING")
						.run(digest(key), at).changes === 1
				)
			}, false)
		},
		async finish(key, receipt) {
			if (
				!key.trim() ||
				receipt === undefined ||
				!Number.isSafeInteger(receipt) ||
				receipt <= 0 ||
				receipt > 0x7fffffff
			)
				return
			if (!(await ensureValid())) return
			transact((db) => {
				db.prepare("UPDATE attempts SET receipt=? WHERE digest=? AND receipt IS NULL").run(
					receipt,
					digest(key),
				)
			}, undefined)
		},
		// Each write has already been committed before its promise resolves.
		async flush() {},
		ready: ensureValid,
		permanentFailure: () => permanent,
		async pendingRetries() {
			if (!(await ensureValid())) return []
			return transact<PendingPostCommentRetry[]>(
				(db, at) => {
					const rows = db
						.prepare(
							"SELECT digest, room, source, origin_id, message_id, message_date, album, attempts, next_at FROM retries WHERE saved_at>? ORDER BY saved_at",
						)
						.all(at - ttlMs)
					const result: PendingPostCommentRetry[] = []
					for (const raw of rows) {
						const row = raw as Record<string, unknown>
						const originId = Number(row.origin_id)
						const messageId = Number(row.message_id)
						const messageDate = Number(row.message_date)
						const attempts = Number(row.attempts)
						const nextAt = Number(row.next_at)
						const album = typeof row.album === "string" ? row.album : undefined
						if (
							typeof row.digest !== "string" ||
							typeof row.room !== "string" ||
							typeof row.source !== "string" ||
							!validMessageId(originId) ||
							!validMessageId(messageId) ||
							!Number.isSafeInteger(messageDate) ||
							messageDate < 0 ||
							!Number.isSafeInteger(attempts) ||
							attempts < 0 ||
							attempts > 10 ||
							!Number.isSafeInteger(nextAt) ||
							nextAt < 0 ||
							(album !== undefined && !/^-?[1-9]\d{0,19}$/u.test(album))
						)
							continue
						result.push({
							keyHash: row.digest,
							room: row.room,
							source: row.source,
							originId,
							messageId,
							messageDate,
							...(album !== undefined ? { album } : {}),
							attempts,
							nextAt,
						})
					}
					return result
				},
				[],
				true,
			)
		},
		saveRetry(retry) {
			if (
				typeof retry.key !== "string" ||
				!retry.key.trim() ||
				typeof retry.room !== "string" ||
				!canonicalRoom.test(retry.room) ||
				typeof retry.source !== "string" ||
				!canonicalRoom.test(retry.source) ||
				!validMessageId(retry.originId) ||
				!validMessageId(retry.messageId) ||
				!Number.isSafeInteger(retry.messageDate) ||
				retry.messageDate < 0 ||
				(retry.album !== undefined &&
					(typeof retry.album !== "string" || !/^-?[1-9]\d{0,19}$/u.test(retry.album))) ||
				!Number.isSafeInteger(retry.attempts) ||
				retry.attempts < 0 ||
				retry.attempts > 10 ||
				!Number.isSafeInteger(retry.nextAt) ||
				retry.nextAt < 0
			)
				return Promise.resolve()
			const write = () => {
				transact((db, at) => {
					pruneRetries(db, at)
					db.prepare(
						`INSERT INTO retries (digest, room, source, origin_id, message_id, message_date, album, attempts, next_at, saved_at)
						 VALUES (?,?,?,?,?,?,?,?,?,?)
						 ON CONFLICT(digest) DO UPDATE SET
						   room=excluded.room, source=excluded.source, origin_id=excluded.origin_id,
						   message_id=excluded.message_id, message_date=excluded.message_date,
						   album=excluded.album, attempts=excluded.attempts,
						   next_at=excluded.next_at, saved_at=excluded.saved_at`,
					).run(
						digest(retry.key),
						retry.room,
						retry.source,
						retry.originId,
						retry.messageId,
						Math.floor(retry.messageDate),
						retry.album ?? null,
						retry.attempts,
						retry.nextAt,
						at,
					)
				}, undefined)
			}
			// Writes synchronously for an already validated ledger so callers can
			// persist a pending intent before a cursor commit or an abort.
			if (validated && !permanent) {
				write()
				return Promise.resolve()
			}
			return ensureValid().then((ok) => {
				if (ok) write()
			})
		},
		async deleteRetry(key) {
			if (typeof key !== "string" || !key.trim()) return
			if (!(await ensureValid())) return
			transact((db) => {
				db.prepare("DELETE FROM retries WHERE digest=?").run(digest(key))
			}, undefined)
		},
	}
}
