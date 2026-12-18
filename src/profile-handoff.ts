import { Api } from "telegram"
import type { AutonomousDeliveryResult } from "./autonomous-delivery.js"
import { isDmAllowed, type PluginConfig } from "./config.js"
import { raceWithAbort } from "./lifecycle.js"

type Request = {
	owner: string
	addressee: string
	handle: string
	client: { getEntity(handle: string): Promise<unknown> }
	signal: AbortSignal
	current: () => PluginConfig | undefined
	send: (to: string, text: string, allowed: () => boolean) => Promise<AutonomousDeliveryResult>
}

// Only an explicit public handle supplied by the owner in response to the plugin's
// question can enter this path. Recipient and text cannot be chosen by the model.
export async function requestProfileReview(p: Request): Promise<string> {
	const unavailable = "не получилось передать профиль куратору"
	const unknown = "не знаю дошло ли до куратора, второй раз не отправляю"
	const allowed = () => {
		const config = p.current()
		return (
			!!config &&
			!p.signal.aborted &&
			p.owner !== p.addressee &&
			config.prioritySenders?.owner === p.owner &&
			config.prioritySenders.reviewer === p.addressee &&
			isDmAllowed(config, p.owner) &&
			isDmAllowed(config, p.addressee) &&
			config.allowFrom.includes(p.addressee)
		)
	}
	if (!/^@[a-z][a-z\d_]{4,31}$/iu.test(p.handle) || !allowed()) return unavailable
	const entity = await raceWithAbort(
		p.client.getEntity(p.handle),
		AbortSignal.any([p.signal, AbortSignal.timeout(6000)]),
	).catch(() => undefined)
	if (
		!(entity instanceof Api.User) ||
		entity.self ||
		entity.deleted ||
		entity.min ||
		entity.username?.toLowerCase() !== p.handle.slice(1).toLowerCase() ||
		[p.owner, p.addressee].includes(String(entity.id))
	)
		return "не смогла проверить этот @ник, куратору ничего не отправляла"
	if (!allowed()) return unavailable
	try {
		const result = await p.send(p.addressee, `слушай, глянешь профиль ${p.handle}?`, allowed)
		return result === "sent"
			? "скинула куратору на проверку"
			: result === "unknown"
				? unknown
				: unavailable
	} catch {
		return unknown
	}
}
