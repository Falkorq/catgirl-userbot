import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { pathToFileURL } from "node:url"
import type { OpenClawConfig } from "openclaw/plugin-sdk/core"
import entry from "../index.js"
import { moderationTurn } from "../moderation-turn.js"
import { guardRoomPrivacy, normalizeMessageReadParams } from "../room-privacy.js"

const channel = "telegram-userbot"
const base = "agent:userbot:telegram-userbot:"
const settings = { allowFrom: ["*"], moderation: true }
function config(workspace?: string) {
	return {
		agents: { entries: { userbot: { workspace } } },
		channels: {
			[channel]: {
				allowFrom: ["7", "8", "9"],
				prioritySenders: { owner: "7", reviewer: "8" },
				groups: { "-42": settings, "-43": settings, "-44": { ...settings, moderation: false } },
			},
		},
		commands: { allowFrom: { [channel]: ["7", "8"] } },
	} as OpenClawConfig
}
const cfg = config()
const room = {
	agentId: "userbot",
	sessionKey: `${base}group:-42`,
	requester: { senderId: "8", channel },
}
const owner = {
	agentId: "userbot",
	sessionKey: `${base}default:direct:7:thread:2`,
	requester: { senderId: "7", channel },
}
const cmd = (toolName: string, params: Record<string, unknown> = {}) => ({ toolName, params })
const nested = (id: string, args: Record<string, unknown> = {}) =>
	cmd("dispatch_action", { id: `openclaw:core:${id}`, args })
