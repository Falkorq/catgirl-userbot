import assert from "node:assert/strict"
import { it, type TestContext } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { peerCache } from "../peer-cache.js"
import { markedTitle, type PersonalChannelExtra, readPersonalChannel } from "../personal-channel.js"
import type { SpamBotProfileInput } from "../spam-bots.js"

const id = bigInt(17)
const linkedId = bigInt("9000000102")
const userHash = bigInt(-114)
const channelHash = bigInt("-9000000000000000013")
const user = (patch: Partial<ConstructorParameters<typeof Api.User>[0]> = {}) =>
	new Api.User({ id, firstName: "🔞", username: "member", ...patch })
const full = (patch: Partial<ConstructorParameters<typeof Api.UserFull>[0]> = {}) =>
	new Api.UserFull({
		id,
		personalChannelId: linkedId,
		about: "18+",
		settings: new Api.PeerSettings({}),
		notifySettings: new Api.PeerNotifySettings({}),
		commonChatsCount: 1,
		...patch,
	})
const channel = (
	title: string,
	patch: Partial<ConstructorParameters<typeof Api.Channel>[0]> = {},
) =>
	new Api.Channel({
		id: linkedId,
		broadcast: true,
		accessHash: channelHash,
		title,
		photo: new Api.ChatPhotoEmpty(),
		date: 1,
		...patch,
	})

function fixture(t: TestContext, title = "Фото 18+") {
	peerCache.clear(t.name)
	t.after(() => peerCache.clear(t.name))
	const calls: string[] = []
	const state = {
		peer: new Api.InputPeerUser({ userId: id, accessHash: userHash }) as Api.TypeInputPeer,
		profile: new Api.users.UserFull({
			fullUser: full(),
			users: [user({ id: bigInt(18) }), user()],
			chats: [channel("другой 🔞", { id: bigInt(91) }), channel(title)],
		}),
		refreshed: new Api.messages.Chats({ chats: [channel(title)] }) as Api.messages.TypeChats,
		channelAbout: "",
		channelDetailsError: undefined as Error | undefined,
		channelPostError: undefined as Error | undefined,
		channelPost: undefined as Api.Message | undefined,
		errorAt: "",
		error: Object.assign(new Error("FLOOD_WAIT_15"), { seconds: 15 }),
		profileReads: 0,
		beforeProfile: () => {},
	}
	function observed(name: string) {
		calls.push(name)
		if (name === state.errorAt) throw state.error
	}
	const client = {
		getInputEntity: async (target: Api.TypePeer) => {
			observed("resolve")
			assert.ok(target instanceof Api.PeerUser && target.userId.equals(id))
			return state.peer
		},
		getMessages: async (peer: Api.TypeInputPeer, options: { ids: number[] }) => {
			observed("getMessages")
			if (state.channelPostError) throw state.channelPostError
			assert.ok(peer instanceof Api.InputPeerChannel)
			assert.ok(peer.channelId.equals(linkedId) && peer.accessHash.equals(channelHash))
			return options.ids.map((mid) =>
				state.channelPost?.id === mid ? state.channelPost : undefined,
			)
		},
		invoke: async (
			rpc: Api.users.GetFullUser | Api.channels.GetChannels | Api.channels.GetFullChannel,
		) => {
			observed(rpc.className)
			if (rpc instanceof Api.users.GetFullUser) {
				state.profileReads++
				state.beforeProfile()
				assert.ok(rpc.id instanceof Api.InputUser)
				assert.ok(rpc.id.userId.equals(id) && rpc.id.accessHash.equals(userHash))
				return state.profile
			}
			if (rpc instanceof Api.channels.GetFullChannel) {
				if (state.channelDetailsError) throw state.channelDetailsError
				assert.ok(rpc.channel instanceof Api.InputChannel)
				assert.ok(rpc.channel.channelId.equals(linkedId))
				assert.ok(rpc.channel.accessHash?.equals(channelHash))
				return new Api.messages.ChatFull({
					fullChat: new Api.ChannelFull({ id: linkedId, about: state.channelAbout } as never),
					chats: [],
					users: [],
				})
			}
			assert.ok(rpc instanceof Api.channels.GetChannels)
			assert.equal(rpc.id.length, 1)
			const input = rpc.id[0]
			assert.ok(input instanceof Api.InputChannel)
			assert.ok(input.channelId.equals(linkedId) && input.accessHash.equals(channelHash))
			return state.refreshed
		},
	} as unknown as TelegramClient
	return {
		state,
		calls,
		read: (target = "17", extra?: PersonalChannelExtra) =>
			readPersonalChannel(client, t.name, target, extra),
	}
}

