import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { declinesContinuity, type HobbyTopic, hobbyIntent, hobbyTopic } from "../continuity.js"
import { isQuestion } from "../questions.js"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const MAX_PLANS = 128
const MAX_DRAFTS = 16
const RETENTION = 7 * DAY

// Only these strings and enumerated topics can be used to compose a preview.
// Never interpolate the incoming message or claim an event actually happened.
const suggestions: Record<HobbyTopic, [string, string]> = {
	аниме: ["ну как тебе аниме", "а до аниме руки дошли"],
	кино: ["и как кино", "получилось глянуть кино?"],
	игры: ["ну и как игра", "получилось поиграть?"],
	манга: ["как тебе манга", "а до манги руки дошли"],
	книги: ["как там книжка", "удалось почитать?"],
	музыка: ["а какой трек больше зашел", "как там с музыкой"],
	рисование: ["а рисунок покажешь", "как там с рисунком"],
	программирование: ["ну как там код", "получилось покодить?"],
}

type Signal = "topic" | "return"

type Plan = {
	room: string
	thread: string
	topic: HobbyTopic
	opened: number
	personal: boolean
	ready?: { signal: Signal; at: number }
}

type Observation = {
	chatId: string
	senderId: string
	threadId?: string | number
	text: string
	isGroup: boolean
	addressed: boolean
	isContinuation?: boolean
	replyToOther?: boolean
	now?: Date
}

function fingerprint(...parts: string[]): string {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 20)
}

function daytime(now: Date): boolean {
	return now.getHours() >= 9 && now.getHours() < 22
}

function draft(room: string, topic: HobbyTopic, signal: Signal, at: number) {
	return {
		room,
		topic,
		signal,
		createdAt: new Date(at).toISOString(),
		reason:
			signal === "topic"
				? "Собеседник вернулся к теме своего плана после перерыва."
				: "Собеседник вернулся в ту же беседу, где делился планом с Юки.",
		text: suggestions[topic][signal === "topic" ? 0 : 1],
	}
}

type Draft = ReturnType<typeof draft>

async function loadDrafts(path: string): Promise<Draft[]> {
	try {
		const data = JSON.parse(await readFile(path, "utf8"))
		if (data?.version !== 1 || !Array.isArray(data.drafts)) return []
		const result: Draft[] = []
		for (const item of data.drafts.slice(-MAX_DRAFTS)) {
			const stamp = Date.parse(item?.createdAt)
			if (
				!Number.isFinite(stamp) ||
				typeof item?.room !== "string" ||
				!/^[a-f0-9]{20}$/.test(item.room)
			)
				continue
			if (item.signal !== "topic" && item.signal !== "return") continue
			if (typeof item.topic !== "string" || !Object.hasOwn(suggestions, item.topic)) continue
			result.push(draft(item.room, item.topic as HobbyTopic, item.signal, stamp))
		}
		return result
	} catch (error) {
		if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT")
			return []
		throw error
	}
}

async function saveDrafts(path: string, drafts: Draft[]): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 })
	const temp = `${path}.${randomUUID()}.tmp`
	try {
		await writeFile(temp, JSON.stringify({ version: 1, previewOnly: true, drafts }, null, 2), {
			mode: 0o600,
		})
		await rename(temp, path)
	} finally {
		await rm(temp, { force: true })
	}
}

export type InitiativePreview = ReturnType<typeof createInitiativePreview>

/** For admitted live group turns only. Plans are ephemeral. Drafts have no delivery address or sender. */
export function createInitiativePreview(options: { workspaceDir: string; accountId: string }) {
	const account = fingerprint(options.accountId)
	const path = join(options.workspaceDir, ".yuki", "initiative", `preview-${account}.json`)
	const plans = new Map<string, Plan>()
	let drafts: Draft[] | undefined
	let tail = Promise.resolve()

	function observe(input: Observation): void {
		if (!input.isGroup || !input.chatId || !input.senderId) return
		const now = input.now ?? new Date()
		const at = now.getTime()
		if (!Number.isFinite(at)) return
		const room = fingerprint(account, input.chatId)
		const thread = fingerprint(room, String(input.threadId ?? ""))
		const person = fingerprint(thread, input.senderId)
		const plan = plans.get(person)
		const text = input.text.trim()
		// If anyone speaks again in this thread, do not resurrect the previous opening.
		for (const item of plans.values()) {
			if (item.thread === thread && item.ready && item.ready.at <= at) item.ready = undefined
		}
		if (plan && at < plan.opened) return
		if (input.replyToOther) return
		if (declinesContinuity(text)) {
			plans.delete(person)
			return
		}
		if (!text || text.startsWith("/") || /https?:|@|[«»"\n]|^>/iu.test(text)) return
		const topic = hobbyTopic(text)
		const intent = hobbyIntent(text)
		if (intent === "completed" && (!topic || topic === plan?.topic)) {
			plans.delete(person)
			return
		}
		if (text.includes("?") || isQuestion(text)) return
		if (topic && intent === "planned") {
			plans.delete(person)
			plans.set(person, {
				room,
				thread,
				topic,
				opened: at,
				personal: input.addressed || !!input.isContinuation,
			})
			if (plans.size > MAX_PLANS) plans.delete(plans.keys().next().value!)
			return
		}
		if (!plan || !daytime(now) || at - plan.opened < 45 * MINUTE || at - plan.opened >= 3 * DAY)
			return
		if (topic === plan.topic) plan.ready = { signal: "topic", at }
		else if (
			plan.personal &&
			/^(?:всем привет|доброе утро|я (?:вернул(?:ся|ась)|снова тут)|ку всем)[!. )]*$/iu.test(text)
		)
			plan.ready = { signal: "return", at }
	}

	async function review(now: Date): Promise<Draft | undefined> {
		const at = now.getTime()
		if (!Number.isFinite(at)) return
		drafts ??= await loadDrafts(path)
		const retained = drafts.filter((item) => at - Date.parse(item.createdAt) < RETENTION)
		const limited = retained.some((item) => at - Date.parse(item.createdAt) < 6 * HOUR)
		let next: Draft | undefined
		let consumed: [string, Plan] | undefined
		for (const [person, plan] of plans) {
			if (at - plan.opened >= 3 * DAY) {
				plans.delete(person)
				continue
			}
			if (!plan.ready || at - plan.ready.at < 3 * MINUTE) continue
			if (at - plan.ready.at >= 20 * MINUTE || limited || !daytime(now) || next) {
				plan.ready = undefined
				continue
			}
			if (
				retained.some(
					(item) =>
						item.room === plan.room &&
						(item.topic === plan.topic || at - Date.parse(item.createdAt) < DAY),
				)
			) {
				plans.delete(person)
				continue
			}
			next = draft(plan.room, plan.topic, plan.ready.signal, at)
			consumed = [person, plan]
		}
		if (next || retained.length !== drafts.length) {
			if (next) retained.push(next)
			const bounded = retained.slice(-MAX_DRAFTS)
			await saveDrafts(path, bounded)
			drafts = bounded
			if (consumed && plans.get(consumed[0]) === consumed[1]) plans.delete(consumed[0])
		}
		return next
	}

	function tick(now: Date = new Date()): Promise<Draft | undefined> {
		const job = tail.then(() => review(now))
		tail = job.then(
			() => {},
			() => {},
		)
		return job
	}

	return { observe, tick, path }
}
