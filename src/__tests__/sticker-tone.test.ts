import assert from "node:assert/strict"
import { it } from "node:test"
import type { PluginRuntime } from "openclaw/plugin-sdk/core"
import { chooseStickerTone } from "../sticker-tone.js"

const line = "мелкая зато с характером"
const signal = new AbortController().signal
function fake(text: string, other: Record<string, unknown> = {}) {
	const calls: Record<string, unknown>[] = []
	const runtime = {
		llm: {
			complete: async (params: Record<string, unknown>) => {
				calls.push(params)
				return {
					text,
					provider: "opencode-go",
					model: "deepseek-v4.1-flash",
					agentId: "userbot",
					execution: { mode: "direct-provider" },
					stopReason: "stop",
					usage: { totalTokens: 132 },
					...other,
				}
			},
		},
	} as unknown as PluginRuntime
	return { calls, runtime }
}

it("lets an understated joke carry a sticker without sending the conversation to the classifier", async () => {
	const { calls, runtime } = fake('{"mood":"play"}')
	let tokens = 0
	assert.equal(
		await chooseStickerTone(runtime, line, signal, (n) => {
			tokens += n
		}),
		"play",
	)
	assert.equal(tokens, 132)
	assert.deepEqual(calls[0].messages, [{ role: "user", content: JSON.stringify({ answer: line }) }])
	assert.equal(calls[0].tools, undefined)
	assert.equal(calls[0].maxTokens, 24)
})
it("only considers two-word answers in opted-in groups, still excluding practical replies", async () => {
	const { calls, runtime } = fake('{"mood":"play"}')
	assert.equal(await chooseStickerTone(runtime, "мелкая вредина", signal), undefined)
	for (const text of ["поняла задачу", "напомню завтра", "ок"])
		assert.equal(await chooseStickerTone(runtime, text, signal, undefined, true), undefined)
	assert.equal(await chooseStickerTone(runtime, "мелкая вредина", signal, undefined, true), "play")
	assert.equal(calls.length, 1)
})
it("reserves the embarrassment meme for Yuki's own mishap", async () => {
	const { runtime } = fake('{"mood":"oops"}')
	assert.equal(await chooseStickerTone(runtime, "вот это ты попался", signal), undefined)
	assert.equal(await chooseStickerTone(runtime, "я сама себя выдала", signal), "oops")
})

it("never guesses from invalid classification results or an unrelated model", async () => {
	for (const text of [
		'{"mood":"none"}',
		'{"mood":"love"}',
		'{"mood":"play","text":"spam"}',
		"play",
		"{}",
		"null",
	]) {
		assert.equal(await chooseStickerTone(fake(text).runtime, line, signal), undefined)
	}
	for (const patch of [
		{ stopReason: "length" },
		{ provider: "" },
		{ agentId: "main" },
		{ model: "" },
	]) {
		assert.equal(
			await chooseStickerTone(fake('{"mood":"play"}', patch).runtime, line, signal),
			undefined,
		)
	}
})
it("allows proper names and small digits while excluding credentials and practical replies", async () => {
	const { calls, runtime } = fake('{"mood":"laugh"}')
	assert.equal(await chooseStickerTone(runtime, "Юи реально красавчик", signal), "laugh")
	assert.equal(await chooseStickerTone(runtime, "Фрирен 2 раза подряд", signal), "laugh")
	assert.equal(calls.length, 2)
	for (const s of [
		"пароль для входа",
		"мой номер 12345",
		"передай привет Куратору",
		"скинь мне @anyone",
		"проверила профиль автора",
		"поставила на 14 часов",
	]) {
		assert.equal(await chooseStickerTone(runtime, s, signal), undefined)
	}
	await chooseStickerTone(runtime, line, AbortSignal.abort())
	assert.equal(calls.length, 2)
})