const commentChatId = "-1001234567890"
function commentMessage(
	text: string,
	patch: Partial<ConstructorParameters<typeof Api.Message>[0]> = {},
) {
	return new Api.Message({
		id: 501,
		date: 1,
		peerId: new Api.PeerChannel({ channelId: bigInt(commentChatId.slice(4)) }),
		fromId: new Api.PeerUser({ userId: id }),
		message: text,
		...patch,
	})
}

it("recognizes an explicit age mark only in the confirmed linked broadcast's title", async (t) => {
	for (const title of ["18+", "канал 18 +", "１８＋", "арт 18 ＋", "подборка 🔞", "кино(18+)"]) {
		const { read, calls } = fixture(t, title)
		assert.equal(await read(), "marked", title)
		assert.deepEqual(calls, ["resolve", "users.GetFullUser", "channels.GetChannels"])
	}
})

it("ignores personal names, bios, other channels, years and arithmetic", async (t) => {
	for (const title of [
		"котики",
		"118+",
		"2018+",
		"２０１８＋",
		"18+2",
		"18 + 2",
		"18++",
		"18 лет",
		"21.18+",
		"NSFW",
	]) {
		assert.equal(await fixture(t, title).read(), "clear", title)
	}
})

it("returns clear without a link only after matching the complete user", async (t) => {
	const { state, read, calls } = fixture(t)
	state.profile.fullUser = full({ personalChannelId: undefined })
	assert.equal(await read(), "clear")
	assert.deepEqual(calls, ["resolve", "users.GetFullUser"])
	state.profile.fullUser = full({ personalChannelId: undefined, personalChannelMessage: 22 })
	assert.equal(await read(), "unknown")
	state.profile.fullUser = full({ personalChannelId: bigInt.zero })
	assert.equal(await read(), "unknown")
})

it("rejects aliases, mismatched peers, incomplete identities, bots and self before looking up a channel", async (t) => {
	const { read, calls } = fixture(t)
	for (const value of ["", "0", "-1001234", "017", "17 ", "@member", "9007199254740993"])
		assert.equal(await read(value), "unknown")
	assert.deepEqual(calls, [])
	for (const peer of [
		new Api.InputPeerUser({ userId: bigInt(18), accessHash: userHash }),
		new Api.InputPeerChannel({ channelId: id, accessHash: channelHash }),
		new Api.InputPeerUser({ userId: id, accessHash: bigInt.zero }),
	]) {
		const f = fixture(t)
		f.state.peer = peer
		assert.equal(await f.read(), "unknown")
		assert.deepEqual(f.calls, ["resolve"])
	}
	for (const users of [
		[],
		[user({ id: bigInt(18) })],
		[user(), user()],
		[new Api.UserEmpty({ id })],
		[user({ self: true })],
		[user({ deleted: true })],
		[user({ min: true })],
		[user({ bot: true })],
	]) {
		const f = fixture(t)
		f.state.profile.users = users
		assert.equal(await f.read(), "unknown")
		assert.deepEqual(f.calls, ["resolve", "users.GetFullUser"])
	}
	const mismatch = fixture(t)
	mismatch.state.profile.fullUser = full({ id: bigInt(18) })
	assert.equal(await mismatch.read(), "unknown")
	assert.deepEqual(mismatch.calls, ["resolve", "users.GetFullUser"])
})

it("requires the exact non-minimal broadcast at both reads and refuses ambiguous results", async (t) => {
	for (const chats of [
		[],
		[channel("🔞", { id: bigInt(10) })],
		[channel("🔞"), channel("🔞")],
		[channel("🔞", { min: true })],
		[channel("🔞", { broadcast: false })],
		[channel("🔞", { megagroup: true })],
		[channel("🔞", { gigagroup: true })],
		[channel("🔞", { forum: true })],
		[channel("🔞", { accessHash: undefined })],
		[channel("🔞", { accessHash: bigInt.zero })],
		[channel(" ")],
		[new Api.ChannelForbidden({ id: linkedId, title: "🔞", accessHash: channelHash })],
	]) {
		const f = fixture(t, "🔞")
		f.state.profile.chats = chats
		assert.equal(await f.read(), "unknown")
		assert.deepEqual(f.calls, ["resolve", "users.GetFullUser"])
		const g = fixture(t, "🔞")
		g.state.refreshed.chats = chats
		assert.equal(await g.read(), "unknown")
		assert.equal(g.calls.length, 3)
	}
})

it("does not act on a renamed channel, changed hash or partial read", async (t) => {
	for (const fresh of [
		new Api.messages.Chats({ chats: [channel("фото")] }),
		new Api.messages.Chats({ chats: [channel("новое 🔞")] }),
		new Api.messages.Chats({ chats: [channel("Фото 18+", { accessHash: bigInt(20) })] }),
		new Api.messages.ChatsSlice({ chats: [channel("Фото 18+")], count: 2 }),
	]) {
		const { read, state } = fixture(t)
		state.refreshed = fresh
		assert.equal(await read(), "unknown")
	}
})

