import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { TelegramService } from "@overpod/mcp-telegram/service"

import {
	callMcpTool,
	describeMcpTool,
	listMcpTools,
	loadMcpToolCatalog,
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

	it("requires confirmation for destructive actions", async () => {
		const catalog = await loadCatalog()
		await assert.rejects(
			callMcpTool({ catalog, action: "delete-message", args: { chatId: "@test", messageId: 1 } }),
			/Ask the owner explicitly/,
		)
	})
})
