import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { runAvatarMarker } from "../avatar-marker.js"

async function worker(t: TestContext, source: string) {
	const dir = await mkdtemp(join(tmpdir(), "yuki-avatar-test-"))
	t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
	const scriptPath = join(dir, "worker.cjs")
	await writeFile(scriptPath, source)
	return { scriptPath, pythonPath: process.execPath }
}

it("fails closed when the local marker runtime is unavailable", async () => {
	assert.equal(
		await runAvatarMarker(Buffer.from("not-an-image"), {
			pythonPath: join(tmpdir(), "yuki-no-such-runtime", "python"),
			scriptPath: "missing.py",
		}),
		"unknown",
	)
})

it("passes just the raw image on stdin with a minimal single-threaded environment", async (t) => {
	const sentinel = `YUKI_TEST_AVATAR_ENV_${process.pid}`
	process.env[sentinel] = "must stay in the parent"
	t.after(() => {
		delete process.env[sentinel]
	})
	const options = await worker(
		t,
		`
		const assert = require("node:assert/strict")
		assert.equal(process.argv.length, 2)
		assert.ok(process.env.PATH)
		for (const key of ["OMP_NUM_THREADS", "OMP_THREAD_LIMIT", "OPENBLAS_NUM_THREADS"])
			assert.equal(process.env[key], "1")
		for (const key of ["${sentinel}", "HOME", "NODE_OPTIONS", "PYTHONPATH", "YUKI_AVATAR_PYTHON"])
			assert.equal(process.env[key], undefined)
		const chunks = []
		process.stdin.on("data", c => chunks.push(c))
		process.stdin.on("end", () => {
			const input = Buffer.concat(chunks)
			assert.ok(input.equals(Buffer.alloc(1024 * 1024, 0xff)))
			process.stdout.write("mar")
			setImmediate(() => process.stdout.write("ked\\n"))
		})
	`,
	)
	assert.equal(await runAvatarMarker(Buffer.alloc(1024 * 1024, 0xff), options), "marked")
})

it("rejects empty or oversized input before launching the worker", async (t) => {
	const options = await worker(
		t,
		`
		require("node:fs").writeFileSync(__filename + ".started", "unexpected")
		process.stdin.resume()
		process.stdin.on("end", () => console.log("marked"))
	`,
	)
	for (const size of [0, 1024 * 1024 + 1])
		assert.equal(await runAvatarMarker(Buffer.alloc(size), options), "unknown")
	await assert.rejects(readFile(`${options.scriptPath}.started`), { code: "ENOENT" })
})

it("accepts one verdict only after a successful exit", async (t) => {
	const options = await worker(
		t,
		`
		process.stdin.setEncoding("utf8")
		let input = ""
		process.stdin.on("data", c => { input += c })
		process.stdin.on("end", () => {
			if (input === "failed") {
				process.exitCode = 1
				console.log("marked")
			} else if (input === "overflow") {
				process.stdout.write("marked" + " ".repeat(1024))
				setTimeout(() => {}, 10_000)
			} else process.stdout.write(input)
		})
	`,
	)
	assert.equal(await runAvatarMarker(Buffer.from("clear\r\n"), options), "clear")
	for (const value of ["unknown", "failed", "marked\nclear", " marked ", "marked\0", "overflow"])
		assert.equal(await runAvatarMarker(Buffer.from(value), options), "unknown", value)
})

it("kills a stalled worker even if it already printed a positive result", async (t) => {
	const options = await worker(
		t,
		`
		process.on("SIGTERM", () => {})
		require("node:fs").writeFileSync(__filename + ".pid", String(process.pid))
		console.log("marked")
		process.stdin.resume()
		setTimeout(() => {}, 10_000)
	`,
	)
	const result = await runAvatarMarker(Buffer.from("input"), { ...options, timeoutMs: 1500 })
	assert.equal(result, "unknown")
	const pid = Number(await readFile(`${options.scriptPath}.pid`, "utf8"))
	assert.ok(Number.isSafeInteger(pid) && pid > 0)
	for (let i = 0; i < 50; i++) {
		try {
			process.kill(pid, 0)
		} catch (error) {
			assert.equal((error as NodeJS.ErrnoException).code, "ESRCH")
			return
		}
		await delay(20)
	}
	assert.fail("worker survived its deadline")
})