it("propagates original flood waits to the account owner without retrying", async (t) => {
	for (const stage of ["resolve", "users.GetFullUser", "channels.GetChannels"]) {
		const { state, read, calls } = fixture(t)
		state.errorAt = stage
		await assert.rejects(read(), (e) => e === state.error)
		assert.equal(calls.at(-1), stage)
		assert.equal(calls.filter((name) => name === stage).length, 1)
	}
})

it("can confirm a marked bio only after an identical complete profile reread", async (t) => {
	const f = fixture(t, "обычный канал")
	f.state.profile.fullUser = full({ about: "личный блог nsfw 18+" })
	const sources: string[] = []
	assert.equal(
		await f.read("17", { bio: true, onSource: (source) => sources.push(source) }),
		"marked",
	)
	assert.deepEqual(sources, ["bio"])
	assert.deepEqual(f.calls, ["resolve", "users.GetFullUser", "users.GetFullUser"])
	f.state.beforeProfile = () => {
		if (f.state.profileReads === 2)
			f.state.profile.fullUser = full({ about: "подменённый nsfw 18+" })
	}
	f.state.profileReads = 0
	assert.equal(await f.read("17", { bio: true }), "unknown")
})

it("can confirm an unchanged public bio independently of a local contact photo", async (t) => {
	const f = fixture(t, "обычный канал")
	f.state.profile.fullUser = full({
		about: "блог 🔞",
		personalPhoto: new Api.PhotoEmpty({ id: bigInt(5) }),
	})
	assert.equal(
		await f.read("17", {
			bio: true,
			avatar: async () => {
				throw Error("must not read a private photo")
			},
		}),
		"marked",
	)
})

it("checks a real avatar last and confirms its photo id without accepting a personal photo", async (t) => {
	const f = fixture(t, "обычный канал")
	f.state.profile.fullUser = full({ about: "обычный блог" })
	const photo = new Api.UserProfilePhoto({ photoId: bigInt(77), dcId: 1 })
	f.state.profile.users = [user({ photo })]
	const seen: string[] = []
	let avatarCalls = 0
	const extra: PersonalChannelExtra = {
		bio: true,
		avatar: async (u) => {
			avatarCalls++
			assert.ok(u.photo instanceof Api.UserProfilePhoto)
			return "marked"
		},
		onSource: (source) => seen.push(source),
	}
	assert.equal(await f.read("17", extra), "marked")
	assert.equal(avatarCalls, 1)
	assert.deepEqual(seen, ["avatar"])
	assert.deepEqual(f.calls, [
		"resolve",
		"users.GetFullUser",
		"channels.GetChannels",
		"channels.GetFullChannel",
		"users.GetFullUser",
	])
	f.state.beforeProfile = () => {
		if (f.state.profileReads === 2)
			f.state.profile.users = [
				user({ photo: new Api.UserProfilePhoto({ photoId: bigInt(78), dcId: 1 }) }),
			]
	}
	f.state.profileReads = 0
	assert.equal(await f.read("17", extra), "unknown")
	const personal = fixture(t, "обычный канал")
	personal.state.profile.users = [
		user({ photo: new Api.UserProfilePhoto({ photoId: bigInt(77), dcId: 1, personal: true }) }),
	]
	assert.equal(await personal.read("17", { avatar: async () => "marked" }), "clear")
})

it("does not let an incomplete, substituted or personal profile pass bio confirmation", async (t) => {
	for (const mutate of [
		(data: ReturnType<typeof fixture>["state"]) => {
			data.profile.fullUser = full({ id: bigInt(18), about: "nsfw 18+" })
		},
		(data: ReturnType<typeof fixture>["state"]) => {
			data.profile.users = [user({ id: bigInt(18) })]
		},
		(data: ReturnType<typeof fixture>["state"]) => {
			data.profile.users = [user({ min: true })]
		},
		(data: ReturnType<typeof fixture>["state"]) => {
			data.profile.users = [user({ deleted: true })]
		},
		(data: ReturnType<typeof fixture>["state"]) => {
			data.profile.users = [user({ bot: true })]
		},
		(data: ReturnType<typeof fixture>["state"]) => {
			data.profile.users = [user({ self: true })]
		},
		(data: ReturnType<typeof fixture>["state"]) => {
			data.profile.fullUser = full({
				about: "nsfw 18+",
				personalPhoto: new Api.PhotoEmpty({ id: bigInt(5) }),
			})
		},
	]) {
		const f = fixture(t, "обычный канал")
		f.state.profile.fullUser = full({ about: "nsfw 18+" })
		f.state.beforeProfile = () => {
			if (f.state.profileReads === 2) mutate(f.state)
		}
		assert.equal(await f.read("17", { bio: true }), "unknown")
	}
})

