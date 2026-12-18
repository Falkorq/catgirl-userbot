import assert from "node:assert/strict"
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, type TestContext } from "node:test"
import { pathToFileURL } from "node:url"
import type { OpenClawConfig } from "openclaw/plugin-sdk/core"
import { guardMediaPreflight } from "../media-preflight.js"

const room = { agentId: "userbot", sessionKey: "agent:userbot:telegram-userbot:group:-42" }
const send = (...media: string[]) => ({
	toolName: "message",
	params: { action: "send", attachments: media.map((media) => ({ type: "image", media })) },
})
async function fixture(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "userbot-preflight-"))
	const outside = await mkdtemp(join(tmpdir(), "userbot-preflight-other-"))
	t.after(() =>
		Promise.all([dir, outside].map((path) => rm(path, { recursive: true, force: true }))).then(
			() => {},
		),
	)
	const names = ["a.jpg", "b.jpg", "c.jpg"].map((name) => join(dir, name))
	const config = {
		tools: { fs: { workspaceOnly: true } },
		agents: { entries: { userbot: { workspace: dir } } },
		channels: {
			"telegram-userbot": {
				allowFrom: ["7"],
				groups: { "-42": { allowFrom: ["*"] } },
				maxOutboundMediaBytes: 1024,
			},
		},
	} as OpenClawConfig
	for (const path of names.slice(0, 2)) await writeFile(path, "image")
	return { config, dir, outside, names }
}

it("stops a missing third photo before the first delivery and allows the corrected batch once", async (t) => {
	const { config, names } = await fixture(t)
	const event = send(...names)
	const delivered: string[] = []
	const deliver = async () => {
		const result = await guardMediaPreflight(event, room, config)
		if (!result) delivered.push(...event.params.attachments.map((a) => a.media))
		return result
	}
	const result = await deliver()
	assert.equal(result?.block, true)
	assert.match(result?.blockReason ?? "", /№3 .*ничего не отправлено/u)
	assert.ok(!result?.blockReason.includes(names[2]))
	assert.deepEqual(delivered, [])
	await writeFile(names[2], "image")
	assert.equal(await deliver(), undefined)
	assert.deepEqual(delivered, names)
	assert.deepEqual(event, send(...names))
})

it("validates relative paths and file URLs in native and deferred calls in the same room", async (t) => {
	const { config, names } = await fixture(t)
	const ctx = { ...room, sessionKey: "agent:userbot:telegram-userbot:default:direct:7:thread:6" }
	const args = {
		action: "send",
		target: "user:7",
		attachments: [{ path: "a.jpg" }, { filePath: pathToFileURL(names[1]).href }],
	}
	const event = { toolName: "dispatch_action", params: { id: "openclaw:core:message", args } }
	assert.equal(await guardMediaPreflight(event, ctx, config), undefined)
	args.attachments[1].filePath = pathToFileURL(names[2]).href
	assert.equal((await guardMediaPreflight(event, ctx, config))?.block, true)
	const native = { toolName: "message", params: { action: "send", mediaUrls: ["a.jpg", names[2]] } }
	assert.equal((await guardMediaPreflight(native, room, config))?.block, true)
})

it("rejects unreadable, empty, oversize and out-of-scope files and directory links", async (t) => {
	const { config, dir, outside, names } = await fixture(t)
	const secret = join(outside, "other.jpg")
	await writeFile(secret, "other")
	const link = join(dir, "other")
	await symlink(outside, link, process.platform === "win32" ? "junction" : "dir")
	for (const path of [
		dir,
		secret,
		join(link, "other.jpg"),
		"../missing.jpg",
		"file://invalid.invalid/other.jpg",
	]) {
		const result = await guardMediaPreflight(send(names[0], path), room, config)
		assert.equal(result?.block, true)
		assert.ok(!result?.blockReason.includes("other.jpg"))
	}
	for (const size of [0, 1025]) {
		await writeFile(names[2], Buffer.alloc(size))
		assert.equal((await guardMediaPreflight(send(...names), room, config))?.block, true)
	}
})

it("leaves single files, remote URLs, unrelated tools, agents, channels and rooms alone", async (t) => {
	const { config, names } = await fixture(t)
	const event = send(...names)
	for (const ctx of [
		{ ...room, agentId: "main" },
		{ ...room, sessionKey: "agent:userbot:telegram:group:-42" },
		{ ...room, sessionKey: "agent:userbot:telegram-userbot:group:-43" },
		{ ...room, requester: { channel: "telegram" } },
		{},
	])
		assert.equal(await guardMediaPreflight(event, ctx, config), undefined)
	for (const patch of [
		{ action: "edit" },
		{ channel: "telegram" },
		{ target: "group:-43" },
		{ accountId: "another" },
		{ dryRun: true },
	])
		assert.equal(
			await guardMediaPreflight({ ...event, params: { ...event.params, ...patch } }, room, config),
			undefined,
		)
	assert.equal(await guardMediaPreflight({ ...event, toolName: "exec" }, room, config), undefined)
	assert.equal(await guardMediaPreflight(send(names[2]), room, config), undefined)
	assert.equal(
		await guardMediaPreflight(
			send("https://example.invalid/a.jpg", "http://example.invalid/b.jpg"),
			room,
			config,
		),
		undefined,
	)
	assert.equal(
		(await guardMediaPreflight(send("https://example.invalid/a.jpg", names[2]), room, config))
			?.block,
		true,
	)
})
