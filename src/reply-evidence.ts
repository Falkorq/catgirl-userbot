import { createHash } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

type Scope = { chatId: string; threadId?: number }
type Miss = "cancelled" | "unconfirmed" | "partial"
type Entry = { room: string; digest: string; at: number; reason: Miss }
const hash = (v: string) => createHash("sha256").update(v).digest("hex").slice(0, 32)
const ttl = 24 * 3600_000
const validKey = /^[a-f0-9]{32}$/u

// One account per instance. Keep no draft, speaker name or Telegram ID on disk.
// Records only affect projection into the next prompt. They are never a retry queue.
export function createReplyEvidence(accountId: string, now = Date.now) {
	const key = (s: Scope) => hash(JSON.stringify([accountId, s.chatId, s.threadId ?? 0]))
	const digest = (room: string, s: string) => hash(room + s.replace(/\s+/gu, " ").trim())
	let entries: Entry[] = []
	let persist: (items: Entry[]) => void = () => {}
	let tail = Promise.resolve()
	function prune() {
		const t = now()
		entries = entries.filter((i) => i.at <= t && t - i.at < ttl).slice(-192)
	}
	function update() {
		prune()
		persist([...entries])
	}
	async function open(workspace: string, onError: () => void) {
		const dir = join(workspace, ".yuki", "telegram")
		const file = join(dir, `undelivered-${hash(accountId)}.json`)
		try {
			const stored = JSON.parse(await readFile(file, "utf8"))
			if (!Array.isArray(stored)) throw Error("Invalid receipt log")
			entries = stored.filter(
				(e) =>
					e &&
					validKey.test(e.room) &&
					validKey.test(e.digest) &&
					Number.isSafeInteger(e.at) &&
					["cancelled", "unconfirmed", "partial"].includes(e.reason),
			)
			prune()
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") onError()
		}
		persist = (items) => {
			tail = tail
				.then(async () => {
					await mkdir(dir, { recursive: true, mode: 0o700 })
					await writeFile(`${file}.tmp`, JSON.stringify(items), { mode: 0o600 })
					await rename(`${file}.tmp`, file)
				})
				.catch(onError)
		}
		if (!entries.length) return
		update()
	}
	function remember(s: Scope, text: string, reason?: Miss) {
		if (!text.trim()) return
		const room = key(s),
			d = digest(room, text)
		if (!reason && !entries.some((i) => i.digest === d)) return
		entries = entries.filter((i) => i.digest !== d)
		if (reason) entries.push({ room, digest: d, at: now(), reason })
		update()
	}
	function rejected(s: Scope, text: string) {
		const d = digest(key(s), text)
		const t = now()
		return entries.findLast((i) => i.digest === d && i.at <= t && t - i.at < ttl)?.reason
	}
	function hint(s: Scope) {
		const room = key(s),
			t = now()
		const e = entries.findLast((i) => i.room === room && i.at <= t && t - i.at < 100_000)
		if (!e) return
		return e.reason === "partial"
			? "Из недавнего ответа доставлена лишь часть. Сверяйся с видимыми сообщениями Telegram."
			: e.reason === "cancelled"
				? "Недавний черновик был отменён до отправки. Собеседники видели только доставленные реплики Юки в Telegram."
				: "Доставка одного из недавних ответов не подтверждена. Сверяйся с видимой перепиской."
	}
	return { open, remember, rejected, hint, flush: () => tail }
}
export type ReplyEvidence = ReturnType<typeof createReplyEvidence>