it("requires unambiguous NSFW context for an 18+ bio badge", () => {
	for (const bio of [
		"Мне 18+",
		"18+ студент",
		"18+ игры",
		"18+ арт",
		"художник 18+ арт",
		"18+ арт | comms",
		"18+ лет",
		"18+ часов",
		"24/7",
		"NSFW",
		"nsfw artist, node 18+",
		"nsfw, 18+ лет",
		"Мне 18+, взрослый человек",
		"18+, взрослая жизнь",
		"18+, люблю сливы",
		"18+, люблю сливки",
		"18+, люблю эротические рассказы",
		"Мне 18+, люблю секс",
		"18+, люблю интимные разговоры",
		"Мне 18+, люблю хентай и аниме",
		"люблю хентай, @anya",
	]) {
		assert.equal(markedTitle(bio, "bio"), false, bio)
	}
	for (const bio of [
		"🔞",
		"блог 🔞",
		"nsfw 18+",
		"порно 18+",
		"18+ только для взрослых",
		"слив фото 18+",
		"художник 18+ nsfw",
	]) {
		assert.equal(markedTitle(bio, "bio"), true, bio)
	}
	// Channel titles keep the literal badge rule.
	assert.equal(markedTitle("Фото 18+", "channel"), true)
	assert.equal(markedTitle("18+ арт", "channel"), true)
	assert.equal(markedTitle("котики", "channel"), false)
})

it("leaves ordinary 18+ bios clear without asking for a second profile read", async (t) => {
	for (const about of [
		"Мне 18+",
		"18+ студент",
		"18+ игры",
		"18+ арт",
		"Мне 18+, взрослый человек",
		"18+, люблю сливы",
		"18+, люблю эротические рассказы",
		"Мне 18+, люблю секс",
		"Мне 18+, люблю хентай и аниме",
		"люблю хентай, @anya",
		"люблю аниме, хентай, 18+",
		"люблю хентай, пишите в лс",
		"VPN, t.me/x",
		"Обзоры VPN. Пишите @admin",
	]) {
		const f = fixture(t)
		f.state.linked = false
		f.state.profile.fullUser = full({ about, personalChannelId: undefined })
		assert.equal(await f.read("17", { bio: true }), "clear", about)
		assert.deepEqual(f.calls, ["resolve", "users.GetFullUser"], about)
	}
})

it("marks linked NSFW and VPN spam-bot channels and keeps normal channels clear", async (t) => {
	for (const [title, about] of [
		["ИИ РАЗДЕНЕТ 👀", "Эксперт в своей области. Делюсь практическим опытом."],
		["твоя похотливая дырка", ""],
		["Byte VPN | попробуй", "для телефона, ноутбука и планшета"],
		["Byte VPN ⚡ 10 дней бесплатно", "для телефона, ноутбука и планшета"],
	]) {
		const f = fixture(t, title)
		f.state.profile.fullUser = full({ about })
		const sources: string[] = []
		assert.equal(
			await f.read("17", { bio: true, onSource: (source) => sources.push(source) }),
			"marked",
			title,
		)
		assert.deepEqual(sources, ["channel"], title)
		assert.deepEqual(f.calls, ["resolve", "users.GetFullUser", "channels.GetChannels"], title)
	}
	for (const [title, about] of [
		["Nyan канал", "Мой блог об аниме"],
		["Astrea | Аниме Новости", "Мне 18+"],
		["Художник | Арт", "18+ арт"],
		["Python | Разработка", "18+ студент"],
		["Nyan канал", "Мне 18+, люблю хентай и аниме"],
		["Nyan канал", "люблю хентай, @anya"],
		["Как настроить VPN", "для телефона, ноутбука и планшета"],
		["Про VPN и безопасность", "VPN обсуждение"],
		["VPN", "25 лет"],
		["VPN и безопасность", "мне 25 лет"],
		["VPN обзор", "Обзоры VPN. Пишите @admin"],
		["Безопасность в сети", "VPN, t.me/x"],
		["Хентай арт", "художник, рисую аниме"],
		["Porn art", "художник, рисую аниме"],
		["Хентай клуб", ""],
		["Дрочильня", ""],
	]) {
		const f = fixture(t, title)
		f.state.profile.fullUser = full({ about })
		assert.equal(await f.read("17", { bio: true }), "clear", title)
		assert.deepEqual(
			f.calls,
			["resolve", "users.GetFullUser", "channels.GetChannels", "channels.GetFullChannel"],
			title,
		)
	}
})

