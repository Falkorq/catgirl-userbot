import assert from "node:assert/strict"
import { it } from "node:test"
import { countHelperCalls } from "../conversation-metrics.js"
import entry from "../index.js"
import { guardResearchTool, researchHint } from "../research-helper.js"

it("registers the guard on the actual full plugin entry", () => {
	const hooks = new Map<string, unknown>()
	entry.register({
		registrationMode: "full",
		runtime: {},
		registerChannel() {},
		registerTool() {},
		on: (name: string, fn: unknown) => hooks.set(name, fn),
	} as unknown as Parameters<typeof entry.register>[0])
	assert.equal(hooks.get("before_tool_call"), guardResearchTool)
})

const parent = { agentId: "userbot", sessionKey: "agent:userbot:telegram-userbot:direct:7" }
it("counts native and deferred parent requests without retaining arguments or claiming success", () => {
	assert.deepEqual(
		countHelperCalls([
			{ type: "toolCall", name: "sessions_spawn", arguments: { task: "private" } },
			{
				type: "toolCall",
				name: "dispatch_action",
				arguments: { id: "openclaw:core:sessions_spawn" },
			},
			{ type: "toolCall", name: "dispatch_action", arguments: { id: "sessions_yield" } },
			{ type: "toolCall", name: "web_search", arguments: { id: "sessions_yield" } },
			{ type: "text", text: "sessions_spawn" },
			null,
		]),
		{ spawnCalls: 2, yieldCalls: 1 },
	)
})
const group = { agentId: "userbot", sessionKey: "agent:userbot:telegram-userbot:group:-42" }
const child = { agentId: "userbot", sessionKey: "agent:userbot:subagent:unit-test" }
const job = { task: "Сравни даты релиза игры в двух официальных анонсах. Верни ссылки." }
const spawn = (params: Record<string, unknown>, ctx = parent) =>
	guardResearchTool({ toolName: "sessions_spawn", params }, ctx)
const dispatch = (id: string, args: Record<string, unknown>, ctx = parent) =>
	guardResearchTool({ toolName: "dispatch_action", params: { id, args } }, ctx)
