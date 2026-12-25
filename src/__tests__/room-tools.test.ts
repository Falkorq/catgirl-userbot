import assert from "node:assert/strict"
import { it } from "node:test"
import { loadMcpToolCatalog, parseMcpToolParams } from "../mcp-tools.js"
import { isRoomActionAllowed, roomToolHelp } from "../room-tools.js"

const room = "-1001234567890"
const other = "-1001234567891"
type Args = Record<string, unknown>
const allowed = (action: string, params: Args, confirm?: boolean) =>
	isRoomActionAllowed({ action, params, confirm }, room)

it("accepts local reads and their actual MCP aliases and verifies the parsed destination", async () => {
	const catalog = await loadMcpToolCatalog({})
	const examples: Record<string, Args> = {
		"get-chat-info": { chatId: room },
		"get-my-role": { chat: room },
		"read-messages": { target: `group:${room}`, count: "15", offsetId: 1 },
		"search-messages": { channelId: room, q: "аниме", minDate: 10, maxDate: 100 },
		"get-replies": { chatId: Number(room), message_id: 73 },
		"get-reactions": { to: `telegram-userbot:${room}`, msgId: 28 },
		"get-poll-results": { peer: room, id: 1 },
		"get-message-link": { chat: room, messageId: 4, thread: true },
		"read-topic-messages": { chatId: room, threadId: 17, offsetId: 0 },
		"get-chat-members": { chatId: room, limit: 10 },
		"list-topics": { chatId: room },
		"get-admin-log": { chatId: room, limit: 4, q: "ban" },
	}
	for (const [name, params] of Object.entries(examples)) {
		assert.equal(allowed(name, params), true, name)
		assert.equal(allowed(`telegram-${name}`, params), true, name)
		const tool = catalog.get(`telegram-${name}`)
		assert.ok(tool, name)
		assert.equal(tool.annotations?.readOnlyHint, true, name)
		assert.equal(parseMcpToolParams(tool, params).chatId, room, name)
	}
})
it("keeps file downloads pinned to a positive message ID with no destination path", () => {
	assert.ok(allowed("download-file", { chatId: room, messageId: 17 }))
	assert.ok(allowed("download-file", { chat: `channel:${room}`, message_id: "23" }))
	assert.ok(isRoomActionAllowed({ action: "download-file", chatId: room, id: 8 }, room))
	for (const args of [
		{ messageId: 0 },
		{ messageId: 1.3 },
		{ messageId: -1 },
		{ messageId: 8, downloadPath: "private" },
		{ messageId: 4, target: other },
	]) {
		assert.equal(allowed("download-file", { chatId: room, ...args }), false)
	}
	assert.equal(allowed("download-media", { chatId: room, messageId: 2 }), false)
})
it("allows only a marker check for one specified room member, never a raw profile or contact lookup", () => {
	for (const userId of [3, "89", "@ad_author"])
		assert.ok(allowed("check-profile-marker", { chatId: room, userId }))
	for (const params of [
		{},
		{ userId: "@user" },
		{ chatId: room },
		{ chatId: room, userId: "" },
		{ chatId: room, userId: "+123456789" },
		{ chatId: room, userId: "@a.b" },
		{ chatId: room, userId: "me" },
		{ chatId: other, userId: "7" },
		{ chatId: room, userId: 8, includePhone: true },
	]) {
		assert.equal(allowed("check-profile-marker", params), false)
	}
	for (const action of [
		"get-profile",
		"get-profile-photo",
		"get-contact-requests",
		"get-contacts",
		"resolve-username",
	]) {
		assert.equal(allowed(action, { chatId: room, userId: "@member" }), false)
	}
})
it("keeps help confined to room actions, even with an extra name field", () => {
	assert.ok(isRoomActionAllowed({ action: "help" }, room))
	assert.ok(isRoomActionAllowed({ action: "help", name: "check-profile-marker" }, room))
	assert.ok(isRoomActionAllowed({ action: "help", name: "telegram-get-chat-info" }, room))
	assert.equal(isRoomActionAllowed({ action: "help", name: "get-profile" }, room), false)
	assert.equal(
		isRoomActionAllowed({ action: "read-messages", name: "forward-message", chatId: room }, room),
		false,
	)
	assert.match(roomToolHelp, /check-profile-marker.*chatId.*userId/u)
	assert.doesNotMatch(roomToolHelp, /get-profile|forward-message|search-global|send-message/u)
})
it("accepts existing warnings, restrictions, explicit deletions and a confirmed ban by username", () => {
	for (const action of [
		"warn",
		"warn-user",
		"telegram_warn_user",
		"clear-warn",
		"unwarn",
		"clear_warns",
	]) {
		assert.ok(allowed(action, { chat_id: room, user_id: "17", reason: "спам" }), action)
	}
	for (const action of ["mute-user", "timed-ban-user", "ban-user"]) {
		const params = { chatId: room, userId: "17", duration: "2h", reason: "спам" }
		assert.ok(allowed(action, params, true), action)
		assert.equal(allowed(action, params), false, action)
	}
	for (const action of ["kick-user", "unban-user", "unmute-user"]) {
		assert.equal(allowed(action, { chatId: room, userId: 17 }, true), true, action)
	}
	assert.ok(allowed("telegram-ban-user", { chatId: room, userId: "@ad_author" }, true))
	assert.ok(allowed("delete-message", { chatId: room, messageIds: [22, 23] }, true))
	assert.equal(allowed("delete-message", { chatId: room, messageIds: [22, 23] }), false)
	assert.equal(allowed("delete-message", { chatId: room, messageIds: [22, -23] }, true), false)
	assert.equal(
		allowed("delete-message", { chatId: room, messageIds: [22], message_id: 23 }, true),
		false,
	)
	assert.equal(
		allowed("delete-message", { chatId: room, messageIds: Array(11).fill(1) }, true),
		false,
	)
	assert.equal(allowed("ban-user", { chatId: room, userId: 17, targetUserId: "18" }, true), false)
	assert.equal(allowed("ban-user", { chatId: room, userId: 17, untilDate: 123 }, true), false)
	assert.equal(allowed("timed-ban-user", { chatId: room, userId: 17 }, true), false)
})
it("allows scoped @username targets for moderation and numeric strings in messageIds", () => {
	for (const action of [
		"warn",
		"clear-warn",
		"ban-user",
		"kick-user",
		"mute-user",
		"timed-ban-user",
		"unmute-user",
		"unban-user",
	]) {
		const params = {
			chatId: room,
			userId: "@spammer",
			...(action === "mute-user" || action === "timed-ban-user" ? { duration: "1h" } : {}),
		}
		const confirm = !["warn", "clear-warn"].includes(action)
		assert.equal(allowed(action, params, confirm), true, action)
	}
	for (const bad of ["@a", "@bad.user", "@spammer extra", "spammer", "user:@spammer"]) {
		assert.equal(
			allowed("mute-user", { chatId: room, userId: bad, duration: "1h" }, true),
			false,
			bad,
		)
	}
	assert.ok(allowed("delete-message", { chatId: room, messageIds: ["22", "23"] }, true))
	assert.ok(allowed("delete-message", { chatId: room, messageIds: "22" }, true))
	for (const ids of [["22", "-23"], ["22", "abc"], ["0"], [""], ["1.5"], ["22", 0]]) {
		assert.equal(
			allowed("delete-message", { chatId: room, messageIds: ids }, true),
			false,
			String(ids),
		)
	}
})

