import type {
	ChannelInboundMediaInput,
	InboundMediaFacts,
} from "openclaw/plugin-sdk/channel-inbound"
import type { PluginRuntime } from "openclaw/plugin-sdk/core"
import { Api, type TelegramClient, utils } from "telegram"
import { animationFrame, maxAnimationBytes } from "./animation-frame.js"
import { localReplyId, replySource } from "./inbound-turns.js"
import { extractInboundMedia } from "./media.js"
import { checkedDrawing } from "./sticker-signatures.js"

const maxImageBytes = 1024 * 1024
const maxSide = 1024

type StickerImage = {
	data: Buffer
	contentType: "image/webp" | "image/jpeg" | "image/png"
	fileName: string
}

function suitableThumbnail(document: Api.Document, limit: number) {
	let best: Api.PhotoSize | Api.PhotoCachedSize | undefined
	for (const s of document.thumbs ?? []) {
		// Path-only outlines and tiny stripped previews cannot convey an expression.
		// GramJS falls back to the original document for some unsupported size types.
		if (!(s instanceof Api.PhotoSize || s instanceof Api.PhotoCachedSize)) continue
		if (!s.type || Math.min(s.w, s.h) < 24 || Math.max(s.w, s.h) > maxSide) continue
		const bytes = s instanceof Api.PhotoCachedSize ? s.bytes.length : s.size
		if (!(bytes > 0 && bytes <= limit)) continue
		if (!best || s.w * s.h > best.w * best.h) best = s
	}
	return best
}

async function checkedImage(
	data: unknown,
	limit: number,
	messageId: number,
	preview: boolean,
): Promise<StickerImage | undefined> {
	if (!Buffer.isBuffer(data) || !data.length || data.length > limit) return
	const { detectMime, getImageMetadata } = await import("openclaw/plugin-sdk/media-runtime")
	const contentType = await detectMime({ buffer: data })
	if (contentType !== "image/webp" && contentType !== "image/jpeg" && contentType !== "image/png")
		return
	const dimensions = await getImageMetadata(data)
	if (
		!dimensions ||
		!(dimensions.width > 0 && dimensions.height > 0) ||
		Math.max(dimensions.width, dimensions.height) > maxSide
	)
		return
	const extension = contentType === "image/jpeg" ? "jpg" : contentType.split("/")[1]
	return {
		data,
		contentType,
		fileName: `sticker-${messageId}${preview ? "-preview" : ""}.${extension}`,
	}
}

/** Never send TGS or WebM bytes as a still image. Use Telegram's own raster preview. */
export async function loadStickerImage(
	client: Pick<TelegramClient, "downloadMedia">,
	message: Api.Message,
	maxBytes: number,
): Promise<StickerImage | undefined> {
	const attachment = extractInboundMedia(message)
	const limit = Math.min(maxBytes, maxImageBytes)
	if (
		attachment?.type !== "sticker" ||
		!(limit > 0) ||
		!(message.media instanceof Api.MessageMediaDocument) ||
		!(message.media.document instanceof Api.Document)
	)
		return
	if (
		attachment.contentType === "image/webp" &&
		attachment.fileSize !== undefined &&
		attachment.fileSize <= limit
	) {
		try {
			const original = await checkedImage(
				await client.downloadMedia(message),
				limit,
				message.id,
				false,
			)
			if (original) return original
		} catch {
			// If only the thumbnail is available it is still more useful than an emoji label.
		}
	}
	return rasterPreview(client, message, message.media.document, limit)
}

export async function rasterPreview(
	client: Pick<TelegramClient, "downloadMedia">,
	message: Api.Message,
	doc: Api.Document,
	limit: number,
) {
	try {
		const thumb = suitableThumbnail(doc, limit)
		if (!thumb) return
		const data =
			thumb instanceof Api.PhotoCachedSize
				? thumb.bytes
				: await client.downloadMedia(message, { thumb })
		return await checkedImage(data, limit, message.id, true)
	} catch {
		// No image is a valid outcome. Do not let a media failure cancel the text turn.
		return
	}
}

export async function loadAnimationImage(
	client: Pick<TelegramClient, "downloadMedia">,
	message: Api.Message,
	maxBytes: number,
	decode = animationFrame,
): Promise<StickerImage | undefined> {
	const media = extractInboundMedia(message)
	if (
		!media?.animation ||
		!(maxBytes > 0) ||
		!(message.media instanceof Api.MessageMediaDocument) ||
		!(message.media.document instanceof Api.Document)
	)
		return
	const limit = Math.min(maxBytes, maxImageBytes)
	const preview = await rasterPreview(client, message, message.media.document, limit)
	if (preview) return { ...preview, fileName: preview.fileName.replace(/^sticker-/u, "gif-") }
	if (!media.fileSize || media.fileSize > Math.min(maxBytes, maxAnimationBytes)) return
	try {
		const data = await client.downloadMedia(message)
		if (!Buffer.isBuffer(data) || data.length !== media.fileSize) return
		const still = await checkedImage(await decode(data), limit, message.id, true)
		if (still) return { ...still, fileName: still.fileName.replace(/^sticker-/u, "gif-") }
	} catch {
		return
	}
}

