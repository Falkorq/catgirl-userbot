import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import {
	CATCHUP_STORE_VERSION,
	loadCatchUpState,
	loadCatchUpStore,
	normalizeCatchUpEntries,
	resolveCatchUpStorePath,
	saveCatchUpState,
	saveCatchUpStore,
} from "../catchup-store.js"

describe("catch-up store", () => {
	it("resolves the store under the workspace .yuki directory", () => {
		assert.equal(
			resolveCatchUpStorePath("C:\\Users\\test\\.openclaw\\workspace-userbot"),
			join("C:\\Users\\test\\.openclaw\\workspace-userbot", ".yuki", "telegram", "catchup.json"),
		)
	})

	it("returns an empty map when the store does not exist", async () => {
		const dir = await mkdtemp(join(tmpdir(), "yuki-catchup-"))
		try {
			const loaded = await loadCatchUpStore(join(dir, "missing.json"))
			assert.equal(loaded.size, 0)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("round-trips chat pointers through disk", async () => {
		const dir = await mkdtemp(join(tmpdir(), "yuki-catchup-"))
		try {
			const path = join(dir, "nested", "catchup.json")
			const source = new Map<string, number>([
				["-1009000000001", 900123],
				["900001", 42],
			])
			await saveCatchUpStore(path, source)
			const loaded = await loadCatchUpStore(path)
			assert.deepEqual([...loaded.entries()].sort(), [...source.entries()].sort())
			const raw = JSON.parse(await readFile(path, "utf8"))
			assert.equal(raw.version, CATCHUP_STORE_VERSION)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("ignores corrupt files and invalid entries", async () => {
		const dir = await mkdtemp(join(tmpdir(), "yuki-catchup-"))
		try {
			const corrupt = join(dir, "corrupt.json")
			await writeFile(corrupt, "{not json", "utf8")
			assert.equal((await loadCatchUpStore(corrupt)).size, 0)

			const mixed = normalizeCatchUpEntries({
				chats: {
					"-1009000000001": 123,
					" 900001 ": 7.9,
					bad: -1,
					zero: 0,
					text: "50",
				},
			})
			assert.deepEqual(
				[...mixed.entries()],
				[
					["-1009000000001", 123],
					["900001", 7],
				],
			)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("caps stored chats to the most recent entries", async () => {
		const dir = await mkdtemp(join(tmpdir(), "yuki-catchup-"))
		try {
			const path = join(dir, "catchup.json")
			const source = new Map<string, number>([
				["1", 10],
				["2", 20],
				["3", 30],
			])
			await saveCatchUpStore(path, source, { maxEntries: 2 })
			const loaded = await loadCatchUpStore(path)
			assert.deepEqual(
				[...loaded.entries()],
				[
					["2", 20],
					["3", 30],
				],
			)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("migrates version one without replaying older history", async () => {
		const dir = await mkdtemp(join(tmpdir(), "yuki-catchup-"))
		try {
			const path = join(dir, "catchup.json")
			await writeFile(path, JSON.stringify({ version: 1, chats: { "42": 100 } }), "utf8")
			const state = await loadCatchUpState(path)
			assert.deepEqual([...state.cursors], [["42", 100]])
			assert.equal(state.recent.size, 0)
			state.recent.set("42", new Set([102, 105]))
			await saveCatchUpState(path, state)
			assert.deepEqual(await loadCatchUpState(path), state)
			assert.deepEqual(await loadCatchUpStore(path), state.cursors)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("keeps recent IDs only for retained chats and above their cursor", async () => {
		const dir = await mkdtemp(join(tmpdir(), "yuki-catchup-"))
		try {
			const path = join(dir, "catchup.json")
			await writeFile(
				path,
				JSON.stringify({
					version: 2,
					chats: { "42": 100, "43": 5 },
					recent: { "42": [99, 100, 103, 103, 104.5, "105", null], "43": [6], "44": [7] },
				}),
				"utf8",
			)
			const state = await loadCatchUpState(path)
			assert.deepEqual(
				[...state.recent],
				[
					["42", new Set([103])],
					["43", new Set([6])],
				],
			)
			await saveCatchUpState(path, state, { maxEntries: 1 })
			const stored = JSON.parse(await readFile(path, "utf8"))
			assert.deepEqual(stored.chats, { "43": 5 })
			assert.deepEqual(stored.recent, { "43": [6] })
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})
})
