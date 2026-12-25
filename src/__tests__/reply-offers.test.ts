import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import { Api } from "telegram"
import { resolveConfig } from "../config.js"
import { guardAcknowledgment, moderationTurn } from "../moderation-turn.js"
import { requestProfileReview } from "../profile-handoff.js"
import { classifyOffer, createReplyOffers } from "../reply-offers.js"

it("recognizes a concrete last offer, including after an earlier profile lookup", () => {
	for (const text of [
		"пока не уверена. так что могу скинуть её Куратору на проверку",
		"канал мутный, так что могу скинуть её Куратору на проверку",
		"скинуть Куратору на проверку?",
		"могу передать @test_user куратору на ручную проверку",
	])
		assert.equal(classifyOffer(text, "глянь @test_user"), "review", text)
	assert.equal(classifyOffer("могу проверить, уже ли вышел патч", "что с игрой?"), "lookup")
	assert.equal(classifyOffer("хочешь, объясню подробнее?", "я запутался"), "explain")
	assert.equal(classifyOffer("поискать по названию?", "не помню"), "lookup")
	for (const offer of [
		"могу поискать, если хочешь",
		"если хочешь, могу поискать",
		"могу глянуть если хочешь",
		"я могу поискать, хочешь?",
	])
		assert.equal(classifyOffer(offer, "а когда релиз"), "lookup", offer)
	assert.equal(
		classifyOffer("могу скинуть её Куратору на проверку, хочешь?", "глянь профиль"),
		"review",
	)
})

it("does not promote general capability claims, recitations or harmful offers", () => {
	for (const text of [
		"не могу помочь",
		"а я могу поискать?",
		"не могу проверить канал",
		"могу забанить?",
		"могу проверить и удалить",
		"могу проверить или забанить?",
		"могу переслать переписку куратору на проверку",
		"могу посмотреть. уже посмотрела",
		"«могу проверить»",
		"> могу проверить",
		"могу найти пароль",
		"могу посмотреть завтра",
		"если бы я могла проверить",
		"не могу проверить, если хочешь",
		"могу проверить и удалить, если хочешь",
		"если хочешь, могу забанить",
	]) {
		assert.equal(classifyOffer(text, "и что"), undefined, text)
	}
	assert.equal(classifyOffer("могу проверить", "скажи дословно"), undefined)
})

it("consumes an offer once, bound to the same topic, sender, receipt and 75 seconds", () => {
	const book = createReplyOffers()
	const arm = () => book.delivered("a:2", "7", "27", "lookup", 100)
	arm()
	assert.equal(book.take("a:1", "7", "ок", undefined, 121), undefined)
	assert.equal(book.take("b:2", "7", "ок", undefined, 121), undefined)
	assert.equal(book.take("a:2", "7", "ок", 27, 122), "lookup")
	assert.equal(book.take("a:2", "7", "ок", 27, 123), undefined)
	arm()
	assert.equal(book.take("a:2", "7", "ок", 27, 75_100), undefined)
	arm()
	assert.equal(book.take("a:2", "8", "ок", 27, 200), undefined)
	assert.equal(book.take("a:2", "7", "ок", 27, 201), undefined)
	for (const [sender, answer, reply, at] of [
		["7", "ок", 17, 200],
		["7", "ок", 27, 99],
		["7", "ок", 27, 75_100],
		["7", "ок?", 27, 200],
		["7", "ок, спасибо", 27, 200],
		["7", "да, давай не надо", 27, 200],
		["7", "ок, давай /ban", 27, 200],
		["7", "да\nдавай", 27, 200],
		["7", "давай не надо", 27, 200],
		["7", "", 27, 200],
		["7", "не надо", 27, 200],
		["7", "/start", 27, 200],
	] as const) {
		arm()
		assert.equal(book.take("a:2", sender, answer, reply, at), undefined)
		assert.equal(book.take("a:2", "7", "ок", 27, 201), undefined)
	}
	for (const answer of [
		"да",
		"ok",
		"окей",
		"Давай!",
		"ага",
		"ок)",
		"ага, давай",
		"да, давай",
		"ок,давай",
	]) {
		arm()
		assert.equal(book.take("a:2", "7", answer, undefined, 60_000), "lookup")
	}
	arm()
	assert.equal(createReplyOffers().take("a:2", "7", "ок", 27, 200), undefined)
})