export async function stickerImageInput(params: {
	client: Pick<TelegramClient, "downloadMedia">
	message: Api.Message
	media: Pick<PluginRuntime["channel"]["media"], "saveMediaBuffer">
	maxBytes: number
	subdir: string
}): Promise<ChannelInboundMediaInput | undefined> {
	const { client, message, media, maxBytes, subdir } = params
	try {
		const image = extractInboundMedia(message)?.animation
			? await loadAnimationImage(client, message, maxBytes)
			: await loadStickerImage(client, message, maxBytes)
		if (!image) return
		const saved = await media.saveMediaBuffer(
			image.data,
			image.contentType,
			subdir,
			maxBytes,
			image.fileName,
		)
		if (!saved.path) return
		return {
			kind: "image",
			path: saved.path,
			messageId: String(message.id),
			contentType: image.contentType,
			fileName: image.fileName,
		}
	} catch {
		return
	}
}

function peer(message: Api.Message): string | undefined {
	try {
		return message.chatId?.toString() ?? (message.peerId && utils.getPeerId(message.peerId))
	} catch {
		return
	}
}

function topic(message: Api.Message) {
	const header = message.replyTo
	return header?.forumTopic ? (header.replyToTopId ?? header.replyToMsgId) : undefined
}

export function localMediaParent(quoted: Api.Message, source: Api.Message): boolean {
	return (
		Number.isSafeInteger(source.id) &&
		source.id > 0 &&
		source.id < quoted.id &&
		localReplyId(quoted) === source.id &&
		!!peer(quoted) &&
		peer(quoted) === peer(source) &&
		topic(quoted) === topic(source)
	)
}

/** Only the parent of the current reply, never an adjacent sticker or an external quote. */
export function withQuotedSticker(messages: Api.Message[], source?: Api.Message): Api.Message[] {
	const media = source && extractInboundMedia(source)
	if (!source || !messages.length || (media?.type !== "sticker" && !media?.animation))
		return messages
	const quoted = replySource(messages)
	if (!localMediaParent(quoted, source) || messages.some((m) => m.id === source.id)) return messages
	return [...messages, source]
}

/** Background group turns may include a photo and a bystander's sticker together. */
export function stickerMediaMessages(
	messages: Api.Message[],
	source: Api.Message | undefined,
	addressed: boolean,
) {
	return addressed
		? withQuotedSticker(messages, source)
		: messages.filter((m) => {
				const media = extractInboundMedia(m)
				return media?.type !== "sticker" && !media?.animation
			})
}

/** Keep the sender's mood separate from the character's expression, even with a valid image. */
export function stickerVisionHint(
	messages: Api.Message[],
	source: Api.Message | undefined,
	facts: readonly InboundMediaFacts[],
): string | undefined {
	const images = facts.filter((fact) => fact.kind === "image" && fact.path)
	const labels: string[] = []
	let photo = false
	let sticker = false
	let gif = false
	for (const message of withQuotedSticker(messages, source)) {
		const media = extractInboundMedia(message)
		const type = media?.type
		if (media?.animation) {
			gif = true
			const index = images.findIndex((image) => image.messageId === String(message.id))
			const label =
				source === message && !messages.includes(message) ? "GIF в цитате" : "Входящий GIF"
			labels.push(
				label + (index < 0 ? " (кадр недоступен)" : ` (изображение ${index + 1}, один кадр)`),
			)
			continue
		}
		if (type !== "photo" && type !== "sticker") continue
		if (type === "photo") photo = true
		else sticker = true
		const index = images.findIndex((image) => image.messageId === String(message.id))
		const label =
			type === "photo"
				? "Фото"
				: source === message && !messages.includes(message)
					? "Стикер в цитате"
					: "Входящий стикер"
		const view =
			index < 0
				? "картинки нет"
				: `изображение ${index + 1}${images[index].fileName?.includes("-preview.") ? ", один кадр" : ""}`
		const drawing =
			type === "sticker" &&
			message.media instanceof Api.MessageMediaDocument &&
			message.media.document instanceof Api.Document &&
			checkedDrawing(String(message.media.document.id))
		labels.push(`${label} (${view})${drawing ? `. Проверенный рисунок: ${drawing}` : ""}`)
	}
	const interfaceQuestion =
		photo &&
		(sticker ||
			messages.some((m) =>
				/кнопк|знач[оа]к|иконк|скрин|интерфейс|монетк|эт[аоу] штук|давно появил|когда появил|что это/iu.test(
					m.message ?? "",
				),
			))
	if (!sticker && !interfaceQuestion && !gif) return
	const notes = [`${labels.slice(0, 8).join(". ")}.`]
	if (gif)
		notes.push(
			"У GIF виден максимум один кадр. Не додумывай движение, звук и события за кадром. Если это просто реакция без вопроса, можно промолчать. Без кадра не описывай картинку и не проси пересказать её без повода.",
		)
	if (sticker)
		notes.push(
			"Эмодзи набора может не совпадать с рисунком. Без картинки или проверенного описания не угадывай эмоцию. Не приписывай настроение персонажа отправителю.",
		)
	if (interfaceQuestion)
		notes.push(
			"Если речь об интерфейсе, смотри на фото со скриншотом. Если непонятно, на что указывают, уточни. Не выдумывай назначение кнопки или дату её появления по картинке.",
		)
	return `[${notes.join(" ")}]`
}