it("rejects ambiguous aliases and hidden extra destinations before parameter flattening", () => {
	assert.ok(
		isRoomActionAllowed(
			{ action: "read-messages", params: JSON.stringify({ chatId: room }) },
			room,
		),
	)
	for (const raw of [
		{ chatId: other, params: { chatId: room } },
		{ chatId: room, params: JSON.stringify({ chatId: other }) },
		{ params: { chatId: room, scope: { chatId: other } } },
		{ params: { chatId: room, args: { target: other } } },
		{ params: { chatId: room, params: { chatId: other } } },
		{ params: { chatId: room, accountId: "different" } },
		{ params: { chatId: room, action: "forward-message" } },
		{ params: { chatId: room, fromChatId: other, toChatId: room } },
		{ params: { chatId: room, to: other } },
		{ params: { chatId: room, chat_id: other } },
		{ params: `{"chatId":"${room}","__proto__":{"to":"${other}"}}` },
		{ params: "not-json" },
		{ params: "null" },
		{ params: [] },
		{ params: { chatId: room, limit: 2000 } },
		{ params: { chatId: room, count: 0 } },
	]) {
		assert.equal(
			isRoomActionAllowed({ action: "read-messages", ...raw }, room),
			false,
			JSON.stringify(raw),
		)
	}
})
it("requires the exact current group ID without positive aliases, DMs, display names or implicit scopes", () => {
	for (const chatId of [
		undefined,
		other,
		room.slice(4),
		room.slice(3),
		"me",
		"@channel",
		`${room}:thread:7`,
		`user:${room}`,
		`dm:${room}`,
		`group:group:${room}`,
		`telegram-userbot:group:${room}`,
		0,
		{},
		[room],
	]) {
		assert.equal(allowed("get-chat-info", { chatId }), false, String(chatId))
	}
	for (const scope of [
		"",
		"7",
		"@channel",
		"-0",
		"-01",
		`group:${room}`,
		"-12345678901234567890",
	]) {
		assert.equal(
			isRoomActionAllowed({ action: "read-messages", chatId: scope }, scope),
			false,
			scope,
		)
	}
})
it("denies relays, global search, arbitrary writes and unknown future MCP actions", async () => {
	const catalog = await loadMcpToolCatalog({})
	for (const action of [
		"forward-message",
		"search-global",
		"get-discussion-message",
		"get-unread-mentions",
		"send-message",
		"press-button",
		"search-chats",
		"set-admin",
		"get-invite-links",
		"set-chat-permissions",
		"send-file",
		"get-scheduled",
		"save-draft",
		"delete-topic",
		"send-paid-reaction",
		"get-message-read-participants",
	]) {
		assert.ok(catalog.has(`telegram-${action}`), action)
		assert.equal(allowed(action, { chatId: room }, true), false, action)
	}
	assert.equal(
		allowed("forward-message", { fromChatId: room, toChatId: room, messageIds: [42] }, true),
		false,
	)
	assert.equal(allowed("a-new-read-only-action", { chatId: room }), false)
	assert.equal(allowed("constructor", { chatId: room }), false)
})

it("accepts standard staff aliases while keeping conflicting or cross-chat aliases blocked", () => {
	assert.ok(allowed("kick-user", { chat_id: room, user_id: "17" }, true))
	assert.ok(allowed("unban-user", { chat_id: room, user: "17" }, true))
	assert.ok(allowed("delete-message", { chat_id: room, messageIds: [12] }, true))
	assert.ok(allowed("download-file", { peer: room, msgId: 17 }))
	// Conflicting duplicate aliases and foreign chats stay rejected
	assert.equal(allowed("kick-user", { chat_id: room, chatId: other, user_id: "17" }, true), false)
	assert.equal(allowed("download-file", { peer: other, msgId: 17 }), false)
})
