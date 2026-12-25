import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { it, type TestContext } from "node:test"
import { openPostCommentStore, postCommentStorePath } from "../post-comment-store.js"

const day = 86_400_000
const event = "-1002300067:-1003400132:album-900000000007"
const account = "example-account"
async function fixture(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "yuki-comments-"))
	t.after(() => rm(dir, { recursive: true, force: true }))
	let time = Date.UTC(2026, 11, 16)
	return {
		dir,
		path: postCommentStorePath(dir, account),
		open: (name = account) => openPostCommentStore(dir, name, () => time),
		advance: (ms: number) => {
			time += ms
		},
	}
}
function rows(path: string) {
	const db = new DatabaseSync(path, { readOnly: true })
	try {
		return db.prepare("SELECT digest, at, receipt FROM attempts ORDER BY at").all()
	} finally {
		db.close()
	}
}

it("reserves one outgoing reply across concurrent workers and a restart before Telegram confirms", async (t) => {
	const f = await fixture(t)
	const [a, b] = await Promise.all([f.open(), f.open()])
	assert.equal(a.has(event), false)
	const results = await Promise.all(
		Array.from({ length: 16 }, (_, i) => (i % 2 ? a : b).claim(event)),
	)
	assert.equal(results.filter(Boolean).length, 1)
	const restarted = await f.open()
	assert.ok(restarted.has(event))
	assert.equal(await restarted.claim(event), false)
	await a.finish(event)
	await b.finish(event, -4)
	await b.finish(event, 0)
	await b.finish(event, 1.25)
	assert.equal(rows(f.path)[0]?.receipt, null)
	await a.finish(event, 77)
	await b.finish(event, 78)
	await a.flush()
	assert.equal(rows(f.path)[0]?.receipt, 77)
	assert.equal(await (await f.open()).claim(event), false)
})

it("keeps unknown delivery blocked, scopes each account, and stores only hashed event keys", async (t) => {
	const f = await fixture(t)
	const a = await f.open()
	assert.equal(await a.claim(event), true)
	await a.finish(event)
	await a.finish("unclaimed", 100)
	assert.equal(await a.claim("   "), false)
	assert.equal(rows(f.path).length, 1)
	const loaded = await f.open()
	assert.equal(await loaded.claim(event), false)
	assert.equal(await loaded.claim(`${event}-second`), true)
	const other = await f.open("../other")
	assert.equal(other.has(event), false)
	assert.equal(await other.claim(event), true)
	const raw = await readFile(f.path)
	assert.equal(raw.includes(event), false)
	assert.match(String(rows(f.path)[0]?.digest), /^[a-f0-9]{64}$/u)
	if (process.platform !== "win32") assert.equal((await stat(f.path)).mode & 0o777, 0o600)
	const names = await readdir(dirname(f.path))
	assert.equal(names.length, 2)
	for (const name of names) assert.match(name, /^post-comments-[a-f0-9]{64}\.sqlite$/u)
})

it("expires attempts only after seven days and keeps fresher entries across startup cleanup", async (t) => {
	const f = await fixture(t)
	const s = await f.open()
	assert.equal(await s.claim(event), true)
	f.advance(day)
	assert.equal(await s.claim("next"), true)
	f.advance(6 * day - 1)
	assert.ok(s.has(event))
	assert.equal(await s.claim(event), false)
	f.advance(1)
	assert.equal(s.has(event), false)
	const restart = await f.open()
	assert.equal(rows(f.path).length, 1)
	assert.equal(await restart.claim("next"), false)
	assert.equal(await restart.claim(event), true)
	assert.equal(rows(f.path).length, 2)
})

it("leaves empty, corrupt or incompatible ledgers untouched and fails closed", async (t) => {
	const f = await fixture(t)
	await mkdir(dirname(f.path), { recursive: true })
	for (const data of ["", "corrupt"]) {
		await writeFile(f.path, data, { mode: 0o600 })
		const s = await f.open()
		assert.ok(s.has(event))
		assert.equal(await s.claim(event), false)
		await s.finish(event, 10)
		assert.equal(await readFile(f.path, "utf8"), data)
	}
	await writeFile(f.path, "")
	const db = new DatabaseSync(f.path)
	try {
		db.exec("CREATE TABLE attempts (digest TEXT, at INTEGER, receipt INTEGER)")
	} finally {
		db.close()
	}
	const previous = await readFile(f.path)
	assert.equal(await (await f.open()).claim(event), false)
	assert.deepEqual(await readFile(f.path), previous)
})

it("reopens after a transient SQLITE_BUSY during startup instead of staying disabled", async (t) => {
	const f = await fixture(t)
	const time = () => Date.UTC(2026, 11, 16)
	const created = await f.open()
	assert.equal(await created.claim("seed"), true)
	await created.finish("seed", 5)
	const lock = new DatabaseSync(f.path)
	lock.exec("BEGIN EXCLUSIVE")
	let store: Awaited<ReturnType<typeof openPostCommentStore>>
	try {
		store = await openPostCommentStore(f.dir, account, time, { busyTimeoutMs: 25 })
		assert.equal(await store.ready(), false)
		assert.equal(store.permanentFailure(), false)
		assert.equal(store.has("blocked"), true)
		assert.equal(await store.claim("blocked"), false)
		lock.exec("COMMIT")
	} finally {
		lock.close()
	}
	assert.equal(await store!.ready(), true)
	assert.equal(store!.permanentFailure(), false)
	assert.equal(store!.has(event), false)
	assert.equal(await store!.claim(event), true)
	assert.equal(await store!.claim("seed"), false)
})