it("confirms a clear NSFW or VPN spam bio only after an identical reread", async (t) => {
	for (const about of ["порно 18+", "твоя похотливая дырка", "Byte VPN ⚡ 10 дней бесплатно"]) {
		const f = fixture(t, "обычный канал")
		f.state.linked = false
		f.state.profile.fullUser = full({ about, personalChannelId: undefined })
		const sources: string[] = []
		assert.equal(
			await f.read("17", { bio: true, onSource: (source) => sources.push(source) }),
			"marked",
			about,
		)
		assert.deepEqual(sources, ["bio"], about)
		assert.deepEqual(f.calls, ["resolve", "users.GetFullUser", "users.GetFullUser"], about)
	}
})

it("marks a benign linked channel from explicit NSFW or promo about and pinned post text", async (t) => {
	for (const [about, post] of [
		["ИИ РАЗДЕНЕТ 👀", ""],
		["порно бот", ""],
		["хентай, бесплатно, переходи t.me/x", ""],
		["Byte VPN | попробуй", ""],
		["порно 18+", ""],
		["", "твоя похотливая дырка"],
		["", "ИИ РАЗДЕНЕТ 👀"],
		["", "Byte VPN ⚡ 10 дней бесплатно"],
		["", "🔞"],
	] as const) {
		const f = fixture(t, "Мой канал")
		f.state.profile.fullUser = full({
			about: "Мой блог",
			...(post ? { personalChannelMessage: 55 } : {}),
		})
		f.state.channelAbout = about
		f.state.channelPost = new Api.Message({
			id: 55,
			date: 1,
			peerId: new Api.PeerChannel({ channelId: linkedId }),
			message: post,
		})
		const sources: string[] = []
		assert.equal(
			await f.read("17", { bio: true, onSource: (source) => sources.push(source) }),
			"marked",
			`${about} / ${post}`,
		)
		assert.deepEqual(sources, ["channel"], `${about} / ${post}`)
		assert.deepEqual(
			f.calls,
			[
				"resolve",
				"users.GetFullUser",
				"channels.GetChannels",
				"channels.GetFullChannel",
				...(post ? ["getMessages"] : []),
			],
			`${about} / ${post}`,
		)
	}
	for (const [title, about, post] of [
		["Хентай арт", "художник, рисую аниме", "Спасибо всем за поддержку"],
		["VPN обзор", "Обзоры VPN. Пишите @admin", "VPN, t.me/x"],
		["Обычный канал", "Мне 18+, люблю хентай и аниме", "люблю хентай и аниме"],
		["Мой канал", "", "Классный пост"],
	] as const) {
		const f = fixture(t, title)
		f.state.profile.fullUser = full({
			about: "Мой блог",
			...(post ? { personalChannelMessage: 55 } : {}),
		})
		f.state.channelAbout = about
		f.state.channelPost = new Api.Message({
			id: 55,
			date: 1,
			peerId: new Api.PeerChannel({ channelId: linkedId }),
			message: post,
		})
		assert.equal(await f.read("17", { bio: true }), "clear", `${title} / ${about} / ${post}`)
	}
})

