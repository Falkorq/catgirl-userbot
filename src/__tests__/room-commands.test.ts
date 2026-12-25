import assert from "node:assert/strict"
import { it } from "node:test"
import {
	ignoreRoomCommand,
	isBlockedOpenClawCommand,
	isWarnFormattingRequest,
} from "../room-commands.js"

const policy = { silentSelfWarn: true, ignoredBotCommands: ["shazam"] }
const identity = { selfId: "99", selfUsername: "Test_Yuki" }
const ownReply = { replySenderId: "99", replyMessageId: 50, replyOut: true }
const otherReply = { replySenderId: "42", replyMessageId: 51, replyOut: false }
const ignore = (text: string, extra: Partial<Parameters<typeof ignoreRoomCommand>[0]> = {}) =>
	ignoreRoomCommand({ policy, ...identity, text, ...extra })

it("silences a warning targeting Yuki by verified reply, ID or username, including a direct command", () => {
	for (const text of ["/warn невыполнение прав модерации", " /WARN", "/warn@test_yuki причина"]) {
		assert.ok(ignore(text, ownReply), text)
		assert.ok(!ignore(text, otherReply), text)
	}
	for (const text of ["/warn @TEST_YUKI причина", "/warn 99", "/warn@test_yuki 99 причина"]) {
		assert.ok(ignore(text), text)
		assert.ok(ignore(text, otherReply), text)
	}
	assert.ok(ignore("/warn @test_yuki", { selfUsername: "@Test_Yuki" }))
	assert.ok(ignore("/warn причина", { replyOut: true }))
	assert.ok(ignore("/warn причина", { replySenderId: "99" }))
})

it("preserves explicit third-party targets and ambiguous requests even in a reply to Yuki", () => {
	for (const text of [
		"/warn @other_user причина",
		"/warn 42 причина",
		"/warn@test_yuki @other_user",
		"/warn @test_yuki_extra",
		"/warn 990",
		"/warn @other_user @test_yuki",
		"/warn @",
		"/warn 0",
		"/dwarn причина",
		"/unwarn 99",
		"/ban 99",
	])
		assert.ok(!ignore(text, ownReply), text)
	assert.ok(!ignore("/warn", { ...otherReply, replyOut: true }))
	assert.ok(!ignore("/warn", { replySenderId: "-10042", replyOut: true }))
})

it("does not infer an identity from a name, quote, unrelated command or missing profile", () => {
	for (const text of [
		"юки /warn 99",
		"> /warn 99",
		"/warn Юки",
		"/warn@other_bot 99",
		"/warning 99",
		"/warn",
	])
		assert.ok(!ignore(text), text)
	assert.ok(!ignore("/warn @test_yuki", { selfUsername: undefined, ...ownReply }))
	assert.ok(!ignore("/warn 99", { selfId: undefined, ...ownReply }))
	assert.ok(!ignore("/warn", { selfId: undefined, replySenderId: "99" }))
})

it("keeps a configured third-party command out of chat without swallowing explicitly addressed requests", () => {
	for (const text of ["/shazam", "  /sHaZaM song name", "/shazam\ntrack"])
		assert.ok(ignore(text), text)
	for (const text of [
		"/shazam@test_yuki song",
		"/shazam2",
		"/shazam!",
		"как работает /shazam",
		"/help",
	])
		assert.ok(!ignore(text), text)
	assert.ok(ignore("/shazam track", { policy: { ignoredBotCommands: ["SHAZAM"] } }))
	assert.ok(ignore("/status", { policy: { ignoredBotCommands: [] } }))
	assert.ok(ignore("/audio https://youtu.be/x", { policy: { ignoredBotCommands: [] } }))
})

it("requires independent per-room opt-ins and never suppresses moderation by command list", () => {
	for (const local of [undefined, {}, { silentSelfWarn: false, ignoredBotCommands: [] }]) {
		assert.ok(!ignore("/warn", { ...ownReply, policy: local }))
		assert.ok(!ignore("/shazam", { policy: local }))
	}
	assert.ok(!ignore("/shazam", { policy: { silentSelfWarn: true } }))
	for (const text of ["/ban", "/warn", "/mute", "/history", "/d"]) {
		assert.ok(!ignore(text, { ...ownReply, policy: { ignoredBotCommands: [text.slice(1)] } }), text)
	}
})

it("recognizes edits of a previous warning without treating the editor as a new target", () => {
	for (const parent of [
		"варн за оскорбление, правило 2",
		"варн\nпричина: оскорбление",
		"варн 1/3",
	]) {
		for (const text of [
			"Причину с новой строки, давай заново",
			"напиши причину ниже",
			"поправь формат",
			"давай заново",
		])
			assert.ok(isWarnFormattingRequest(text, parent), text)
		for (const text of [
			"варн @other_user",
			"новый варн ему",
			"/warn причина с новой строки",
			"давай еще один варн",
			"почему варн?",
		])
			assert.equal(isWarnFormattingRequest(text, parent), false, text)
	}
	for (const parent of [undefined, "варны в чате", "я прочитала", "какую причину указать?"])
		assert.equal(isWarnFormattingRequest("поправь формат", parent), false)
})

it("blocks OpenClaw internal slash commands in all groups and non-owner DMs", () => {
	for (const text of ["/status", "/config", "/model", "/status@test_yuki", "/DEBUG"]) {
		assert.equal(
			isBlockedOpenClawCommand({
				text,
				isGroup: true,
				isOwner: true,
				selfUsername: "Test_Yuki",
			}),
			true,
			`group owner ${text}`,
		)
		assert.equal(
			isBlockedOpenClawCommand({
				text,
				isGroup: false,
				isOwner: false,
				selfUsername: "Test_Yuki",
			}),
			true,
			`dm guest ${text}`,
		)
		assert.equal(
			isBlockedOpenClawCommand({
				text,
				isGroup: false,
				isOwner: true,
				selfUsername: "Test_Yuki",
			}),
			false,
			`dm owner ${text}`,
		)
	}
	for (const text of ["/warn 123", "/ban 123", "/mute 123 1h", "/who", "/history"]) {
		assert.equal(
			isBlockedOpenClawCommand({
				text,
				isGroup: true,
				isOwner: false,
				selfUsername: "Test_Yuki",
			}),
			false,
			`moderation ${text}`,
		)
	}
	assert.equal(
		isBlockedOpenClawCommand({
			text: "/status@other_bot",
			isGroup: true,
			isOwner: false,
			selfUsername: "Test_Yuki",
		}),
		false,
	)
})
