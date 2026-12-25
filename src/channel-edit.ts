import { Api, type TelegramClient } from "telegram"
import { CustomFile } from "telegram/client/uploads.js"
import type { Publication } from "./config.js"
import { peerCache } from "./peer-cache.js"
import { copyEntity } from "./post-format.js"
import { formatTelegramText } from "./telegram-format.js"

export type ChannelPostEdit = {
	expected?: Api.Message
	client: TelegramClient
	accountId: string
	publication: Publication
	messageId: number
	text?: string
	entities?: Api.TypeMessageEntity[]
	removeLinks?: boolean
	photo?: Buffer | Api.TypeMessageMedia
	removeMedia?: boolean
	current: () => boolean
	claim: () => void
}

const isLink = (e: Api.TypeMessageEntity) =>
	e instanceof Api.MessageEntityUrl || e instanceof Api.MessageEntityTextUrl

// Keep the labels of inline links. Delete visible URLs using Telegram's UTF-16
// ranges, then map both ends of every surviving (possibly nested) entity.
function withoutLinks(text: string, entities: Api.TypeMessageEntity[]) {
	const cut = new Uint8Array(text.length)
	for (const e of entities) {
		if (e.offset < 0 || e.length <= 0 || e.offset + e.length > text.length)
			throw new Error("Повреждена разметка поста")
		if (e instanceof Api.MessageEntityUrl) cut.fill(1, e.offset, e.offset + e.length)
	}
	// A replacement supplied as plain text has no Telegram URL entities yet.
	for (const match of text.matchAll(
		/(?<![\p{L}\d_])(?:https?:\/\/|tg:\/\/|www\.|(?:t|telegram)\.me\/)\S+/giu,
	)) {
		const start = match.index
		if (
			cut[start] ||
			entities.some(
				(e) =>
					e.offset <= start &&
					start < e.offset + e.length &&
					(e instanceof Api.MessageEntityPre || e instanceof Api.MessageEntityCode),
			)
		)
			continue
		const address = match[0].replace(/[,.!?;:»")\]]+$/u, "")
		cut.fill(1, start, start + address.length)
	}
	const positions = [0]
	let body = ""
	for (let i = 0; i < text.length; i++) {
		if (!cut[i] && !(cut[i - 1] && /[ \t]/u.test(text[i]) && /\s$/u.test(body))) body += text[i]
		positions.push(body.length)
	}
	const pad = body.length - body.trimStart().length
	body = body.trim()
	const at = (i: number) => Math.min(body.length, Math.max(0, positions[i] - pad))
	const kept = entities.flatMap((e) => {
		if (isLink(e)) return []
		const offset = at(e.offset)
		const length = body.slice(offset, at(e.offset + e.length)).trimEnd().length
		if (!length) return []
		const Entity = e.constructor as new (args: typeof e.originalArgs) => Api.TypeMessageEntity
		return [new Entity({ ...e.originalArgs, offset, length })]
	})
	return { text: body, entities: kept }
}

function validBoundary(text: string, position: number) {
	return (
		position >= 0 &&
		position <= text.length &&
		!(
			position > 0 &&
			/[\uD800-\uDBFF]/u.test(text[position - 1]!) &&
			/[\uDC00-\uDFFF]/u.test(text[position] ?? "")
		)
	)
}

type Tokenized = { tokens: string[]; starts: number[]; ends: number[] }
function tokenize(text: string): Tokenized {
	const tokens = text.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? []
	const starts: number[] = []
	const ends: number[] = []
	let at = 0
	for (const token of tokens) {
		starts.push(at)
		at += token.length
		ends.push(at)
	}
	return { tokens, starts, ends }
}

// Match unchanged word/whitespace tokens with an LCS so entity bounds survive
// small edits anywhere in a long post, not only a single common prefix/suffix.
function matchedTokens(oldTokens: string[], newTokens: string[]) {
	const mapping = new Int32Array(oldTokens.length).fill(-1)
	let prefix = 0
	while (
		prefix < oldTokens.length &&
		prefix < newTokens.length &&
		oldTokens[prefix] === newTokens[prefix]
	) {
		mapping[prefix] = prefix
		prefix++
	}
	let suffix = 0
	while (
		suffix < oldTokens.length - prefix &&
		suffix < newTokens.length - prefix &&
		oldTokens[oldTokens.length - 1 - suffix] === newTokens[newTokens.length - 1 - suffix]
	) {
		mapping[oldTokens.length - 1 - suffix] = newTokens.length - 1 - suffix
		suffix++
	}
	const oldMiddle = oldTokens.length - prefix - suffix
	const newMiddle = newTokens.length - prefix - suffix
	if (oldMiddle <= 0 || newMiddle <= 0 || oldMiddle * newMiddle > 4_000_000) return mapping
	const width = newMiddle + 1
	const table = new Int32Array((oldMiddle + 1) * width)
	for (let i = oldMiddle - 1; i >= 0; i--) {
		for (let j = newMiddle - 1; j >= 0; j--) {
			table[i * width + j] =
				oldTokens[prefix + i] === newTokens[prefix + j]
					? table[(i + 1) * width + (j + 1)]! + 1
					: Math.max(table[(i + 1) * width + j]!, table[i * width + (j + 1)]!)
		}
	}
	let i = 0
	let j = 0
	while (i < oldMiddle && j < newMiddle) {
		if (oldTokens[prefix + i] === newTokens[prefix + j]) {
			mapping[prefix + i] = prefix + j
			i++
			j++
		} else if (table[(i + 1) * width + j]! >= table[i * width + (j + 1)]!) i++
		else j++
	}
	return mapping
}

const exactLabelEntity = (e: Api.TypeMessageEntity) =>
	e instanceof Api.MessageEntityCustomEmoji ||
	e instanceof Api.MessageEntityTextUrl ||
	e instanceof Api.MessageEntityMention ||
	e instanceof Api.MessageEntityMentionName ||
	e instanceof Api.MessageEntityUrl ||
	e instanceof Api.MessageEntityPhone ||
	e instanceof Api.MessageEntityEmail ||
	e instanceof Api.MessageEntityCashtag ||
	e instanceof Api.MessageEntityBotCommand ||
	e instanceof Api.MessageEntityHashtag

/** Re-aligns old entities onto unchanged words of the edited text. */
export function remapEntities(
	oldText: string,
	oldEntities: readonly Api.TypeMessageEntity[],
	newText: string,
): Api.TypeMessageEntity[] {
	const old = tokenize(oldText)
	const next = tokenize(newText)
	if (!old.tokens.length || !next.tokens.length) return []
	const mapping = matchedTokens(old.tokens, next.tokens)
	const mapStart = (position: number) => {
		if (position < 0 || position >= oldText.length) return
		for (let i = 0; i < old.tokens.length; i++) {
			if (old.starts[i]! <= position && position < old.ends[i]!) {
				const mapped = mapping[i]!
				return mapped < 0 ? undefined : next.starts[mapped]! + (position - old.starts[i]!)
			}
		}
	}
	const mapEnd = (position: number) => {
		if (position <= 0 || position > oldText.length) return
		for (let i = 0; i < old.tokens.length; i++) {
			if (old.starts[i]! < position && position <= old.ends[i]!) {
				const mapped = mapping[i]!
				return mapped < 0 ? undefined : next.starts[mapped]! + (position - old.starts[i]!)
			}
		}
	}
	const kept: Api.TypeMessageEntity[] = []
	for (const e of oldEntities) {
		if (
			!Number.isInteger(e.offset) ||
			!Number.isInteger(e.length) ||
			e.offset < 0 ||
			e.length <= 0 ||
			e.offset + e.length > oldText.length
		)
			continue
		if (!validBoundary(oldText, e.offset) || !validBoundary(oldText, e.offset + e.length)) continue
		const a = mapStart(e.offset)
		const b = mapEnd(e.offset + e.length)
		if (a === undefined || b === undefined || b <= a) continue
		if (!validBoundary(newText, a) || !validBoundary(newText, b)) continue
		const label = oldText.slice(e.offset, e.offset + e.length)
		if (exactLabelEntity(e) && newText.slice(a, b) !== label) continue
		const copy = copyEntity(e, a, b - a)
		if (copy) kept.push(copy)
	}
	return kept
}

export function mergeEditedEntities(
	oldText: string,
	oldEntities: readonly Api.TypeMessageEntity[] | null | undefined,
	newText: string,
	newEntities: readonly Api.TypeMessageEntity[] | null | undefined = [],
): Api.TypeMessageEntity[] {
	const merged: Api.TypeMessageEntity[] = []
	const seen = new Set<string>()
	const add = (e: Api.TypeMessageEntity) => {
		if (e.offset < 0 || e.length <= 0 || e.offset + e.length > newText.length) return
		const key = e.getBytes().toString("base64")
		if (seen.has(key)) return
		seen.add(key)
		merged.push(e)
	}
	const linkEntity = (e: Api.TypeMessageEntity) =>
		e instanceof Api.MessageEntityTextUrl ||
		e instanceof Api.MessageEntityMentionName ||
		e instanceof Api.MessageEntityUrl
	const fresh = [...(newEntities ?? [])]
	for (const e of fresh) add(e)
	for (const e of remapEntities(oldText, oldEntities ?? [], newText)) {
		if (
			linkEntity(e) &&
			fresh.some(
				(n) => linkEntity(n) && n.offset < e.offset + e.length && e.offset < n.offset + n.length,
			)
		)
			continue
		add(e)
	}
	return merged.sort((a, b) => a.offset - b.offset || b.length - a.length)
}

/** Shared formatting/length logic for message-tool edits outside channel posts. */
export function buildEditedMessage(
	before: Pick<Api.Message, "message" | "entities" | "media">,
	rawText: string,
): { text: string; entities: Api.TypeMessageEntity[] } {
	const formatted = formatTelegramText(rawText)
	if (!formatted.text.trim()) throw new Error("Текст сообщения пустой")
	const media = before.media
	const hasMedia =
		!!media &&
		!(media instanceof Api.MessageMediaEmpty) &&
		!(media instanceof Api.MessageMediaWebPage)
	const limit = hasMedia ? 1024 : 4096
	if (formatted.text.length > limit)
		throw new Error(
			hasMedia
				? `Подпись к медиа не может быть длиннее 1024 символов (сейчас ${formatted.text.length})`
				: `Текст сообщения не может быть длиннее 4096 символов (сейчас ${formatted.text.length})`,
		)
	return {
		text: formatted.text,
		entities: mergeEditedEntities(
			before.message ?? "",
			before.entities ?? [],
			formatted.text,
			formatted.entities,
		),
	}
}

export function attachment(m: Api.Message) {
	const media = m.media
	if (!media || media instanceof Api.MessageMediaEmpty) return ""
	if (media instanceof Api.MessageMediaWebPage) return "preview"
	if (
		media instanceof Api.MessageMediaPhoto &&
		media.photo instanceof Api.Photo &&
		!media.ttlSeconds
	)
		return `photo:${media.photo.id}`
	if (
		media instanceof Api.MessageMediaDocument &&
		media.document instanceof Api.Document &&
		!media.round &&
		!media.voice &&
		!media.ttlSeconds &&
		!media.document.attributes.some(
			(a) =>
				a instanceof Api.DocumentAttributeSticker || a instanceof Api.DocumentAttributeCustomEmoji,
		)
	)
		return `document:${media.document.id}`
	throw new Error("Правка этого типа медиа не поддерживается")
}

async function preparePhoto(
	client: TelegramClient,
	peer: Api.InputPeerChannel,
	source: NonNullable<ChannelPostEdit["photo"]>,
	check: () => void,
) {
	let media: Api.TypeMessageMedia
	if (Buffer.isBuffer(source)) {
		if (
			source.length < 12 ||
			source.length > 10 * 1024 * 1024 ||
			!(
				source.readUIntBE(0, 3) === 0xffd8ff ||
				source.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
			)
		)
			throw new Error("Нужна фотография JPEG или PNG до 10 МБ")
		const file = await client.uploadFile({
			file: new CustomFile(source[0] === 255 ? "post.jpg" : "post.png", source.length, "", source),
			workers: 1,
		})
		check()
		// Stage the file without posting it so the final photo ID is known before editing.
		media = await client.invoke(
			new Api.messages.UploadMedia({
				peer,
				media: new Api.InputMediaUploadedPhoto({ file }),
			}),
		)
	} else media = source
	if (
		!(media instanceof Api.MessageMediaPhoto) ||
		!(media.photo instanceof Api.Photo) ||
		media.ttlSeconds ||
		!media.photo.id ||
		media.photo.id.isZero() ||
		!media.photo.accessHash ||
		media.photo.accessHash.isZero() ||
		!media.photo.fileReference?.length
	)
		throw new Error("Не удалось подтвердить фотографию Telegram")
	const { id, accessHash, fileReference } = media.photo
	return new Api.InputPhoto({ id, accessHash, fileReference })
}

// The TL reader returns null for missing optional fields, including entities.
function entityKeys(entities?: Api.TypeMessageEntity[] | null) {
	return (entities ?? []).map((e) => e.getBytes().toString("base64")).sort()
}

function spoiler(m: Api.Message) {
	return (
		(m.media instanceof Api.MessageMediaPhoto || m.media instanceof Api.MessageMediaDocument) &&
		!!m.media.spoiler
	)
}

function sameVersion(a: Api.Message, b: Api.Message) {
	return (
		a.id === b.id &&
		a.peerId instanceof Api.PeerChannel &&
		b.peerId instanceof Api.PeerChannel &&
		a.peerId.channelId.equals(b.peerId.channelId) &&
		a.editDate === b.editDate &&
		a.message === b.message &&
		attachment(a) === attachment(b) &&
		spoiler(a) === spoiler(b) &&
		("invertMedia" in a && !!a.invertMedia) === ("invertMedia" in b && !!b.invertMedia) &&
		entityKeys(a.entities).join() === entityKeys(b.entities).join()
	)
}

export type ChannelPostTarget = Pick<
	ChannelPostEdit,
	"client" | "accountId" | "publication" | "messageId"
>

async function postReader(o: ChannelPostTarget, editing = false) {
	const { client, publication, messageId } = o
	if (
		!Number.isInteger(messageId) ||
		messageId < 1 ||
		messageId > 0x7fffffff ||
		!/^-100[1-9]\d{3,12}$/u.test(publication.id) ||
		!/^[a-z][a-z0-9_]{3,31}$/u.test(publication.handle)
	)
		throw new Error("Нужен точный адрес настроенного канала и номер поста")
	const channel = await client.getEntity(`@${publication.handle}`)
	if (
		!(channel instanceof Api.Channel) ||
		!channel.broadcast ||
		channel.megagroup ||
		channel.min ||
		channel.left ||
		!channel.accessHash ||
		channel.accessHash.isZero() ||
		`-100${channel.id}` !== publication.id ||
		channel.username?.toLowerCase() !== publication.handle
	)
		throw new Error("Не удалось подтвердить адрес канала")
	const peer = new Api.InputPeerChannel({ channelId: channel.id, accessHash: channel.accessHash })
	peerCache.set(o.accountId, publication.id, peer)
	const read = async () => {
		const [m] = await client.getMessages(peer, { ids: [messageId] })
		if (
			!(m instanceof Api.Message) ||
			m.id !== messageId ||
			!m.post ||
			!(m.peerId instanceof Api.PeerChannel) ||
			!m.peerId.channelId.equals(peer.channelId)
		)
			throw new Error("Не удалось подтвердить пост в указанном канале")
		if (editing) {
			if (m.groupedId) throw new Error("Правка альбомов не поддерживается")
			if (
				!channel.creator &&
				!channel.adminRights?.editMessages &&
				!(m.out === true && channel.adminRights?.postMessages)
			)
				throw new Error("Не подтверждено право редактирования этого поста")
		}
		return m
	}
	return { peer, read }
}

export async function readChannelPost(o: ChannelPostTarget): Promise<Api.Message> {
	const { read } = await postReader(o)
	return read()
}

export async function editChannelPost(o: ChannelPostEdit): Promise<Api.Message> {
	const { client, messageId } = o
	const check = () => {
		if (!o.current() || client.connected === false) throw new Error("Запрос на правку устарел")
	}
	check()
	if (o.photo && o.removeMedia) throw new Error("Выбери замену или удаление медиа")
	const { peer, read } = await postReader(o, true)
	check()
	const before = await read()
	check()
	const original = attachment(before)
	if (o.expected && !sameVersion(before, o.expected))
		throw Error("Пост изменился после чтения. Проверь актуальный текст перед правкой.")
	const hasFile = original !== "" && original !== "preview"
	if (o.removeMedia && !original) throw new Error("У поста нет медиа")
	const beforeText = before.message ?? ""
	const beforeEntities = before.entities ?? []
	const rawText = o.text ?? beforeText
	let text = beforeText
	let entities = beforeEntities
	if (o.text !== undefined && (o.text !== beforeText || o.entities !== undefined)) {
		if (o.entities) {
			text = o.text
			entities = mergeEditedEntities(beforeText, beforeEntities, text, o.entities)
		} else {
			const formatted = formatTelegramText(o.text)
			text = formatted.text
			entities = mergeEditedEntities(beforeText, beforeEntities, text, formatted.entities)
		}
	}
	const body = o.removeLinks ? withoutLinks(text, entities) : { text, entities }
	const willHaveMedia = !o.removeMedia && (hasFile || !!o.photo)
	const maxLength = willHaveMedia ? 1024 : 4096
	if (body.text.length > maxLength)
		throw new Error(
			willHaveMedia
				? `Подпись к медиа не может быть длиннее 1024 символов (сейчас ${body.text.length})`
				: `Текст поста не может быть длиннее 4096 символов (сейчас ${body.text.length})`,
		)
	if (!body.text.trim() && !o.photo && (!hasFile || o.removeMedia))
		throw new Error("После правки пост окажется пустым")
	const changedEntities = entityKeys(body.entities).join() !== entityKeys(beforeEntities).join()
	if (
		!o.photo &&
		!o.removeMedia &&
		body.text === beforeText &&
		!changedEntities &&
		!(o.removeLinks && (original === "preview" || beforeEntities.some(isLink)))
	)
		throw new Error("В посте нечего менять")

	const photo = o.photo && (await preparePhoto(client, peer, o.photo, check))
	// Re-read after staging media, and also for a supplied Telegram media object.
	// This closes the race between the first read and the final edit RPC.
	check()
	const latest = await read()
	if (!sameVersion(before, latest)) throw new Error("Пост изменился во время подготовки правки")
	const request = new Api.messages.EditMessage({
		peer,
		id: messageId,
		message: body.text,
		entities: body.entities,
		noWebpage: o.removeLinks || o.removeMedia || (original === "" && rawText === beforeText),
		invertMedia: !o.removeMedia && "invertMedia" in before && before.invertMedia === true,
		media: photo
			? new Api.InputMediaPhoto({
					id: photo,
					spoiler: spoiler(before),
				})
			: o.removeMedia && hasFile
				? new Api.InputMediaEmpty()
				: undefined,
	})
	check()
	o.claim()
	await client.invoke(request)
	const after = await read()
	const actual = attachment(after)
	const expected = photo ? `photo:${photo.id}` : o.removeMedia ? "" : hasFile ? original : undefined
	const observed = new Set(entityKeys(after.entities))
	if (
		after.message !== body.text ||
		(expected !== undefined ? actual !== expected : !!actual && actual !== "preview") ||
		(o.removeLinks && (after.entities?.some(isLink) || actual === "preview")) ||
		entityKeys(body.entities).some((key) => !observed.has(key))
	)
		throw new Error("Telegram не подтвердил правку поста. Не повторяй автоматически.")
	return after
}
