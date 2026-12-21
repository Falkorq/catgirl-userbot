type Media = { buffer: Buffer; fileName: string; contentType?: string }
const webPage = /^(?:text\/html|application\/xhtml\+xml)$/iu
const videoName = /\.(?:mp4|mov|m4v|webm|mkv|avi|3gp)(?:[?#]|$)/iu
const videoMime = /^video\/(?:mp4|quicktime|x-m4v|webm|x-matroska|x-msvideo|3gpp)$/iu

export class InvalidMediaContent extends Error {
	constructor(readonly kind: "page" | "video") {
		super(
			kind === "page"
				? "Получена веб-страница вместо вложения. Файл не отправлен. Нужен прямой источник медиа."
				: "Формат видео не подтверждён. Файл не отправлен. Проверь другой источник.",
		)
		this.name = "InvalidMediaContent"
	}
}

function html(bytes: Buffer) {
	// Bound inspection to the opening markup. Whitespace, BOMs and comments
	// are common on login, consent and anti-hotlink error pages.
	const head = bytes.subarray(0, 8192)
	const text = (
		head[0] === 0xff && head[1] === 0xfe ? head.toString("utf16le") : head.toString("utf8")
	)
		.replace(/^\uFEFF/u, "")
		.trimStart()
	return /^(?:(?:<!--[\s\S]*?-->|<\?xml[^>]*>)\s*)*(?:<!doctype\s+html\b|<(?:html|head|body|meta|title|script|iframe|div|form)(?:\s|>))/iu.test(
		text,
	)
}

// This is a container signature check, not a claim that every frame decodes.
// Reject image-only and audio-only ISO brands even if the filename says MP4.
function videoContainer(b: Buffer) {
	if (b.length < 12) return false
	if (b.readUInt32BE(0) === 0x1a45dfa3)
		return /webm|matroska/u.test(b.toString("latin1", 4, Math.min(b.length, 4096)))
	if (b.toString("latin1", 0, 4) === "RIFF") return b.toString("latin1", 8, 12) === "AVI "
	const first = b.toString("latin1", 4, 8)
	const size = b.readUInt32BE(0)
	if (first === "ftyp" && size >= 16 && size <= b.length) {
		const brand = b.toString("latin1", 8, 12)
		return !/^(?:avif|avis|heic|heix|heim|heis|mif1|msf1|M4A |M4B )$/u.test(brand)
	}
	return (first === "moov" || first === "mdat" || first === "wide") && size >= 8 && size <= b.length
}

export function assertOutboundMedia(file: Media, source: string, requestedVideo = false) {
	const { buffer, fileName } = file
	const mime = (file.contentType ?? "").split(";", 1)[0].trim().toLowerCase()
	const claimedVideo =
		requestedVideo ||
		videoName.test(fileName) ||
		videoName.test(source.split(/[?#]/u, 1)[0]) ||
		videoMime.test(mime)
	// Preserve an intentionally shared local HTML document. A remote viewing
	// page, disguised download or document with a media suffix is never a clip.
	const explicitLocalPage =
		!claimedVideo &&
		!/^https?:/iu.test(source) &&
		/\.html?$/iu.test(source) &&
		/\.html?$/iu.test(fileName)
	if (!explicitLocalPage && (webPage.test(mime) || html(buffer)))
		throw new InvalidMediaContent("page")
	if (claimedVideo && !videoContainer(buffer)) throw new InvalidMediaContent("video")
}

export function requestsVideoFile(text: string) {
	const s = text.toLowerCase().replace(/ё/gu, "е").replace(/\s+/gu, " ")
	return (
		/(?<!\p{L})(?:скинь|отправь|пришли|покажи|найди|скачай|сбрось|кинь|залей|загрузи|дай|send|download)(?!\p{L})/u.test(
			s,
		) &&
		/(?<!\p{L})(?:видео(?:ролик)?|ролик[аи]?|клип[аы]?|video|mp4)(?!\p{L})/u.test(s) &&
		!/(?<!\p{L})(?:фот[оак]|скрин|изображени|картин|арт|звук|гиф|кадр|музык|песн|трек|аудио|обложк|превью|текст|ссылк|субтитр|описани|расшифровк|thumbnail|cover|frame|audio)/u.test(
			s,
		)
	)
}