it("blocks global diaries including deferred tools and fails closed on mismatched owner identity", async () => {
	for (const ctx of [
		room,
		{ ...owner, sessionKey: `${base}group:-42` },
		{ ...owner, requester: room.requester },
		{ ...owner, requester: undefined },
		{ ...room, sessionKey: `${base}direct:8` },
		{ ...room, sessionKey: `${base}user:8` },
		{ ...owner, sessionKey: `${base}direct:7:thread:other` },
		{ ...owner, requester: { ...owner.requester, accountId: "other" } },
	]) {
		for (const tool of [
			"exec",
			"process",
			"read",
			"write",
			"apply_patch",
			"sessions_history",
			"sessions_list",
			"sessions_send",
			"browser",
			"subagents",
		]) {
			for (const e of [cmd(tool, { path: "MEMORY.md" }), nested(tool, { path: "MEMORY.md" })])
				assert.equal((await guardRoomPrivacy(e, ctx, cfg))?.block, true, tool)
		}
	}
	// Shared memory_search / memory_get stay blocked in mismatched/unverified rooms
	for (const badCtx of [
		{ ...owner, sessionKey: `${base}direct:8` },
		{ ...owner, requester: undefined },
		{ ...owner, requester: { ...owner.requester, accountId: "other" } },
	]) {
		assert.equal(
			(await guardRoomPrivacy(cmd("memory_search", { query: "лапка" }), badCtx, cfg))?.block,
			true,
		)
		assert.equal(
			(await guardRoomPrivacy(cmd("memory_get", { path: "MEMORY.md" }), badCtx, cfg))?.block,
			true,
		)
	}
	assert.equal(await guardRoomPrivacy(nested("exec"), owner, cfg), undefined)
	assert.equal(await guardRoomPrivacy(cmd("read", { path: "MEMORY.md" }), owner, cfg), undefined)
	for (const key of [
		"agent:main:telegram:group:-42",
		"agent:userbot:subagent:worker",
		"agent:userbot:main",
	])
		assert.equal(await guardRoomPrivacy(cmd("read"), { sessionKey: key }, cfg), undefined)
})
it("uses a live turn for missing routing metadata and rejects stale owner credentials", async () => {
	await moderationTurn.run(
		{ chatId: "-42", senderId: "8", accountId: "default", disabled: false },
		async () => {
			assert.equal((await guardRoomPrivacy(cmd("exec"), { agentId: "userbot" }, cfg))?.block, true)
			assert.equal((await guardRoomPrivacy(cmd("read"), owner, cfg))?.block, true)
			assert.equal(
				await guardRoomPrivacy(cmd("web_search"), { agentId: "userbot" }, cfg),
				undefined,
			)
		},
	)
	await moderationTurn.run({ senderId: "7", accountId: "default", disabled: false }, async () => {
		assert.equal(
			await guardRoomPrivacy(cmd("exec"), { ...owner, requester: undefined }, cfg),
			undefined,
		)
		assert.equal((await guardRoomPrivacy(cmd("exec"), { agentId: "userbot" }, cfg))?.block, true)
	})
})
it("keeps search, isolated helpers, stickers, reactions and history scoped to the room", async () => {
	for (const presence of ["online", "OFFLINE", " online "])
		assert.equal(
			(await guardRoomPrivacy(nested("message", { action: "set-presence", presence }), room, cfg))
				?.block,
			true,
		)
	assert.equal(
		await guardRoomPrivacy(cmd("message", { action: "set-presence", state: "typing" }), room, cfg),
		undefined,
	)
	for (const tool of [
		"telegram_userbot",
		"sessions_spawn",
		"sessions_yield",
		"web_fetch",
		"web_search",
		"tool_search",
	])
		assert.equal(await guardRoomPrivacy(nested(tool), room, cfg), undefined, tool)
	for (const action of ["read", "search", "react", "sticker", "send", "download-file"]) {
		const params = { action, target: "group:-42" }
		assert.equal(await guardRoomPrivacy(nested("message", params), room, cfg), undefined, action)
		for (const field of [
			"to",
			"target",
			"chatId",
			"channelId",
			"chat",
			"peer",
			"channel",
			"accountId",
			"targets",
			"fromChatId",
		])
			assert.equal(
				(await guardRoomPrivacy(nested("message", { ...params, [field]: "-43" }), room, cfg))
					?.block,
				true,
				field,
			)
	}
	for (const action of ["forward", "broadcast", "channel-list"])
		assert.equal((await guardRoomPrivacy(cmd("message", { action }), room, cfg))?.block, true)
	assert.equal(
		(await guardRoomPrivacy(cmd("session_status", { sessionKey: owner.sessionKey }), room, cfg))
			?.block,
		true,
	)
})
it("allows only the four skill documents and attachments from this conversation, including single-file delivery", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "yuki-privacy-"))
	t.after(() => rm(dir, { force: true, recursive: true }))
	const configHere = config(dir)
	const current = join(dir, ".yuki", "downloads", "-42")
	const other = join(dir, ".yuki", "downloads", "-43")
	const skill = join(dir, "skills", "yuki-review")
	for (const folder of [current, other, skill]) await mkdir(folder, { recursive: true })
	const file = join(current, "image.png"),
		foreign = join(other, "other.png"),
		secret = join(dir, "MEMORY.md"),
		guide = join(skill, "SKILL.md")
	for (const filename of [file, foreign, secret, guide]) await writeFile(filename, "mock")
	await symlink(other, join(current, "sub"), process.platform === "win32" ? "junction" : "dir")
	const call = (name: string, args: Record<string, unknown>) =>
		guardRoomPrivacy(nested(name, args), room, configHere)
	assert.equal(await call("read", { path: guide }), undefined)
	assert.equal(await call("read", { file_path: "skills/yuki-review/SKILL.md" }), undefined)
	assert.equal(await call("view_image", { path: file }), undefined)
	const text = join(current, "local.txt")
	await writeFile(text, "example")
	assert.equal(await call("read", { path: text }), undefined)
	const upload = (path: string) =>
		guardRoomPrivacy(
			cmd("dispatch_action", {
				id: "openclaw:telegram-userbot:telegram_userbot",
				args: { action: "send-album", params: JSON.stringify({ items: [{ filePath: path }] }) },
			}),
			room,
			configHere,
		)
	assert.equal(await upload(file), undefined)
	assert.equal((await upload(secret))?.block, true)
	assert.equal(await call("pdf", { pdfs: [pathToFileURL(file).href] }), undefined)
	assert.equal(
		await call("message", {
			action: "send",
			attachments: [{ media: file }],
			mediaUrls: ["https://example.org/pic.jpg"],
		}),
		undefined,
	)
	for (const path of [
		secret,
		foreign,
		pathToFileURL(secret).href,
		"MEMORY.md",
		join(current, "sub", "other.png"),
		"../memory/2026-12-17.md",
	]) {
		for (const args of [
			{ media: path },
			{ attachments: [{ media: file, filePath: path }] },
			{ mediaUrls: [path] },
			{ media_urls: [file, path] },
			{ file: path },
			{ attachment: { url: path } },
		])
			assert.equal((await call("message", { action: "send", ...args }))?.block, true, path)
		for (const tool of ["read", "view_image", "pdf"])
			assert.equal((await call(tool, { path }))?.block, true)
	}
})
it("registers the privacy guard and restores only a scoped staff surface via the real plugin entry", async () => {
	type Tool = {
		description: string
		execute: (
			id: string,
			input: Record<string, unknown>,
		) => Promise<{ details: Record<string, unknown>; content: { text: string }[] }>
	}
	type Factory = (ctx: Record<string, unknown>) => Tool | null
	let factory!: Factory
	const hooks: Array<
		(event: ReturnType<typeof cmd>, ctx: typeof room) => Promise<{ block?: boolean } | undefined>
	> = []
	entry.register({
		registrationMode: "full",
		config: cfg,
		runtime: {},
		registerChannel() {},
		registerTool: (fn: Factory) => {
			factory = fn
		},
		on: (name: string, fn: (typeof hooks)[number]) => {
			if (name === "before_tool_call") hooks.push(fn)
		},
	} as unknown as Parameters<typeof entry.register>[0])
	assert.equal((await hooks[0](nested("exec"), room))?.block, true)
	const ctx = {
		agentId: "userbot",
		sessionKey: `${base}default:group:-42:thread:2`,
		requesterSenderId: "8",
		messageChannel: channel,
		agentAccountId: "default",
		config: cfg,
		deliveryContext: { channel, to: "group:-42" },
	}
	const staff = factory(ctx)
	assert.ok(staff)
	assert.match(staff.description, /check-profile-marker/u)
	assert.equal((await staff.execute("help", { action: "help" })).details.action, "help")
	assert.match(
		(await staff.execute("help", { action: "help", name: "warn" })).content[0].text,
		/requires numeric chatId and userId/u,
	)
	for (const call of [
		{ action: "read-messages", chatId: "-43" },
		{ action: "get-contacts" },
		{ action: "search-global" },
		{ action: "get-profile", userId: "9" },
		{ action: "ban-user", params: { chatId: "-43", userId: "9" }, confirm: true },
	])
		await assert.rejects(staff.execute("bad", call), /current group/)
	const ordinary = factory({ ...ctx, requesterSenderId: "9" })
	assert.ok(ordinary)
	assert.match(ordinary.description, /triggering sender/u)
	moderationTurn.run(
		{ accountId: "default", chatId: "-42", senderId: "9", disabled: false },
		() => {
			assert.match(
				factory({ ...ctx, requesterSenderId: undefined })?.description ?? "",
				/triggering sender/u,
			)
			assert.equal(factory(ctx), null)
		},
	)
	moderationTurn.run(
		{ accountId: "default", chatId: "-42", senderId: "8", disabled: false },
		() => {
			assert.match(
				factory({ ...ctx, requesterSenderId: undefined })?.description ?? "",
				/check-profile-marker/u,
			)
			assert.equal(factory({ ...ctx, requesterSenderId: "9" }), null)
		},
	)
	for (const change of [
		{ requesterSenderId: undefined, senderIsOwner: true },
		{ nativeChannelId: "-43" },
		{ agentAccountId: "other" },
		{ messageChannel: "telegram" },
		{ deliveryContext: { channel, to: "group:-43" } },
		{ sessionKey: `${base}group:-99` },
	])
		assert.equal(factory({ ...ctx, ...change }), null)
	const inactive = factory({
		...ctx,
		sessionKey: `${base}group:-44`,
		deliveryContext: { channel, to: "group:-44" },
	})
	assert.ok(inactive)
	await assert.rejects(
		inactive.execute("ban", {
			action: "ban-user",
			params: { chatId: "-44", userId: "9" },
			confirm: true,
		}),
		/Moderation disabled/,
	)
})