const blocked = (r: ReturnType<typeof spawn>) => !!r && "block" in r && r.block
it("suggests public research for explicit, multi-source tasks without copying the request", () => {
	for (const text of [
		"юки, сравни цены на подписки",
		"юки, сверь дату выхода «Кошачьего рая» по двум источникам",
		'найди два анонса "Snowfall"',
		"сверь по нескольким источникам дату релиза",
		"можешь сравнить расписание по регионам?",
		"проверь эти два анонса",
		"сопоставь https://alpha.test/ и https://beta.test/",
	]) {
		const out = researchHint(text)
		assert.match(out ?? "", /sessions_spawn/u, text)
		assert.match(out ?? "", /sessions_yield/u)
		assert.ok(!out?.includes(text))
	}
	for (const text of ["узнай погоду", "найди дату выхода нового сезона"]) {
		const out = researchHint(text)
		assert.match(out ?? "", /sessions_spawn/u, text)
		assert.match(out ?? "", /sessions_yield/u)
		assert.ok(!out?.includes(text))
	}
	for (const text of [
		"мяу",
		"где ты",
		"а ты как",
		"что за мем",
		"сравни нас двоих",
		"сравни цены без помощников",
		"сравни два профиля",
		"юки, проверь несколько ссылок @name",
		"сравни две ссылки из лички",
		"проверь по источникам t.me/group",
		"проверь по источникам, кого забанить",
		"не надо проверять",
		"он говорит «проверь два источника»",
		"«проверь два источника»",
		"изучи фразу «проверь два источника»",
	])
		assert.equal(researchHint(text), undefined, text)
})
it("narrows a native and deferred Telegram helper to a private one-shot research assignment", () => {
	const v = spawn(job)
	assert.ok(v && "params" in v)
	assert.deepEqual(v.params, {
		...job,
		agentId: "userbot",
		context: "isolated",
		runtime: "subagent",
		mode: "run",
		cleanup: "delete",
		blind: true,
		completionTarget: "parent",
		runTimeoutSeconds: 90,
	})
	const nested = dispatch("openclaw:core:sessions_spawn", job, group)
	assert.ok(nested && "params" in nested)
	assert.deepEqual(nested.params.args, v.params)
	const capped = spawn({ ...job, runTimeoutSeconds: 500 })
	assert.ok(capped && "params" in capped)
	assert.equal(capped.params.runTimeoutSeconds, 120)
	assert.deepEqual(Object.keys(job), ["task"])
})
it("rejects cross-agent routing, incompatible runs, transcripts, attachments and identifiable tasks", () => {
	assert.ok(
		blocked(guardResearchTool({ toolName: "sessions_spawn", params: job }, { agentId: "userbot" })),
	)
	assert.ok(
		blocked(
			guardResearchTool(
				{ toolName: "dispatch_action", params: { id: "openclaw:core:sessions_spawn", args: job } },
				{ agentId: "userbot" },
			),
		),
	)
	for (const extra of [
		{ agentId: "main" },
		{ thread: true },
		{ visible: true },
		{ sandbox: "host" },
		{ blind: false },
		{ cleanup: "keep" },
		{ runtime: "acp" },
		{ context: "fork" },
		{ mode: "session" },
		{ user: "another" },
		{ collect: true },
		{ expectsCompletionMessage: false },
		{ attachments: [] },
		{ cwd: "elsewhere" },
		{ task: "прочти личку" },
		{ task: "проверь @someone" },
		{ task: "найди по телефону +7 999 123 45 67" },
		{ task: "https://site.test/?token=secret" },
		{ task: "посмотри t.me/hidden" },
		{ label: "@sender" },
		{ task: "" },
		{ task: "а".repeat(810) },
	]) {
		assert.ok(blocked(spawn({ ...job, ...extra })))
		assert.ok(blocked(dispatch("openclaw:core:sessions_spawn", { ...job, ...extra })))
	}
})
it("keeps helper tools read-only for public research even via the deferred tool dispatcher", () => {
	for (const toolName of [
		"message",
		"telegram_userbot",
		"browser",
		"exec",
		"write",
		"sessions_spawn",
		"read",
		"memory_search",
		"subagents",
		"gateway",
		"tools",
		"other",
	]) {
		assert.ok(blocked(guardResearchTool({ toolName, params: {} }, child)), toolName)
		assert.ok(blocked(dispatch(`openclaw:core:${toolName}`, {}, child)))
	}
	assert.ok(blocked(dispatch("openclaw:telegram-userbot:telegram_userbot", {}, child)))
	for (const toolName of ["web_search", "web_fetch"]) {
		assert.equal(
			guardResearchTool(
				{ toolName: "tool_describe", params: { id: `openclaw:core:${toolName}` } },
				child,
			),
			undefined,
		)
		assert.equal(
			guardResearchTool({ toolName: "tool_search", params: { query: toolName } }, child),
			undefined,
		)
		assert.equal(
			guardResearchTool(
				{ toolName, params: { query: "game update", url: "https://game.test/news" } },
				child,
			),
			undefined,
		)
		assert.equal(
			dispatch(
				`openclaw:core:${toolName}`,
				{ query: "game update", url: "https://game.test/news" },
				child,
			),
			undefined,
		)
	}
	assert.equal(
		guardResearchTool(
			{
				toolName: "tool_search",
				params: { queries: [{ query: "web_search" }, { query: "web_fetch" }] },
			},
			child,
		),
		undefined,
	)
	assert.ok(
		blocked(
			guardResearchTool(
				{ toolName: "tool_search", params: { query: "web_fetch", queries: [{ query: "exec" }] } },
				child,
			),
		),
	)
	assert.ok(
		blocked(
			guardResearchTool({ toolName: "tool_describe", params: { id: "openclaw:core:read" } }, child),
		),
	)
	assert.ok(blocked(dispatch("openclaw:core:web_search", { query: "@personalname" }, child)))
	assert.ok(blocked(dispatch("openclaw:core:web_fetch", { url: "https://t.me/private" }, child)))
	// Public YouTube/Wikipedia query/fragment URLs and numeric IDs are allowed
	assert.equal(
		guardResearchTool(
			{
				toolName: "web_fetch",
				params: { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ#info" },
			},
			child,
		),
		undefined,
	)
	assert.equal(
		guardResearchTool(
			{ toolName: "web_search", params: { query: "steam app 12345678 release date" } },
			child,
		),
		undefined,
	)
	// Secret query params, Telegram supergroup IDs and private IPs remain blocked
	for (const badUrl of [
		"https://site.test/?token=secret",
		"https://192.168.1.1/admin",
		"https://10.0.0.1/status",
		"https://169.254.169.254/latest/meta-data/",
		"http://user:pass@example.com/",
		"http://0x7f000001/",
		"http://2130706433/",
		"http://[::ffff:127.0.0.1]/",
		"file:///etc/passwd",
		"https://internal.local/health",
	]) {
		assert.ok(
			blocked(guardResearchTool({ toolName: "web_fetch", params: { url: badUrl } }, child)),
			badUrl,
		)
	}
	assert.ok(
		blocked(
			guardResearchTool({ toolName: "web_search", params: { query: "read MEMORY.md" } }, child),
		),
	)
	assert.ok(blocked(guardResearchTool({ toolName: "web_fetch", params: {} }, child)))
	assert.ok(
		blocked(
			guardResearchTool(
				{ toolName: "web_search", params: { query: "chat -1001234567890" } },
				child,
			),
		),
	)
})
it("leaves the main bot, other channels, normal tools and requester yield unchanged", () => {
	for (const sessionKey of [
		"agent:main:subagent:abc",
		"agent:main:telegram:direct:7",
		"agent:userbot:main",
		"agent:userbot:cron:task",
		"agent:other:telegram-userbot:direct:7",
	])
		assert.equal(
			guardResearchTool({ toolName: "sessions_spawn", params: job }, { sessionKey }),
			undefined,
		)
	for (const toolName of [
		"message",
		"telegram_userbot",
		"web_search",
		"sessions_yield",
		"tool_search",
	])
		assert.equal(guardResearchTool({ toolName, params: {} }, parent), undefined)
	assert.equal(
		guardResearchTool({ toolName: "sessions_spawn", params: job }, { ...parent, agentId: "main" }),
		undefined,
	)
})
