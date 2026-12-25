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
const digest = (s: string) => createHash("sha256").update(s).digest("hex")
export function postCommentStorePath(workspaceDir: string, accountId: string) {
	return join(workspaceDir, ".yuki", "telegram", `post-comments-${digest(accountId)}.sqlite`)
}

type Driver = typeof DatabaseSync

// Publish a fully initialized file without replacing a ledger another worker opened.
// An existing empty, corrupt or incompatible database must never become a fresh start.
async function ensureDatabase(path: string, Driver: Driver) {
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
			db.exec("PRAGMA busy_timeout=5000")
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

export type PostCommentStore = {
	has(key: string): boolean
	claim(key: string): Promise<boolean>
	finish(key: string, receipt?: number): Promise<void>
	flush(): Promise<void>
}

// The caller bounds post age before claiming. A committed row without a receipt
// is an uncertain send and suppresses repeats for the same seven days as success.
export async function openPostCommentStore(
	workspaceDir: string,
	accountId: string,
	now = Date.now,
): Promise<PostCommentStore> {
	const path = postCommentStorePath(workspaceDir, accountId)
	let driver: Driver | undefined
	try {
		const { DatabaseSync } = await import("node:sqlite")
		await ensureDatabase(path, DatabaseSync)
		driver = DatabaseSync
	} catch {
		// Ordinary replies remain available when this optional feature cannot start.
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
	function transact<T>(fn: (db: DatabaseSync, at: number) => T, fallback: T, readOnly = false): T {
		if (!driver) return fallback
		try {
			const at = now()
			if (!Number.isSafeInteger(at) || at < 0) return fallback
			const db = new driver(path, { readOnly })
			try {
				db.exec("PRAGMA busy_timeout=5000")
				if (!isValidSchema(db)) throw Error("Invalid post comment schema")
				if (!readOnly) {
					db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE")
				}
				const value = fn(db, at)
				if (!readOnly) db.exec("COMMIT")
				return value
			} finally {
				// Closing an unfinished transaction rolls it back.
				db.close()
			}
		} catch (error) {
			if (!isTransientSqliteError(error)) driver = undefined
			return fallback
		}
	}
	const prune = (db: DatabaseSync, at: number) =>
		db.prepare("DELETE FROM attempts WHERE at<=?").run(at - ttlMs)
	transact((db, at) => {
		if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
			throw Error("Invalid post comment ledger")
		prune(db, at)
	}, undefined)

	return {
		has(key) {
			if (!key.trim()) return true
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
			transact((db) => {
				db.prepare("UPDATE attempts SET receipt=? WHERE digest=? AND receipt IS NULL").run(
					receipt,
					digest(key),
				)
			}, undefined)
		},
		// Each write has already been committed before its promise resolves.
		async flush() {},
	}
}