it("normalizes targetless retrieval actions to exact current chatId and clears forbidden keys", () => {
	const direct = normalizeMessageReadParams(
		cmd("message", { action: "search", query: "привет", target: "group:-42", to: "-42" }),
		room,
	)
	assert.ok(direct)
	assert.equal(direct.params.chatId, "group:-42")
	assert.equal(direct.params.channel, channel)
	assert.equal(direct.params.target, undefined)
	assert.equal(direct.params.to, undefined)
	assert.equal(Object.hasOwn(direct.params, "target"), true)
	assert.equal(Object.hasOwn(direct.params, "to"), true)

	const wrapped = normalizeMessageReadParams(
		nested("message", { action: "download-file", messageId: "123", chat: "-42" }),
		room,
	)
	assert.ok(wrapped)
	const inner = wrapped.params.args as Record<string, unknown>
	assert.equal(inner.chatId, "group:-42")
	assert.equal(inner.channel, channel)

	// Direct message (user chat)
	const dm = normalizeMessageReadParams(cmd("message", { action: "search", query: "тест" }), owner)
	assert.equal(dm?.params.chatId, "user:7")

	// Cross-chat request must not be rewritten
	assert.equal(
		normalizeMessageReadParams(
			cmd("message", { action: "search", query: "чужой", chat: "-43" }),
			room,
		),
		undefined,
	)
	// Non-targetless action untouched
	assert.equal(
		normalizeMessageReadParams(cmd("message", { action: "read", target: "group:-42" }), room),
		undefined,
	)
})

