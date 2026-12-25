import assert from "node:assert/strict"
import { it } from "node:test"

import { filterHistory } from "../history-filter.js"

const ctx = { agentId: "userbot", sessionKey: "agent:userbot:telegram-userbot:direct:7" }
const event = (messages: unknown[]) => ({
	runtime: "embedded",
	requestKind: "turn",
	payload: { messages },
})
const obsolete = "сама не смогу: расписания и проактивные отправки мне закрыты"
const reflection = { rejectedText: () => false }

it("filters obsolete claims and cancelled drafts in mixed text and reasoning content blocks", () => {
	const draft = "черновик который не ушёл"
	const messages = [
		{ role: "system", content: "правила" },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "рассуждение" },
				{ type: "text", text: obsolete },
			],
		},
		{
			role: "assistant",
			content: [
				{ type: "reasoning", reasoning: "ещё рассуждение" },
				{ type: "text", text: "обычный ответ" },
			],
		},
		{ role: "user", content: obsolete },
		{
			role: "assistant",
			content: [
				{ type: "text", text: draft },
				{ type: "thinking", thinking: draft },
			],
		},
		{ role: "assistant", content: [{ type: "tool_use", id: "1", name: "x" }] },
		{ role: "user", content: "проверь" },
		{ role: "assistant", content: obsolete },
	]
	const receipts = {
		rejected: (_scope: unknown, text: string) => (text === draft ? "cancelled" : undefined),
	}
	const out = filterHistory(
		event(messages),
		ctx,
		() => reflection,
		() => receipts as never,
	)
	assert.ok(out)
	const result = out.payload.messages
	assert.match(JSON.stringify(result[1]), /ошибочным/u)
	assert.equal(result[2], messages[2])
	assert.equal(result[3], messages[3])
	assert.match(JSON.stringify(result[4]), /Черновик отменён/u)
	assert.doesNotMatch(JSON.stringify(result[4]), /черновик который/u)
	assert.equal(result[5], messages[5])
	assert.equal(result[6], messages[6])
	assert.equal(result[7], messages[7])
	assert.equal(result[0], messages[0])
})
