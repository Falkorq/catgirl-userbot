import assert from "node:assert/strict"
import { it } from "node:test"

import { createTurnFreshness } from "../turn-freshness.js"

const baseTurn = {
	topic: "g:main",
	sender: "u1",
	id: 10,
	at: 0,
	text: "какой цвет?",
	incidental: false,
	directed: false,
	keep: false,
	questionStale: true,
}

it("keeps an always-group question fresh until the chat actually moves on", () => {
	let now = 0
	const freshness = createTurnFreshness(() => now)
	freshness.arrive("g:main", "u1", 10, "какой цвет?", false, 0)
	assert.equal(freshness.status(baseTurn), undefined)
	now = 120_000
	assert.equal(freshness.status(baseTurn), undefined)
})

it("expires an always-group question when another speaker replies or mentions it", () => {
	let now = 1000
	const freshness = createTurnFreshness(() => now)
	freshness.arrive("g:main", "u1", 10, "какой цвет?", false, 0)
	now = 2000
	freshness.arrive("g:main", "u2", 11, "уже ответили", false, 1000)
	assert.equal(freshness.status(baseTurn), "aside")

	const reply = createTurnFreshness(() => now)
	reply.arrive("g:main", "u1", 10, "какой цвет?", false, 0)
	now = 2500
	reply.arrive("g:main", "u2", 11, "синий", false, 1500, 10)
	assert.equal(reply.status(baseTurn), "aside")
})

it("expires an always-group question when the same speaker supersedes it", () => {
	let now = 5000
	const freshness = createTurnFreshness(() => now)
	freshness.arrive("g:main", "u1", 10, "какой цвет?", false, 0)
	now = 6000
	freshness.arrive("g:main", "u1", 11, "и какой размер?", false, 1000)
	assert.equal(freshness.status(baseTurn), "clarified")
})

it("expires an always-group question when Yuki posted after it arrived", () => {
	let now = 1000
	const freshness = createTurnFreshness(() => now)
	freshness.arrive("g:main", "u1", 10, "какой цвет?", false, 0)
	now = 2000
	freshness.delivered("g:main", "u2", 9, 25)
	assert.equal(freshness.status(baseTurn), "aside")
})

it("does not exempt an always-group question from overlap, backlog or age checks", () => {
	let now = 1000
	const freshness = createTurnFreshness(() => now)
	freshness.delivered("g:main", "u1", 10, 13)
	const crossing = { ...baseTurn, id: 12, at: 800, text: "как дела" }
	assert.equal(freshness.status(crossing), "overlap")
	assert.equal(freshness.status({ ...crossing, questionStale: false }), undefined)

	const backlog = createTurnFreshness(() => now)
	backlog.arrive("g:main", "u1", 10, "какой цвет?", false, 0)
	for (let id = 11; id <= 15; id++) backlog.arrive("g:main", "u2", id, "ха", false, 100)
	now = 2000 + 61_000
	assert.equal(backlog.status({ ...baseTurn, at: 2000 }), "backlog")
})

it("preserves the existing exemption for questions outside always-on groups", () => {
	let now = 1000
	const freshness = createTurnFreshness(() => now)
	freshness.arrive("g:main", "u1", 10, "какой цвет?", false, 0)
	now = 2000
	freshness.arrive("g:main", "u2", 11, "уже ответили", false, 1000)
	freshness.delivered("g:main", "u2", 11, 25)
	now = 120_000
	assert.equal(freshness.status({ ...baseTurn, questionStale: false }), undefined)
})