it("allows skills_read only for the four whitelisted skills with no extra parameters", async () => {
	for (const name of ["yuki-media", "yuki-research", "yuki-review", "yuki-releases"]) {
		assert.equal(await guardRoomPrivacy(cmd("skills_read", { name }), room, cfg), undefined, name)
		assert.equal(
			await guardRoomPrivacy(nested("skills_read", { name }), room, cfg),
			undefined,
			`nested ${name}`,
		)
	}
	for (const bad of [
		{ name: "other-skill" },
		{ name: "../MEMORY.md" },
		{ name: "yuki-media", extra: true },
		{},
	]) {
		assert.equal(
			(await guardRoomPrivacy(nested("skills_read", bad), room, cfg))?.block,
			true,
			JSON.stringify(bad),
		)
	}
})

it("allows shared memory_search and memory_get strictly on MEMORY.md and memory/*.md", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "yuki-mem-"))
	t.after(() => rm(dir, { force: true, recursive: true }))
	const memCfg = config(dir)
	const memDir = join(dir, "memory")
	const semanticDir = join(memDir, "semantic")
	const dreamsDir = join(memDir, ".dreams")
	const dreamingDir = join(memDir, "dreaming")
	const outsideDir = join(dir, "outside")
	await mkdir(semanticDir, { recursive: true })
	await mkdir(dreamsDir, { recursive: true })
	await mkdir(dreamingDir, { recursive: true })
	await mkdir(outsideDir, { recursive: true })
	await writeFile(join(dir, "MEMORY.md"), "# Shared")
	await writeFile(join(dir, "SOUL.md"), "# Soul")
	await writeFile(join(outsideDir, "secret.md"), "outside")
	await writeFile(join(memDir, "2026-12-25.md"), "shared note")
	await writeFile(join(memDir, "notes.md"), "non-daily note")
	await writeFile(join(semanticDir, "facts.md"), "semantic note")
	await writeFile(join(dreamsDir, "secret.md"), "dream")
	await writeFile(join(dreamingDir, "secret.md"), "dreaming")
	await symlink(outsideDir, join(memDir, "sub"), process.platform === "win32" ? "junction" : "dir")

	const rewrittenSearch = await guardRoomPrivacy(
		cmd("memory_search", { query: "лапка" }),
		room,
		memCfg,
	)
	assert.ok(rewrittenSearch && "params" in rewrittenSearch)
	assert.deepEqual(rewrittenSearch.params.sources, ["memory"])
	assert.equal(
		await guardRoomPrivacy(
			nested("memory_search", { query: "лапка", sources: ["memory"] }),
			room,
			memCfg,
		),
		undefined,
	)
	assert.equal(
		(
			await guardRoomPrivacy(
				cmd("memory_search", { query: "лапка", sources: ["sessions"] }),
				room,
				memCfg,
			)
		)?.block,
		true,
	)
	assert.equal(
		(
			await guardRoomPrivacy(
				cmd("memory_search", { query: "лапка", sessionKey: owner.sessionKey }),
				room,
				memCfg,
			)
		)?.block,
		true,
	)
	assert.equal(
		await guardRoomPrivacy(cmd("memory_get", { path: "MEMORY.md" }), room, memCfg),
		undefined,
	)
	assert.equal(
		await guardRoomPrivacy(cmd("memory_get", { path: "memory/2026-12-25.md" }), room, memCfg),
		undefined,
	)
	assert.equal(
		await guardRoomPrivacy(cmd("memory_get", { path: "memory/semantic/facts.md" }), room, memCfg),
		undefined,
	)
	for (const badPath of [
		"SOUL.md",
		"USER.md",
		"AGENTS.md",
		"openclaw.json",
		".yuki/state.json",
		"memory/.dreams/secret.md",
		"memory/dreaming/secret.md",
		"memory/notes.md",
		"memory/sub/secret.md",
		"../MEMORY.md",
	]) {
		assert.equal(
			(await guardRoomPrivacy(cmd("memory_get", { path: badPath }), room, memCfg))?.block,
			true,
			badPath,
		)
	}
})

it("explains that shared semantic search is unavailable when memory.search.provider is none", async () => {
	const memCfg = {
		...config(),
		memory: { search: { provider: "none" } },
	} as OpenClawConfig
	for (const ctx of [room, owner]) {
		for (const event of [
			cmd("memory_search", { query: "лапка" }),
			nested("memory_search", { query: "лапка" }),
		]) {
			const result = await guardRoomPrivacy(event, ctx, memCfg)
			assert.equal(result?.block, true, JSON.stringify(ctx))
			const reason = result && "blockReason" in result ? result.blockReason : ""
			assert.match(reason, /ключевым словам|файл/iu)
			assert.match(reason, /не доказывает|не считай/iu)
			assert.doesNotMatch(reason, /семантический поиск работает/iu)
		}
	}
	const allowed = await guardRoomPrivacy(cmd("memory_search", { query: "лапка" }), room, config())
	assert.ok(allowed && "params" in allowed)
})
