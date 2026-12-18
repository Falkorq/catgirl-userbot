import assert from "node:assert/strict"
import { it } from "node:test"
import type { OpenClawConfig } from "openclaw/plugin-sdk/core"
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing"
import { telegramUserbotPlugin } from "../index.js"

it("keeps the DM scope local to the matched binding in both directions", async () => {
	const channel = "telegram-userbot"
	const accountId = "default"
	const cfg: OpenClawConfig = {
		agents: { entries: { main: {}, userbot: {} } },
		bindings: [
			{ agentId: "main", match: { channel, accountId: "*" } },
			{
				agentId: "userbot",
				match: { channel, accountId },
				session: { dmScope: "per-channel-peer" },
			},
		],
	}
	const snapshot = structuredClone(cfg)
	const session = async (id: string, agentId: string, account = accountId) => {
		const kind = id.startsWith("-") ? "group" : "direct"
		const inbound = resolveAgentRoute({ cfg, channel, accountId: account, peer: { kind, id } })
		assert.equal(inbound.agentId, agentId)
		const outbound = await telegramUserbotPlugin.messaging!.resolveOutboundSessionRoute!({
			cfg,
			agentId,
			accountId: account,
			target: id,
		} as never)
		assert.equal(outbound?.sessionKey, inbound.sessionKey)
		assert.equal(outbound?.baseSessionKey, inbound.sessionKey)
		return inbound.sessionKey
	}
	assert.notEqual(await session("101", "userbot"), await session("102", "userbot"))
	assert.equal(await session("-42", "userbot"), "agent:userbot:telegram-userbot:group:-42")
	assert.equal(await session("101", "main", "other"), "agent:main:main")
	assert.deepEqual(cfg, snapshot)
})