it("marks composite spam-bot profiles from verified comments and keeps real users clear", async (t) => {
	const readWithComment = (
		f: ReturnType<typeof fixture>,
		text: string,
		patch: Partial<ConstructorParameters<typeof Api.Message>[0]> = {},
	) =>
		f.read("17", {
			bio: true,
			comment: { chatId: commentChatId, message: commentMessage(text, patch) },
		})

	for (const text of [
		"Ждать до 2027 года слишком долго.",
		"Вот это ожидание будет долгим но интересным 2027 жди нас",
	]) {
		const f = fixture(t)
		f.state.profile.fullUser = full({
			about: "",
			personalChannelId: undefined,
			commonChatsCount: 0,
		})
		f.state.profile.users = [
			user({ id: bigInt(18) }),
			user({ firstName: "Элина", lastName: "Мартинова" }),
		]
		const sources: string[] = []
		assert.equal(
			await f.read("17", {
				bio: true,
				comment: { chatId: commentChatId, message: commentMessage(text) },
				onSource: (source) => sources.push(source),
			}),
			"marked",
			text,
		)
		assert.deepEqual(sources, ["spam"], text)
		assert.deepEqual(f.calls, ["resolve", "users.GetFullUser"], text)
	}
	for (const [firstName, commonChatsCount] of [
		["Элина", 1],
		["Алиса", 1],
		["Полина", 0],
	] as const) {
		const f = fixture(t, "Мой канал")
		f.state.profile.fullUser = full({ about: "", commonChatsCount })
		f.state.profile.users = [user({ id: bigInt(18) }), user({ firstName })]
		const sources: string[] = []
		assert.equal(
			await f.read("17", {
				bio: true,
				comment: {
					chatId: commentChatId,
					message: commentMessage("Ждать до 2027 года слишком долго."),
				},
				onSource: (source) => sources.push(source),
			}),
			"marked",
			`${firstName} / chats=${commonChatsCount}`,
		)
		assert.deepEqual(sources, ["spam"], `${firstName} / chats=${commonChatsCount}`)
		assert.deepEqual(
			f.calls,
			["resolve", "users.GetFullUser", "channels.GetChannels", "channels.GetFullChannel"],
			`${firstName} / chats=${commonChatsCount}`,
		)
	}

	// Profile-only checks without a comment keep the old strong rules.
	const noComment = fixture(t, "Мой канал")
	noComment.state.profile.fullUser = full({ about: "", commonChatsCount: 0 })
	noComment.state.profile.users = [user({ id: bigInt(18) }), user({ firstName: "Элина" })]
	assert.equal(await noComment.read("17", { bio: true }), "clear")

	for (const [label, configure, text] of [
		[
			"premium with high common chats",
			(f: ReturnType<typeof fixture>) => {
				f.state.profile.fullUser = full({
					about: "",
					personalChannelId: undefined,
					commonChatsCount: 24,
				})
				f.state.profile.users = [
					user({ id: bigInt(18) }),
					user({ firstName: "Элина", lastName: "Мартинова", premium: true }),
				]
			},
			"Ждать до 2027 года слишком долго.",
		],
		[
			"generic praise without channel",
			(f: ReturnType<typeof fixture>) => {
				f.state.profile.fullUser = full({
					about: "",
					personalChannelId: undefined,
					commonChatsCount: 0,
				})
				f.state.profile.users = [user({ id: bigInt(18) }), user({ firstName: "Элина" })]
			},
			"Звучит мило",
		],
		[
			"benign linked channel generic praise with zero chats",
			(f: ReturnType<typeof fixture>) => {
				f.state.profile.fullUser = full({ about: "", commonChatsCount: 0 })
				f.state.profile.users = [user({ id: bigInt(18) }), user({ firstName: "Алиса" })]
			},
			"Звучит мило",
		],
		[
			"benign linked channel generic praise with one chat",
			(f: ReturnType<typeof fixture>) => {
				f.state.profile.fullUser = full({ about: "", commonChatsCount: 1 })
				f.state.profile.users = [user({ id: bigInt(18) }), user({ firstName: "Полина" })]
			},
			"Классный постер",
		],
		[
			"no channel strong AI comment with one common chat",
			(f: ReturnType<typeof fixture>) => {
				f.state.profile.fullUser = full({
					about: "",
					personalChannelId: undefined,
					commonChatsCount: 1,
				})
				f.state.profile.users = [
					user({ id: bigInt(18) }),
					user({ firstName: "Элина", lastName: "Мартинова" }),
				]
			},
			"Ждать до 2027 года слишком долго.",
		],
		[
			"active chatter with linked channel",
			(f: ReturnType<typeof fixture>) => {
				f.state.profile.fullUser = full({ about: "", commonChatsCount: 0 })
				f.state.profile.users = [
					user({ id: bigInt(18) }),
					user({ firstName: "Eliss", lastName: "" }),
				]
				f.state.refreshed = new Api.messages.Chats({
					chats: [channel("Airborne Crew")],
				})
			},
			"Ураа",
		],
		[
			"question",
			(f: ReturnType<typeof fixture>) => {
				f.state.profile.fullUser = full({ about: "", commonChatsCount: 0 })
				f.state.profile.users = [user({ id: bigInt(18) }), user({ firstName: "Элина" })]
			},
			"Стоит смотреть?",
		],
		[
			"concrete comment",
			(f: ReturnType<typeof fixture>) => {
				f.state.profile.fullUser = full({ about: "", commonChatsCount: 0 })
				f.state.profile.users = [user({ id: bigInt(18) }), user({ firstName: "Элина" })]
			},
			"Мне понравилась рисовка",
		],
	] as const) {
		const f = fixture(
			t,
			label === "active chatter with linked channel" ? "Airborne Crew" : "Мой канал",
		)
		configure(f)
		assert.equal(await readWithComment(f, text), "clear", label)
	}

	const rock = fixture(t, "Airborne Crew")
	rock.state.profile.fullUser = full({ about: "", commonChatsCount: 0 })
	rock.state.profile.users = [
		user({ id: bigInt(18) }),
		user({ firstName: "Rocky209", lastName: "" }),
	]
	assert.equal(await readWithComment(rock, "Ебат так быстро?"), "clear")

	const invalid = fixture(t, "Мой канал")
	invalid.state.profile.fullUser = full({ about: "", commonChatsCount: 0 })
	invalid.state.profile.users = [user({ id: bigInt(18) }), user({ firstName: "Элина" })]
	assert.equal(
		await readWithComment(invalid, "Ждать до 2027 года слишком долго.", {
			fwdFrom: new Api.MessageFwdHeader({ date: 1 }),
		}),
		"unknown",
	)
})

