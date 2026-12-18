import type { OpenClawConfig, PluginRuntime } from "openclaw/plugin-sdk/core"
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime"
import { type DefaultTreeAdapterTypes, parse } from "parse5"
import { negativePreference } from "./social-memory.js"

export type NewsTopic = { id: string; title: string }
export type VerifiedNews = {
	topic: string
	title: string
	fact: string
	url: string
	publishedAt: string
}

type Source = NewsTopic & { alias: RegExp; subject: RegExp; host: string; path: RegExp }

// Only these public names and exact publisher hosts can leave the process.
// "alias" matches a private note locally. "subject" must match the publisher's article.
const catalogue: Source[] = [
	{
		id: "minecraft",
		title: "Minecraft",
		alias: /minecraft|майнкр[аэ]фт/iu,
		subject: /\bminecraft\b/iu,
		host: "www.minecraft.net",
		path: /^\/en-us\/article\/[a-z0-9-]+\/?$/u,
	},
	{
		id: "genshin",
		title: "Genshin Impact",
		alias: /genshin|геншин/iu,
		subject: /\bgenshin impact\b/iu,
		host: "blog.playstation.com",
		path: /^\/20\d\d\/\d\d\/\d\d\/[a-z0-9-]+\/?$/u,
	},
	{
		id: "stardew",
		title: "Stardew Valley",
		alias: /stardew|стар(?:дью|дю)/iu,
		subject: /\bstardew valley\b/iu,
		host: "www.stardewvalley.net",
		path: /^\/[a-z0-9]+(?:-[a-z0-9]+)+\/?$/u,
	},
	{
		id: "one-piece",
		title: "ONE PIECE",
		alias: /(?:^|[^\p{L}])(?:one ?piece|ван ?пис[аеу]?)(?!\p{L})|ワンピース/iu,
		subject: /one piece|ワンピース/iu,
		host: "one-piece.com",
		path: /^\/news\/\d+\/(?:index\.html)?$/u,
	},
	{
		id: "frieren",
		title: "葬送のフリーレン",
		alias: /frieren|фрирен|фрирэн|フリーレン/iu,
		subject: /frieren|フリーレン/iu,
		host: "frieren-anime.jp",
		path: /^\/news\/\d+\/?$/u,
	},
	{
		id: "ado",
		title: "Ado",
		alias: /(?:^|[^\p{L}\d])(?:ado|адо)(?![\p{L}\d])/iu,
		subject: /\bado\b/iu,
		host: "www.universal-music.co.jp",
		path: /^\/ado\/news\/20\d\d-\d\d-\d\d(?:-\d+)?\/?$/u,
	},
	{
		id: "spotify",
		title: "Spotify",
		alias: /spotify|спотиф(?:ай|ей)/iu,
		subject: /\bspotify\b/iu,
		host: "newsroom.spotify.com",
		path: /^\/20\d\d-\d\d-\d\d\/[a-z0-9-]+\/?$/u,
	},
]

export function selectNewsTopic(text: string): NewsTopic | undefined {
	const note = text.trim().slice(0, 2048)
	if (negativePreference(note)) return
	const category = /^(?:игры|игра|games?)$/iu.test(note)
		? "minecraft"
		: /^(?:аниме|anime)$/iu.test(note)
			? "one-piece"
			: /^(?:музыка|music)$/iu.test(note)
				? "spotify"
				: undefined
	const source = catalogue.find((s) => s.id === category || s.alias.test(note))
	if (source) return { id: source.id, title: source.title }
}

function articleUrl(value: unknown, source: Source, base?: string): string | undefined {
	if (
		typeof value !== "string" ||
		value.length > 1024 ||
		/[\s\\]/u.test(value) ||
		!/^(?:https:\/\/|\/(?!\/))/u.test(value)
	)
		return
	try {
		const url = new URL(value, base)
		if (
			url.protocol !== "https:" ||
			url.host !== source.host ||
			url.username ||
			url.password ||
			!source.path.test(url.pathname)
		)
			return
		if (source.id === "one-piece" && url.pathname.endsWith("/")) url.pathname += "index.html"
		return url.origin + url.pathname
	} catch {
		return
	}
}

