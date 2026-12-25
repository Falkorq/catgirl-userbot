import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { TelegramService } from "@overpod/mcp-telegram/service"

import {
	callMcpTool,
	describeMcpTool,
	listMcpTools,
	loadMcpToolCatalog,
	MCP_SAFE_WRITE_TOOLS,
	mcpToolRequiresConfirmation,
	normalizeMcpActionName,
	parseMcpToolParams,
} from "../mcp-tools.js"

async function loadCatalog() {
	const service = new TelegramService(0, "")
	return await loadMcpToolCatalog(service)
}

describe("mcp-telegram bridge", () => {
	it("loads the full MCP tool catalog", async () => {
		const catalog = await loadCatalog()
		assert.ok(catalog.size >= 150, `expected at least 150 tools, got ${catalog.size}`)
		for (const name of [
			"telegram-send-message",
			"telegram-read-messages",
			"telegram-search-global",
			"telegram-send-album",
			"telegram-create-poll",
			"telegram-send-story",
			"telegram-get-chat-members",
			"telegram-get-sticker-set",
			"telegram-save-draft",
			"telegram-forward-message",
		]) {
			assert.ok(catalog.has(name), name)
		}
	})

	it("normalizes action names", () => {
		assert.equal(normalizeMcpActionName("send-message"), "telegram-send-message")
		assert.equal(normalizeMcpActionName("telegram-send-message"), "telegram-send-message")
		assert.equal(normalizeMcpActionName("help"), "help")
	})

	it("describes tool parameters", async () => {
		const catalog = await loadCatalog()
		const tool = catalog.get("telegram-send-message")
		assert.ok(tool)
		const text = describeMcpTool(tool)
		assert.match(text, /chatId/)
		assert.match(text, /text/)
		assert.match(text, /Parameters:/)
	})

	it("validates required parameters", async () => {
		const catalog = await loadCatalog()
		const tool = catalog.get("telegram-send-message")
		assert.ok(tool)
		assert.throws(() => parseMcpToolParams(tool, {}), /chatId/)
		const parsed = parseMcpToolParams(tool, { chatId: "@test", text: "hello" })
		assert.equal(parsed.chatId, "@test")
		assert.equal(parsed.text, "hello")
	})

	it("accepts common aliases and coerces scalar types", async () => {
		const catalog = await loadCatalog()
		const send = catalog.get("telegram-send-message")
		const members = catalog.get("telegram-get-chat-members")
		const stickerSet = catalog.get("telegram-get-sticker-set")
		assert.ok(send && members && stickerSet)

		const sent = parseMcpToolParams(send, { chat: 123, message: "hi" })
		assert.equal(sent.chatId, "123")
		assert.equal(sent.text, "hi")

		const memberParams = parseMcpToolParams(members, { chat: "group:-1", count: "5" })
		assert.equal(memberParams.chatId, "-1")
		assert.equal(memberParams.limit, 5)

		const groupParams = parseMcpToolParams(members, {
			chatId: "group:-1009000000002",
			limit: 3,
		})
		assert.equal(groupParams.chatId, "-1009000000002")

		const stickerParams = parseMcpToolParams(stickerSet, { stickerSet: "HotCherry" })
		assert.equal(stickerParams.shortName, "HotCherry")
	})

	it("lists actions and blocks session-ending actions", async () => {
		const catalog = await loadCatalog()
		const listing = listMcpTools(catalog)
		assert.match(listing, /telegram-send-message/)
		await assert.rejects(callMcpTool({ catalog, action: "logout" }), /disabled in this integration/)
	})

	it("requires confirmation for every consequential write and defaults future tools to confirm", async () => {
		const catalog = await loadCatalog()
		const mustConfirm = [
			"telegram-delete-message",
			"telegram-update-profile",
			"telegram-set-profile-photo",
			"telegram-set-personal-channel",
			"telegram-create-invite-link",
			"telegram-edit-group",
			"telegram-toggle-anti-spam",
			"telegram-toggle-prehistory-hidden",
			"telegram-approve-join-request",
			"telegram-create-group",
			"telegram-join-chat",
			"telegram-invite-to-group",
			"telegram-create-topic",
			"telegram-edit-topic",
			"telegram-forward-message",
			"telegram-send-scheduled",
			"telegram-send-story",
			"telegram-set-chat-reactions",
			"telegram-unban-user",
			"telegram-ban-user",
			"telegram-kick-user",
			"telegram-send-paid-reaction",
		]
		for (const name of mustConfirm) {
			const tool = catalog.get(name)
			assert.ok(tool, name)
			assert.equal(MCP_SAFE_WRITE_TOOLS.has(name), false, name)
			assert.equal(mcpToolRequiresConfirmation(tool), true, name)
			await assert.rejects(callMcpTool({ catalog, action: name }), /confirm=true/, name)
		}
		for (const tool of catalog.values()) {
			const readOnly = tool.annotations?.readOnlyHint === true
			if (readOnly || MCP_SAFE_WRITE_TOOLS.has(tool.name)) continue
			assert.equal(mcpToolRequiresConfirmation(tool), true, tool.name)
		}
		for (const name of [
			"telegram-read-messages",
			"telegram-send-message",
			"telegram-send-reaction",
		]) {
			const tool = catalog.get(name)
			assert.ok(tool, name)
			assert.equal(mcpToolRequiresConfirmation(tool), false, name)
		}
	})

	it("gates unknown future write tools and keeps confirmed benign sends working", async () => {
		const calls: string[] = []
		const catalog = new Map([
			[
				"telegram-future-write",
				{
					name: "telegram-future-write",
					description: "future",
					inputSchema: {},
					annotations: {},
					handler: async () => {
						calls.push("future")
						return { content: [{ type: "text", text: "ok" }] }
					},
				},
			],
			[
				"telegram-send-message",
				{
					name: "telegram-send-message",
					description: "send",
					inputSchema: {},
					annotations: {},
					handler: async () => {
						calls.push("send")
						return { content: [{ type: "text", text: "sent" }] }
					},
				},
			],
		])
		await assert.rejects(callMcpTool({ catalog, action: "future-write" }), /confirm=true/)
		assert.deepEqual(calls, [])
		const sent = await callMcpTool({ catalog, action: "send-message" })
		assert.equal(sent.content[0]?.type, "text")
		const done = await callMcpTool({ catalog, action: "future-write", confirm: true })
		assert.equal(done.content[0]?.type, "text")
		assert.deepEqual(calls, ["send", "future"])
	})

	it("coerces numeric strings inside array fields", async () => {
		const catalog = await loadCatalog()
		const tool = catalog.get("telegram-delete-message")
		assert.ok(tool)
		const params = parseMcpToolParams(tool, {
			chatId: "@test",
			messageIds: ["123", "124"],
		})
		assert.deepEqual(params.messageIds, [123, 124])
		const single = parseMcpToolParams(tool, { chatId: "@test", messageIds: "125" })
		assert.deepEqual(single.messageIds, [125])
	})
})
