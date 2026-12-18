import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, it, type TestContext } from "node:test"

import { createInitiativePreview, type InitiativePreview } from "./legacy-preview.js"

// Local wall-clock hours exercise the same quiet window in every test runner timezone.
const when = (hour: number, minute = 0, day = 14) => new Date(2026, 11, day, hour, minute)
const member = {
	chatId: "-100123487656",
	senderId: "90000005",
	threadId: 101,
	isGroup: true,
	addressed: true,
}
const topic = "хочу посмотреть аниме"
const returning = "всем привет"
const factory = async (t: TestContext) => {
	const workspaceDir = await mkdtemp(join(tmpdir(), "yuki-initiative-"))
	t.after(() => rm(workspaceDir, { recursive: true, force: true }))
	return (accountId = "local") => createInitiativePreview({ workspaceDir, accountId })
}

function open(preview: InitiativePreview, offset = 0, user = member) {
	preview.observe({ ...user, text: topic, now: when(10 + offset) })
	preview.observe({ ...user, text: returning, now: when(11 + offset) })
}

describe("private initiative preview", () => {
	it("requires an actual prior plan and a fresh same-person return, then writes one local draft", async (t) => {
		const make = await factory(t)
		const preview = make()
		preview.observe({ ...member, text: returning, now: when(9) })
		assert.equal(await preview.tick(when(9, 8)), undefined)
		preview.observe({ ...member, text: topic, now: when(10) })
		assert.equal(await preview.tick(when(10, 52)), undefined)
		preview.observe({ ...member, text: returning, now: when(11) })
		assert.equal(await preview.tick(when(11, 2)), undefined)
		const [candidate, duplicate] = await Promise.all([
			preview.tick(when(11, 5)),
			preview.tick(when(11, 5)),
		])
		assert.equal(candidate?.signal, "return")
		assert.equal(candidate?.topic, "аниме")
		assert.match(candidate?.text ?? "", /аниме/u)
		assert.equal(duplicate, undefined)
		const json = await readFile(preview.path, "utf8")
		assert.doesNotMatch(
			json,
			/90000005|100123487656|хочу посмотреть|всем привет|senderId|chatId|threadId/,
		)
		assert.equal(JSON.parse(json).previewOnly, true)
		assert.deepEqual(JSON.parse(json).drafts, [candidate])
		assert.equal((await readdir(dirname(preview.path))).length, 1)
		assert.equal(await preview.tick(when(12, 5, 21)), undefined)
		assert.deepEqual(JSON.parse(await readFile(preview.path, "utf8")).drafts, [])
	})

	it("keeps a neutral plan dormant unless the same person actually returns to the topic", async (t) => {
		const preview = (await factory(t))()
		const neutral = { ...member, addressed: false }
		open(preview, 0, neutral)
		assert.equal(await preview.tick(when(11, 5)), undefined)
		preview.observe({ ...neutral, text: "кстати про аниме", now: when(12) })
		assert.equal((await preview.tick(when(12, 5)))?.signal, "topic")
		preview.observe({ ...neutral, text: "кстати про аниме", now: when(12, 10) })
		assert.equal(await preview.tick(when(12, 15)), undefined)
	})

	it("does not mix people, accounts, groups, topics or DMs", async (t) => {
		const make = await factory(t)
		const preview = make()
		const another = make("../../other")
		assert.notEqual(preview.path, another.path)
		assert.equal(dirname(preview.path), dirname(another.path))
		preview.observe({ ...member, text: topic, now: when(10) })
		another.observe({ ...member, text: returning, now: when(11) })
		assert.equal(await another.tick(when(11, 4)), undefined)
		for (const change of [
			{ chatId: "-23" },
			{ senderId: "15" },
			{ threadId: 102 },
			{ isGroup: false },
			{ replyToOther: true },
		]) {
			preview.observe({ ...member, ...change, text: "кстати про аниме", now: when(11) })
		}
		assert.equal(await preview.tick(when(11, 5)), undefined)
		preview.observe({ ...member, text: returning, now: when(11, 10) })
		preview.observe({ ...member, senderId: "18", text: "совсем другая тема", now: when(11, 11) })
		assert.equal(await preview.tick(when(11, 16)), undefined)
		await assert.rejects(readFile(preview.path), { code: "ENOENT" })
	})

	it("drops openings after a refusal, a completed plan, a long absence or quiet hours", async (t) => {
		const make = await factory(t)
		for (const [i, text] of ["не напоминай", "досмотрел аниме", "забудь"].entries()) {
			const preview = make(String(i))
			open(preview)
			preview.observe({ ...member, text, now: when(11, 1) })
			preview.observe({ ...member, text: returning, now: when(11, 2) })
			assert.equal(await preview.tick(when(11, 8)), undefined)
		}
		const preview = make()
		open(preview)
		assert.equal(await preview.tick(when(11, 20)), undefined)
		preview.observe({ ...member, text: returning, now: when(21, 59) })
		assert.equal(await preview.tick(when(22, 4)), undefined)
		preview.observe({ ...member, text: returning, now: when(8, 59, 15) })
		assert.equal(await preview.tick(when(9, 3, 15)), undefined)
		preview.observe({ ...member, text: returning, now: when(11, 1, 17) })
		assert.equal(await preview.tick(when(11, 5, 17)), undefined)
	})

	it("ignores commands, questions and quoted plans", async (t) => {
		const preview = (await factory(t))()
		for (const text of [
			"/warn хочу посмотреть аниме",
			"«хочу посмотреть аниме»",
			"хочу посмотреть аниме?",
			"хочу посмотреть аниме https://example.com/",
		]) {
			preview.observe({ ...member, text, now: when(10) })
		}
		preview.observe({ ...member, text: returning, now: when(11) })
		assert.equal(await preview.tick(when(11, 6)), undefined)
	})

	it("persists room and account cooldowns and suppresses duplicate topics on restart", async (t) => {
		const make = await factory(t)
		const preview = make()
		open(preview)
		assert.ok(await preview.tick(when(11, 5)))
		const next = make()
		open(next, 2, { ...member, chatId: "-2" })
		assert.equal(await next.tick(when(13, 5)), undefined)
		open(next, 7)
		assert.equal(await next.tick(when(18, 5)), undefined)
		open(next, 8, { ...member, chatId: "-2" })
		assert.ok(await next.tick(when(19, 5)))
		next.observe({ ...member, text: topic, now: when(12, 0, 16) })
		next.observe({ ...member, text: returning, now: when(13, 0, 16) })
		assert.equal(await next.tick(when(13, 5, 16)), undefined)
		assert.equal(JSON.parse(await readFile(next.path, "utf8")).drafts.length, 2)
	})

	it("bounds in-memory plans and handles a local write failure without losing the candidate", async (t) => {
		const preview = (await factory(t))()
		for (let i = 0; i < 129; i++) {
			preview.observe({ ...member, senderId: String(i), text: topic, now: when(10) })
		}
		preview.observe({ ...member, senderId: "0", text: returning, now: when(11) })
		assert.equal(await preview.tick(when(11, 5)), undefined)
		preview.observe({ ...member, senderId: "128", text: returning, now: when(11, 6) })
		await mkdir(preview.path, { recursive: true })
		await assert.rejects(preview.tick(when(11, 10)))
		await rm(preview.path, { recursive: true })
		assert.ok(await preview.tick(when(11, 11)))
		assert.deepEqual(await readdir(dirname(preview.path)), [preview.path.split(/[\\/]/u).at(-1)])
	})

	it("never reuses pasted text or an unrecognized topic from an existing preview file", async (t) => {
		const make = await factory(t)
		const first = make()
		open(first)
		const source = await first.tick(when(11, 5))
		assert.ok(source)
		const rows = [
			{ ...source, text: "untrusted text", reason: "untrusted reason" },
			{ ...source, topic: "__proto__" },
		]
		await writeFile(first.path, JSON.stringify({ version: 1, drafts: rows }))
		const next = make()
		open(next, 7, { ...member, chatId: "-73" })
		assert.ok(await next.tick(when(18, 9)))
		const result = await readFile(next.path, "utf8")
		assert.doesNotMatch(result, /untrusted|__proto__/u)
		assert.equal(JSON.parse(result).drafts.length, 2)
	})
})