it("asks the isolated spam judge only for candidate comments and marks judge positives as spam", async (t) => {
	const candidateProfile = (f: ReturnType<typeof fixture>) => {
		f.state.profile.fullUser = full({ about: "", commonChatsCount: 1 })
		f.state.profile.users = [user({ id: bigInt(18) }), user({ firstName: "Алиса" })]
	}
	const readComment = (
		f: ReturnType<typeof fixture>,
		text: string,
		spamJudge?: (input: SpamBotProfileInput) => Promise<boolean>,
		sources: string[] = [],
	) =>
		f.read("17", {
			bio: true,
			comment: { chatId: commentChatId, message: commentMessage(text) },
			spamJudge,
			onSource: (source) => sources.push(source),
		})

	// Deterministic rules miss (generic praise scores 1), judge true marks as spam.
	{
		const f = fixture(t, "Мой канал")
		candidateProfile(f)
		const sources: string[] = []
		const judged: SpamBotProfileInput[] = []
		const result = await readComment(
			f,
			"Звучит мило",
			async (input) => {
				judged.push(input)
				return true
			},
			sources,
		)
		assert.equal(result, "marked")
		assert.deepEqual(sources, ["spam"])
		assert.deepEqual(judged, [
			{
				commentText: "Звучит мило",
				firstName: "Алиса",
				lastName: undefined,
				username: "member",
				bio: "",
				channelTitle: "Мой канал",
				channelAbout: "",
				channelPostText: "",
				commonChatsCount: 1,
				premium: false,
				hasPhoto: false,
				personalPhoto: false,
				linkedChannel: true,
			},
		])
		assert.deepEqual(f.calls, [
			"resolve",
			"users.GetFullUser",
			"channels.GetChannels",
			"channels.GetFullChannel",
		])
	}

	// Judge false leaves the same candidate clear and keeps existing behavior.
	{
		const f = fixture(t, "Мой канал")
		candidateProfile(f)
		const sources: string[] = []
		let calls = 0
		assert.equal(
			await readComment(
				f,
				"Звучит мило",
				async () => {
					calls++
					return false
				},
				sources,
			),
			"clear",
		)
		assert.equal(calls, 1)
		assert.deepEqual(sources, [])
	}

	// Ordinary short chat is not a candidate: the judge is never called.
	{
		const f = fixture(t, "Мой канал")
		candidateProfile(f)
		const sources: string[] = []
		let calls = 0
		assert.equal(
			await readComment(
				f,
				"Спасибо",
				async () => {
					calls++
					return true
				},
				sources,
			),
			"clear",
		)
		assert.equal(calls, 0)
		assert.deepEqual(sources, [])
	}

	// Without a judge callback the existing clear result is unchanged.
	{
		const f = fixture(t, "Мой канал")
		candidateProfile(f)
		const sources: string[] = []
		assert.equal(await readComment(f, "Звучит мило", undefined, sources), "clear")
		assert.deepEqual(sources, [])
	}

	// Judge errors, timeouts and non-boolean truthy results are clear, never thrown.
	for (const [label, judge] of [
		["reject", async () => Promise.reject(Error("judge exploded"))],
		[
			"timeout",
			async () => {
				await new Promise((resolve) => setTimeout(resolve, 10))
				throw new DOMException("timed out", "TimeoutError")
			},
		],
		["truthy non-boolean", async () => "yes" as unknown as boolean],
	] as const) {
		const f = fixture(t, "Мой канал")
		candidateProfile(f)
		const sources: string[] = []
		let calls = 0
		const result = await readComment(
			f,
			"Звучит мило",
			async (input) => {
				calls++
				return await judge(input)
			},
			sources,
		)
		assert.equal(result, "clear", label)
		assert.equal(calls, 1, label)
		assert.deepEqual(sources, [], label)
	}

	// Deterministic strong match returns before the judge is ever considered.
	{
		const f = fixture(t, "ИИ РАЗДЕНЕТ 👀")
		candidateProfile(f)
		const sources: string[] = []
		let calls = 0
		assert.equal(
			await readComment(
				f,
				"Звучит мило",
				async () => {
					calls++
					return true
				},
				sources,
			),
			"marked",
		)
		assert.equal(calls, 0)
		assert.deepEqual(sources, ["channel"])
	}

	// An unknown channel check never falls through to the judge.
	{
		const f = fixture(t, "Мой канал")
		candidateProfile(f)
		f.state.refreshed = new Api.messages.Chats({ chats: [channel("Другое название")] })
		const sources: string[] = []
		let calls = 0
		assert.equal(
			await readComment(
				f,
				"Звучит мило",
				async () => {
					calls++
					return true
				},
				sources,
			),
			"unknown",
		)
		assert.equal(calls, 0)
		assert.deepEqual(sources, [])
	}
})