const maxBytes = 768 * 1024
async function readHtml(response: Response, signal: AbortSignal): Promise<string | undefined> {
	if (
		response.status !== 200 ||
		!/^text\/html(?:;|$)/iu.test(response.headers.get("content-type") ?? "") ||
		Number(response.headers.get("content-length")) > maxBytes ||
		!response.body
	)
		return
	const reader = response.body.getReader()
	const decoder = new TextDecoder("utf-8", { fatal: true })
	let size = 0
	let html = ""
	try {
		for (;;) {
			signal.throwIfAborted()
			const { value, done } = await reader.read()
			if (done) return html + decoder.decode()
			size += value.byteLength
			if (size > maxBytes) return
			html += decoder.decode(value, { stream: true })
		}
	} finally {
		await reader.cancel().catch(() => {})
	}
}

type Element = DefaultTreeAdapterTypes.Element
type Node = DefaultTreeAdapterTypes.Node
const attr = (node: Element, key: string) => node.attrs.find((a) => a.name === key)?.value
const excluded =
	/^(?:script|style|noscript|template|nav|footer|aside|button|form|textarea|svg|iframe)$/u

// Restrict extraction to visible publisher text. Never put search snippets, page
// instructions, JSON blobs, comments, or arbitrary links in the model's context.
function* visible(root: Node): Generator<Node> {
	const stack = [root]
	while (stack.length) {
		const node = stack.pop()!
		if (
			"tagName" in node &&
			(excluded.test(node.tagName) ||
				attr(node, "hidden") !== undefined ||
				attr(node, "aria-hidden") === "true" ||
				/display\s*:\s*none|visibility\s*:\s*hidden/iu.test(attr(node, "style") ?? "") ||
				/(?:^|[\s_-])(?:comment|sidebar|related-|post-card|recommend|advertisement)/iu.test(
					attr(node, "class") ?? "",
				))
		)
			continue
		yield node
		if ("childNodes" in node) {
			for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i])
		}
	}
}
function elements(root: Node): Element[] {
	return [...visible(root)].filter((el): el is Element => "tagName" in el)
}
function text(node?: Element): string {
	if (!node) return ""
	let value = ""
	for (const item of visible(node)) if ("value" in item) value += item.value
	return value.normalize("NFKC").replace(/\s+/gu, " ").trim()
}

function publishedAt(nodes: Element[], now: number): string | undefined {
	const published = nodes.find(
		(n) =>
			n.tagName === "meta" &&
			(attr(n, "property") === "article:published_time" || attr(n, "itemprop") === "datePublished"),
	)
	const time = nodes.find(
		(n) => n.tagName === "time" && !/updated|modified/iu.test(attr(n, "class") ?? ""),
	)
	const label = nodes.find((n) =>
		/(?:^|\s)(?:post-date|tags__date|news_date)(?:\s|$)/u.test(attr(n, "class") ?? ""),
	)
	const stamp =
		attrOrUndefined(published, "content") ?? attrOrUndefined(time, "datetime") ?? text(label)
	let iso = stamp.replace(/^(\d{4})[./](\d\d)[./](\d\d)$/u, "$1-$2-$3")
	if (/^[A-Za-z]{3,9} \d{1,2}(?:st|nd|rd|th)?, 20\d\d$/u.test(iso))
		iso = new Date(`${iso.replace(/(\d)(?:st|nd|rd|th),/u, "$1,")} UTC`).toISOString()
	if (!/^20\d\d-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/u.test(iso)) return
	const at = Date.parse(iso)
	if (
		!Number.isFinite(at) ||
		at > now ||
		now - at > 7 * 86_400_000 ||
		new Date(iso.slice(0, 10)).toISOString().slice(0, 10) !== iso.slice(0, 10)
	)
		return
	return new Date(at).toISOString()
}

function attrOrUndefined(node: Element | undefined, key: string) {
	return node ? attr(node, key) : undefined
}

const unsafe =
	/[\p{Cf}\p{Cc}<>@{}[\]\x60]|https?:|www\.|(?:^|\s)\/\w|ignore|prompt|system message|developer message|instructions?|password|secret|token|telegram|assistant:|send (?:a |this )?message|инструкци|игнорир|секрет|парол|выполни|отправь|指示を|命令を/iu