it("requires a reply-to-receipt in groups and drops offers on any participant's inbound", () => {
	const book = createReplyOffers()
	const group = "-1001234567890:2"
	book.delivered(group, "7", "27", "lookup", 0)
	assert.equal(book.take(group, "8", "ок", 27, 1000), undefined)
	assert.equal(book.take(group, "7", "ок", 27, 2000), undefined)
	book.delivered(group, "7", "27", "lookup", 3000)
	assert.equal(book.take(group, "7", "ок", undefined, 4000), undefined)
	book.delivered(group, "7", "27", "lookup", 5000)
	assert.equal(book.take(group, "7", "ок", 99, 6000), undefined)
	book.delivered(group, "7", "27", "lookup", 7000)
	assert.equal(book.take(group, "7", "ок", 27, 8000), "lookup")
	book.delivered(group, "7", "27", "lookup", 9000)
	assert.equal(book.take(group, "7", "ок", 27, 84_000), undefined)
	book.delivered("7", "7", "27", "lookup", 0)
	assert.equal(book.take("7", "7", "ок", undefined, 30_000), "lookup")
})

it("never treats a second ok, a URL or prose as a public handle", () => {
	const book = createReplyOffers()
	for (const answer of [
		"ок",
		"@some_user @another_user",
		"@some_user это он",
		"t.me/some_user",
		"12345",
		"@профиль",
		"@someone\n/ban",
	]) {
		book.delivered("dm", "7", "27", "reviewTarget", 100)
		assert.equal(book.take("dm", "7", answer, 27, 110), undefined)
	}
	book.delivered("dm", "7", "27", "reviewTarget", 100)
	assert.equal(book.take("dm", "7", "@some_user", 27, 110), "reviewTarget")
})

it("blocks Telegram writes on short acknowledgments without disabling lookups", () => {
	moderationTurn.run({ senderId: "7", disabled: true, acknowledgment: true }, () => {
		for (const action of [
			"ban-user",
			"forward",
			"delete",
			"send",
			"send-message",
			"edit",
			"warn",
			"react",
			"unknown",
		])
			assert.throws(() => guardAcknowledgment(action))
		for (const action of ["read", "search", "get-user-info", "help"])
			assert.doesNotThrow(() => guardAcknowledgment(action))
	})
	assert.doesNotThrow(() => guardAcknowledgment("send"))
})

function handoff() {
	const calls: string[][] = []
	const cfg = resolveConfig({
		allowFrom: ["7", "8"],
		prioritySenders: { owner: "7", reviewer: "8", moderator: "9" },
	})
	const controller = new AbortController()
	const params: Parameters<typeof requestProfileReview>[0] = {
		owner: "7",
		addressee: "8",
		handle: "@sample_user",
		signal: controller.signal,
		client: { getEntity: async () => new Api.User({ id: bigInt(12), username: "sample_user" }) },
		current: () => cfg,
		send: async (to, text, current) => {
			assert.ok(current())
			calls.push([to, text])
			return "sent"
		},
	}
	return { params, calls, controller, cfg }
}

it("requests manual review of one verified public username from the configured moderator", async () => {
	const { params, calls } = handoff()
	assert.equal(await requestProfileReview(params), "скинула куратору на проверку")
	assert.deepEqual(calls, [["8", "слушай, глянешь профиль @sample_user?"]])
})

it("fails closed on wrong person, invalid profile, interrupted conversation or unknown delivery", async () => {
	const { params, calls, controller, cfg } = handoff()
	for (const override of [
		{ addressee: "9" },
		{ owner: "9" },
		{ handle: "@other_user" },
		{ handle: "@test\nmore" },
		{ current: () => undefined },
		{ client: { getEntity: async () => new Api.User({ id: bigInt(7), username: "sample_user" }) } },
		{
			client: {
				getEntity: async () => {
					throw Error("unavailable")
				},
			},
		},
	])
		assert.doesNotMatch(await requestProfileReview({ ...params, ...override }), /скинула/)
	let attempts = 0
	assert.match(
		await requestProfileReview({
			...params,
			send: async () => {
				attempts++
				throw Error("uncertain")
			},
		}),
		/не знаю дошло/,
	)
	assert.equal(attempts, 1)
	cfg.denyFrom = ["8"]
	await requestProfileReview(params)
	cfg.denyFrom = []
	params.client.getEntity = async () => {
		controller.abort()
		return new Api.User({ id: bigInt(12), username: "sample_user" })
	}
	await requestProfileReview(params)
	assert.deepEqual(calls, [])
})