it("degrades gracefully when extra channel detail or pinned post RPCs fail", async (t) => {
	const f = fixture(t, "Мой канал")
	f.state.profile.fullUser = full({ about: "Мой блог" })
	f.state.channelAbout = "ИИ РАЗДЕНЕТ 👀"
	f.state.channelDetailsError = Object.assign(new Error("FLOOD_WAIT_15"), { seconds: 15 })
	const aboutDiagnostics: string[] = []
	assert.equal(
		await f.read("17", { bio: true, diagnose: (code) => aboutDiagnostics.push(code) }),
		"clear",
	)
	assert.deepEqual(aboutDiagnostics, ["channel-about-failed"])
	assert.deepEqual(f.calls, [
		"resolve",
		"users.GetFullUser",
		"channels.GetChannels",
		"channels.GetFullChannel",
	])

	const post = fixture(t, "Мой канал")
	post.state.profile.fullUser = full({ about: "Мой блог", personalChannelMessage: 55 })
	post.state.channelPost = new Api.Message({
		id: 55,
		date: 1,
		peerId: new Api.PeerChannel({ channelId: linkedId }),
		message: "твоя похотливая дырка",
	})
	post.state.channelPostError = Error("network")
	const postDiagnostics: string[] = []
	assert.equal(
		await post.read("17", { bio: true, diagnose: (code) => postDiagnostics.push(code) }),
		"clear",
	)
	assert.deepEqual(postDiagnostics, ["channel-post-failed"])
	assert.deepEqual(post.calls, [
		"resolve",
		"users.GetFullUser",
		"channels.GetChannels",
		"channels.GetFullChannel",
		"getMessages",
	])

	const strong = fixture(t, "ИИ РАЗДЕНЕТ 👀")
	strong.state.profile.fullUser = full({ about: "Мой блог" })
	strong.state.channelDetailsError = Error("network")
	const strongSources: string[] = []
	assert.equal(
		await strong.read("17", { bio: true, onSource: (source) => strongSources.push(source) }),
		"marked",
	)
	assert.deepEqual(strongSources, ["channel"])
	assert.deepEqual(strong.calls, ["resolve", "users.GetFullUser", "channels.GetChannels"])

	const composite = fixture(t, "Мой канал")
	composite.state.profile.fullUser = full({ about: "", commonChatsCount: 1 })
	composite.state.profile.users = [user({ id: bigInt(18) }), user({ firstName: "Элина" })]
	composite.state.channelDetailsError = Error("network")
	assert.equal(
		await composite.read("17", {
			bio: true,
			comment: {
				chatId: commentChatId,
				message: commentMessage("Ждать до 2027 года слишком долго."),
			},
		}),
		"marked",
	)

	for (const personalChannelMessage of [0, -5, 1.5, 2_147_483_648, Number.NaN]) {
		const invalid = fixture(t, "Мой канал")
		invalid.state.profile.fullUser = full({
			about: "Мой блог",
			personalChannelMessage,
		})
		invalid.state.channelPost = new Api.Message({
			id: 55,
			date: 1,
			peerId: new Api.PeerChannel({ channelId: linkedId }),
			message: "ИИ РАЗДЕНЕТ 👀",
		})
		assert.equal(await invalid.read("17", { bio: true }), "clear", String(personalChannelMessage))
		assert.equal(invalid.calls.includes("getMessages"), false, String(personalChannelMessage))
	}

	const unknown = fixture(t, "Мой канал")
	unknown.state.profile.fullUser = full({ about: "", commonChatsCount: 0 })
	unknown.state.profile.users = [user({ id: bigInt(18) }), user({ firstName: "Элина" })]
	unknown.state.refreshed = new Api.messages.Chats({ chats: [channel("Другое название")] })
	const unknownSources: string[] = []
	assert.equal(
		await unknown.read("17", {
			bio: true,
			comment: {
				chatId: commentChatId,
				message: commentMessage("Ждать до 2027 года слишком долго."),
			},
			onSource: (source) => unknownSources.push(source),
		}),
		"unknown",
	)
	assert.deepEqual(unknownSources, [])
	assert.equal(unknown.calls.includes("channels.GetFullChannel"), false)
})