const news =
	/(?:released?|releasing|launch|announc|debut|version|available|snapshot|concert|tour|updates?|patch|trailer|album|premiere|coming|season|soundtrack|collaborat|公開|発売|発表|決定|登場|新曲|配信|リリース|開幕|放送|開催|解禁|オープン)/iu

function verify(html: string, url: string, source: Source, now: number): VerifiedNews | undefined {
	const nodes = elements(parse(html))
	const canonical = nodes
		.filter((n) => n.tagName === "link" && attr(n, "rel") === "canonical")
		.map((n) => articleUrl(attr(n, "href"), source, url))
	if (canonical.length !== 1 || canonical[0] !== url) return
	const at = publishedAt(nodes, now)
	if (!at) return
	const article = nodes.find(
		(n) =>
			n.tagName === "article" ||
			(source.id === "minecraft" && attr(n, "class")?.split(" ").includes("MC_articleGridA")),
	)
	if (!article) return
	const body = elements(article)
	const headline =
		body.find((n) => attr(n, "id") === "newstitle" || n.tagName === "h1") ??
		nodes.find((n) => n.tagName === "h1")
	const title = text(headline)
	// On the shared PlayStation blog require developer attribution, not just a
	// passing reference to the game in another studio's news.
	if (
		source.id === "genshin" &&
		![...visible(article)].some((n) => "value" in n && /\b(?:HoYoverse|miHoYo)\b/iu.test(n.value))
	)
		return
	if (
		title.length < 5 ||
		title.length > 180 ||
		unsafe.test(title) ||
		!(source.subject.test(title) || (source.id !== "genshin" && news.test(title)))
	)
		return
	for (const node of body) {
		if (node.tagName !== "p") continue
		const paragraph = text(node)
		if (!paragraph || unsafe.test(paragraph)) continue
		for (const sentence of paragraph.split(/(?<=[.!?])\s+|(?<=[。！？])/u)) {
			const fact = sentence.trim()
			if (fact.length < 16 || fact.length > 240 || !news.test(fact) || !source.subject.test(fact))
				continue
			return { topic: source.title, title, fact, url, publishedAt: at }
		}
	}
}

type NewsRequest = {
	runtime: Pick<PluginRuntime, "webSearch">
	cfg: OpenClawConfig
	topic: NewsTopic
	usedUrls: Iterable<string>
	signal: AbortSignal
	now?: Date
}

/** The caller reserves one unit of the daily budget before calling. A failed
 * verification never triggers a wider query or a fallback to a different provider. */
export async function findVerifiedNews(
	request: NewsRequest,
	guardedFetch = fetchWithSsrFGuard,
): Promise<VerifiedNews | undefined> {
	const source = catalogue.find((s) => s.id === request.topic.id)
	const now = (request.now ?? new Date()).getTime()
	if (!source || !Number.isFinite(now) || request.signal.aborted) return
	const used = new Set(
		[...request.usedUrls].map((url) => articleUrl(url, source)?.replace(/\/$/u, "")),
	)
	const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)])
	const assertCurrent = () => signal.throwIfAborted()
	try {
		const { provider, result } = await request.runtime.webSearch.search({
			config: request.cfg,
			providerId: "brave",
			signal,
			assertCurrent,
			args: { query: `site:${source.host} ${source.title}`, count: 3, freshness: "week" },
		})
		if (
			provider !== "brave" ||
			result.error ||
			(result.mode && result.mode !== "web") ||
			!Array.isArray(result.results)
		)
			return
		for (const row of result.results.slice(0, 3)) {
			assertCurrent()
			const url = articleUrl(row?.url, source)
			if (!url || used.has(url.replace(/\/$/u, ""))) continue
			used.add(url.replace(/\/$/u, ""))
			try {
				const page = await guardedFetch({
					url,
					requireHttps: true,
					maxRedirects: 0,
					timeoutMs: 4500,
					policy: { hostnameAllowlist: [source.host] },
					signal,
					beforeRequest: assertCurrent,
					capture: false,
				})
				try {
					if (page.finalUrl !== url) continue
					const html = await readHtml(page.response, page.signal ?? signal)
					assertCurrent()
					if (!html) continue
					const verified = verify(html, url, source, now)
					if (verified) return verified
				} finally {
					await page.release()
				}
			} catch {
				if (signal.aborted) return
			}
		}
	} catch {
		return
	}
}
