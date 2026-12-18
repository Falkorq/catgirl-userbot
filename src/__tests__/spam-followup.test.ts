import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import { Api } from "telegram"
import { cleanupReport, createCleanupOrders, isCleanupOrder } from "../spam-followup.js"

const room = "-1001234567890",
	sec = 1797440000
function msg(id: number, sender: number, message: string, extra = {}) {
	return new Api.Message({
		id,
		date: sec,
		peerId: new Api.PeerChannel({ channelId: bigInt(room.slice(4)) }),
		fromId: new Api.PeerUser({ userId: bigInt(sender) }),
		message,
		...extra,
	})
}
it("treats only an exact imperative as an order, never a quote or an acknowledgment", () => {
	for (const text of [
		"удаляй",
		"юки, удали спам",
		"Юки убери эту рекламу!",
		"снеси объявления",
		"пожалуйста, удали",
	])
		assert.ok(isCleanupOrder(text), text)
	for (const text of [
		"ок",
		"удаляй?",
		"не удаляй",
		"«удаляй»",
		"юки если что удаляй",
		"удаляй его и бань",
		"удали всё",
		"удаляй\nспам",
		"удали @user",
		"удали 101",
		"скажи удаляй",
		"/d",
	])
		assert.equal(isCleanupOrder(text), false, text)
})
it("binds a follow-up to the same speaker and room, a real delivered call and exactly one subsequent order", () => {
	for (const mode of [
		"ok",
		"no-receipt",
		"intervening",
		"other-staff",
		"wrong-room",
		"late",
		"forged",
		"wrong-id",
		"not-staff",
		"out-of-order",
		"too-new",
		"stale",
	]) {
		let now = sec * 1000
		const tracker = createCleanupOrders(() => now)
		tracker.arrive(room, "17", msg(90, 17, "реклама"), false)
		tracker.arrive(room, "7", msg(91, 7, "юки"), true)
		if (mode !== "no-receipt")
			tracker.delivered(
				mode === "wrong-room" ? "-100123" : room,
				"7",
				mode === "wrong-id" ? 88 : 91,
				mode === "forged" ? "noop" : "92",
			)
		if (mode === "intervening") tracker.arrive(room, "8", msg(93, 8, "ага"), true)
		if (mode === "late") now += 45000
		const by = mode === "other-staff" ? 8 : 7
		const m = msg(mode === "out-of-order" ? 92 : 94, by, "удаляй", {
			date: now / 1000 + (mode === "too-new" ? 46 : mode === "stale" ? -46 : 0),
		})
		tracker.arrive(room, String(by), m, mode !== "not-staff")
		const selected = tracker.take(m)
		assert.equal(!!selected, mode === "ok", mode)
		if (selected) {
			assert.equal(selected.anchor, 90)
			assert.equal(selected.before, 91)
			assert.equal(tracker.take(m), undefined)
			assert.equal(selected.current(), true)
			tracker.arrive(room, "7", msg(95, 7, "отмена"), true)
			assert.equal(selected.current(), false)
		}
	}
})
it("keeps forwarded, edited, anonymous, media and quoted messages out of staff commands", () => {
	for (const patch of [
		{ out: true },
		{ editDate: sec },
		{ post: true },
		{ groupedId: bigInt.one },
		{ fromId: new Api.PeerUser({ userId: bigInt(11) }) },
		{ peerId: new Api.PeerChannel({ channelId: bigInt(111) }) },
		{ viaBotId: bigInt(77) },
		{ media: new Api.MessageMediaEmpty() },
		{ replyTo: new Api.MessageReplyHeader({ replyToMsgId: 98 }) },
		{ fwdFrom: new Api.MessageFwdHeader({ date: sec }) },
		{ entities: [new Api.MessageEntityBold({ offset: 0, length: 4 })] },
	]) {
		const tracker = createCleanupOrders(() => sec * 1000)
		tracker.arrive(room, "17", msg(90, 17, "объявление"), false)
		const command = msg(99, 7, "юки, удали спам", patch)
		tracker.arrive(room, "7", command, true)
		assert.equal(tracker.take(command), undefined)
	}
})
it("requires a fresh anchor even for an explicit address and reports only confirmed removals", () => {
	let now = sec * 1000
	const tracker = createCleanupOrders(() => now)
	const first = msg(90, 7, "юки удаляй")
	tracker.arrive(room, "7", first, true)
	assert.equal(tracker.take(first), undefined)
	tracker.arrive(room, "17", msg(93, 17, "объявление"), false)
	const direct = msg(94, 7, "юки удали спам")
	tracker.arrive(room, "7", direct, true)
	const order = tracker.take(direct)!
	assert.equal(order.anchor, 93)
	assert.equal(order.before, 94)
	now += 45000
	assert.equal(order.current(), false)
	assert.match(cleanupReport(3, 3, true), /уже убрала все 3 объявления/u)
	assert.match(cleanupReport(2, 3, false), /2 из 3/u)
	assert.match(cleanupReport(0, 3, false), /не смогла подтвердить/u)
})