it("persists pending comment retries across reopen and deletes them when resolved", async (t) => {
	const f = await fixture(t)
	const s = await f.open()
	const retry = {
		key: event,
		room: "-1002300067",
		source: "-1003400132",
		originId: 12345,
		messageId: 42,
		messageDate: 1700000000,
		album: "-900000000007",
		attempts: 2,
		nextAt: Date.UTC(2026, 11, 16) + 90_000,
	}
	await s.saveRetry(retry)
	const raw = await readFile(f.path, "utf8")
	assert.equal(raw.includes(event), false)
	const reopened = await f.open()
	const pending = await reopened.pendingRetries()
	assert.equal(pending.length, 1)
	assert.match(String(pending[0]?.keyHash), /^[a-f0-9]{64}$/u)
	assert.equal(pending[0]?.room, retry.room)
	assert.equal(pending[0]?.source, retry.source)
	assert.equal(pending[0]?.originId, retry.originId)
	assert.equal(pending[0]?.messageId, retry.messageId)
	assert.equal(pending[0]?.album, retry.album)
	assert.equal(pending[0]?.attempts, 2)
	assert.equal(pending[0]?.nextAt, retry.nextAt)
	await reopened.saveRetry({ ...retry, attempts: 3, nextAt: retry.nextAt + 10_000 })
	assert.equal((await reopened.pendingRetries())[0]?.attempts, 3)
	await reopened.deleteRetry(event)
	assert.deepEqual(await (await f.open()).pendingRetries(), [])
})

it("migrates a legacy retry table that rejected pending-intent attempts=0", async (t) => {
	const f = await fixture(t)
	const s = await f.open()
	await s.saveRetry({
		key: event,
		room: "-1002300067",
		source: "-1003400132",
		originId: 12345,
		messageId: 42,
		messageDate: 1700000000,
		attempts: 1,
		nextAt: Date.UTC(2026, 11, 16) + 90_000,
	})
	const legacy = new DatabaseSync(f.path)
	try {
		const rows = legacy.prepare("SELECT * FROM retries").all() as Array<Record<string, unknown>>
		legacy.exec("DROP TABLE retries")
		legacy.exec(`CREATE TABLE retries (
			digest TEXT PRIMARY KEY CHECK(length(digest)=64 AND digest NOT GLOB '*[^a-f0-9]*'),
			room TEXT NOT NULL,
			source TEXT NOT NULL,
			origin_id INTEGER NOT NULL CHECK(origin_id BETWEEN 1 AND 2147483647),
			message_id INTEGER NOT NULL CHECK(message_id BETWEEN 1 AND 2147483647),
			message_date INTEGER NOT NULL CHECK(message_date>=0),
			album TEXT,
			attempts INTEGER NOT NULL CHECK(attempts BETWEEN 1 AND 10),
			next_at INTEGER NOT NULL CHECK(next_at>=0),
			saved_at INTEGER NOT NULL CHECK(saved_at>=0)
		) STRICT, WITHOUT ROWID`)
		const insert = legacy.prepare(
			"INSERT INTO retries (digest, room, source, origin_id, message_id, message_date, album, attempts, next_at, saved_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
		)
		for (const row of rows)
			insert.run(
				row.digest as string,
				row.room as string,
				row.source as string,
				row.origin_id as number,
				row.message_id as number,
				row.message_date as number,
				row.album as string | null,
				row.attempts as number,
				row.next_at as number,
				row.saved_at as number,
			)
	} finally {
		legacy.close()
	}
	const migrated = await f.open()
	const pending = await migrated.pendingRetries()
	assert.equal(pending.length, 1)
	assert.equal(pending[0]?.attempts, 1)
	assert.equal(
		await migrated.saveRetry({
			key: "another-key",
			room: "-1002300067",
			source: "-1003400132",
			originId: 12346,
			messageId: 43,
			messageDate: 1700000001,
			attempts: 0,
			nextAt: Date.UTC(2026, 11, 16),
		}),
		undefined,
	)
	assert.equal((await migrated.pendingRetries()).length, 2)
})

it("does not grant a claim if storage is blocked at startup or lost before committing", async (t) => {
	const f = await fixture(t)
	const broken = join(f.dir, "unavailable")
	await writeFile(broken, "x")
	assert.equal(await (await openPostCommentStore(broken, account)).claim(event), false)
	const s = await f.open()
	assert.equal(s.has(event), false)
	await rm(f.path)
	await mkdir(f.path)
	assert.equal(await s.claim(event), false)
	assert.equal(s.has(event), true)
	await s.finish(event, 123)
	await s.flush()
})
