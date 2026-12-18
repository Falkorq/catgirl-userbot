import { Api } from "telegram"

const direct = /^(?:юки|yuki)[ ,!]+/iu
const order =
	/^(?:пожалуйста[, ]+)?(?:удали|удаляй|убери|снеси)(?: (?:этот спам|спам|эту рекламу|рекламу|эти объявления|объявления))?(?:[, ]+пожалуйста)?[!.]*$/iu
const call = /^(?:юки|yuki)[!?. ]*$/iu
const cancel =
	/^(?:юки[ ,!]+)?(?:не надо|стоп|отмен[аи]|не удаляй|погоди|подожди|не трогай)[.! ]*$/iu

export function isCleanupOrder(text: string) {
	const line = text.trim()
	return !/[\r\n]/u.test(line) && order.test(line.replace(direct, ""))
}

function original(m: Api.Message, chatId: string, sender: string) {
	return (
		m instanceof Api.Message &&
		m.peerId instanceof Api.PeerChannel &&
		`-100${m.peerId.channelId}` === chatId &&
		m.fromId instanceof Api.PeerUser &&
		String(m.fromId.userId) === sender &&
		String(m.senderId) === sender &&
		(!m.sender ||
			(m.sender instanceof Api.User && !m.sender.bot && String(m.sender.id) === sender)) &&
		!m.out &&
		!m.post &&
		!m.groupedId &&
		!m.replyTo &&
		!m.editDate &&
		!m.fwdFrom &&
		!m.media &&
		!m.viaBotId &&
		!m.entities?.length &&
		Number.isSafeInteger(m.id) &&
		m.id > 0
	)
}

export type CleanupOrder = { before: number; anchor?: number; current: () => boolean }

// A bare imperative can refer only to the repeated ad immediately preceding a
// short call to Yuki. A reply receipt, not a model draft, opens this window.
export function createCleanupOrders(now = Date.now) {
	type Call = { id: number; sender: string; at: number; previous?: number; receipt?: number }
	const calls = new Map<string, Call>()
	const latest = new Map<string, number>()
	const active = new Map<string, { id: number; at: number }>()
	const orders = new WeakMap<Api.Message, CleanupOrder>()
	function arrive(room: string, sender: string, m: Api.Message, staff: boolean) {
		const at = now(),
			previous = latest.get(room)
		if (previous !== undefined && previous >= m.id) return
		latest.set(room, m.id)
		const pending = calls.get(room)
		calls.delete(room)
		if (
			!staff ||
			!original(m, room, sender) ||
			!Number.isSafeInteger(m.date) ||
			Math.abs(at - m.date * 1000) > 45_000
		)
			return
		const text = m.message?.trim() ?? "",
			key = `${room}:${sender}`
		if (cancel.test(text)) {
			active.delete(key)
			return
		}
		if (call.test(text)) {
			calls.set(room, { id: m.id, sender, at, previous })
			return
		}
		if (!isCleanupOrder(text)) return
		const follow =
			pending?.sender === sender &&
			pending.id === previous &&
			!!pending.receipt &&
			pending.receipt < m.id &&
			at >= pending.at &&
			at - pending.at < 45_000
		if (!follow && !direct.test(text)) return
		const anchor = follow ? pending.previous : previous
		if (!anchor) return
		const ticket = { id: m.id, at }
		active.set(key, ticket)
		orders.set(m, {
			before: follow ? pending.id : m.id,
			anchor,
			current: () => active.get(key) === ticket && now() >= at && now() - at < 45_000,
		})
	}
	function delivered(room: string, sender: string, id: number, receipt: string) {
		const p = calls.get(room)
		const n = Number(receipt)
		if (
			p?.sender === sender &&
			p.id === id &&
			Number.isSafeInteger(n) &&
			n > id &&
			now() - p.at < 45_000
		)
			p.receipt = n
	}
	function take(m: Api.Message) {
		const ticket = orders.get(m)
		orders.delete(m)
		return ticket?.current() ? ticket : undefined
	}
	return { arrive, delivered, take }
}
export function cleanupReport(confirmed: number, total: number, previouslyDone: boolean) {
	if (!confirmed) return "не смогла подтвердить удаление, покажи сообщение реплаем"
	if (confirmed < total) return `убрала ${confirmed} из ${total}, остальные не смогла подтвердить`
	const noun = total >= 2 && total <= 4 ? "объявления" : "объявлений"
	return `${previouslyDone ? "уже " : ""}убрала все ${total} ${noun}`
}
