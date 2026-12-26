import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
	spamBotBio,
	spamBotChannel,
	spamBotCommentScore,
	spamBotNameScore,
	spamBotProfile,
} from "../spam-bots.js"

describe("spam-bot channel and bio classifier", () => {
	it("catches the confirmed NSFW and VPN screenshot examples", () => {
		for (const [title, bio] of [
			["ИИ РАЗДЕНЕТ 👀", "Эксперт в своей области. Делюсь практическим опытом."],
			["твоя похотливая дырка", ""],
			["Byte VPN | попробуй", "для телефона, ноутбука и планшета"],
			["Byte VPN ⚡ 10 дней бесплатно", "для телефона, ноутбука и планшета"],
		]) {
			assert.equal(spamBotChannel(title, bio), true, `${title} / ${bio}`)
		}
	})

	it("recognizes strongly bounded NSFW promo and VPN promo variants", () => {
		for (const title of [
			"Порно бот",
			"шлюхобот",
			"Шлюхи рядом",
			"AI Undress",
			"Секс-бот",
			"Слив голых фото",
			"OnlyFans 18+",
			"VPN бесплатно",
			"ВПН 10 дней",
			"VPN | промокод внутри",
			"VPN подписка",
			"VPN тариф",
			"Byte VPN — попробуй бесплатно",
			"AI Undress",
			"Undress AI",
			"Undress bot",
			"Nudes 18+",
			"Byte VPN — скидка, переходи t.me/byte",
		]) {
			assert.equal(spamBotChannel(title), true, title)
		}
		for (const bio of [
			"твоя похотливая дырка",
			"порно бот",
			"Byte VPN ⚡ 10 дней бесплатно",
			"VPN безлимит, промокод YUKI",
			"хентай, бесплатно, переходи t.me/x",
			"люблю хентай, жми ссылку",
		]) {
			assert.equal(spamBotBio(bio), true, bio)
		}
	})

	it("requires a real promo/CTA token for soft NSFW bio stems", () => {
		for (const bio of [
			"Мне 18+, люблю хентай и аниме",
			"люблю хентай, @anya",
			"люблю аниме, хентай, 18+",
			"люблю хентай, пишите в лс",
			"NSFW, люблю хентай",
			"люблю хентай, канал про аниме",
			"люблю хентай, чат",
			"люблю хентай, сайт",
			"порно 18+",
			"undress, 18+",
			"nudes, @anya",
		]) {
			assert.equal(spamBotBio(bio), false, bio)
		}
	})

	it("does not flag ordinary channels, artist/tech channels or normal bios", () => {
		for (const [title, bio] of [
			["Nyan канал", "Мой блог об аниме"],
			["Astrea | Аниме Новости", "Мне 18+"],
			["Мой блог об аниме", "18+ студент"],
			["Художник | Арт", "18+ арт"],
			["Python | Разработка", "18+ игры"],
			["NSFW", "NSFW"],
			["VPN обсуждение", "для телефона, ноутбука и планшета"],
			["Как настроить VPN", ""],
			["Про VPN и безопасность", "VPN обсуждение"],
			["Блог о путешествиях", "18+ лет, люблю котиков"],
			["Кулинария", "для телефона, ноутбука и планшета"],
			["Byte VPN", "для телефона, ноутбука и планшета"],
			["Сливки фото", "торт на заказ"],
			["Nudes", "фотограф"],
			["Undress", "театральный блог"],
			["VPN", "25 лет"],
			["VPN и безопасность", "мне 25 лет"],
			["VPN", "люблю VPN и скидки"],
			["Обычный канал", "Эксперт в своей области. Делюсь практическим опытом."],
		] as const) {
			assert.equal(spamBotChannel(title, bio), false, `${title} / ${bio}`)
		}
		for (const bio of [
			"",
			undefined,
			"Мне 18+",
			"18+ студент",
			"18+ игры",
			"18+ арт",
			"художник 18+ арт",
			"Эксперт в своей области. Делюсь практическим опытом.",
			"для телефона, ноутбука и планшета",
			"VPN для телефона, ноутбука и планшета",
			"VPN, 25 лет",
			"Разбираюсь в VPN, 30 лет, пишу код",
			"люблю VPN и скидки",
			"VPN, free",
			"VPN, бонус",
			"VPN trial",
			"люблю секс и рок-н-ролл",
			"люблю хентай и аниме",
			"порно",
			"NSFW",
		]) {
			assert.equal(spamBotBio(bio), false, String(bio))
		}
	})

	it("does not flag normal VPN bloggers or anime/hentai art channels without promo or bot context", () => {
		for (const [title, bio] of [
			["VPN обзор", "Обзоры VPN. Пишите @admin"],
			["Безопасность в сети", "VPN, t.me/x"],
			["Хентай арт", "художник, рисую аниме"],
			["Porn art", "художник, рисую аниме"],
			["Хентай клуб", ""],
			["Дрочильня", ""],
		] as const) {
			assert.equal(spamBotChannel(title, bio), false, `${title} / ${bio}`)
		}
		for (const bio of ["VPN, t.me/x", "Обзоры VPN. Пишите @admin", "люблю VPN, вот ссылка"]) {
			assert.equal(spamBotBio(bio), false, bio)
		}
		for (const title of ["VPN 2 месяца", "VPN 3 недели", "ВПН на месяц"]) {
			assert.equal(spamBotChannel(title), false, title)
		}
	})

	it("still flags generic NSFW stems when paired with a bot or real promo context", () => {
		for (const title of ["Хентай бот", "Porn bot", "Порно бот"]) {
			assert.equal(spamBotChannel(title), true, title)
		}
	})

	it("folds case, ё and invisible characters before matching", () => {
		assert.equal(spamBotChannel("ИИ РАЗДЕ\u200bНЕТ 👀", ""), true)
		assert.equal(spamBotChannel("ТВОЯ ПОХОТЛИВАЯ ДЫРКА"), true)
		assert.equal(spamBotChannel("БИТРИКС ВПН | ПОПРОБУЙ"), true)
		assert.equal(spamBotChannel("Byte\u00a0VPN\t⚡\u00a010\u00a0дней\u00a0бесплатно"), true)
	})
})

describe("composite spam-bot profile classifier", () => {
	it("scores AI-like anticipation comments higher than short generic praise and ignores normal replies", () => {
		for (const [text, score] of [
			["Ждать до 2027 года слишком долго.", 2],
			["Вот это ожидание будет долгим но интересным 2027 жди нас", 2],
			["Как же долго ждать", 2],
			["Скорее бы вышло", 2],
			["Буду ждать с нетерпением", 2],
			["Звучит мило", 1],
			["Ну наконец-то", 1],
			["Обязательно посмотрю", 1],
			["Выглядит потрясающе", 1],
			["Вот это новость!", 1],
			["Классный постер", 1],
			["Стоит смотреть?", 0],
			["Когда выйдет?", 0],
			["Когда выйдет", 0],
			["Спасибо", 0],
			["Зайки", 0],
			["Ураа", 0],
			["О комменты добавили", 0],
			["Как ты так быстро пишешь", 0],
			["Ебат так быстро?", 0],
			["Мне понравилась рисовка", 0],
			["Я был на море в Сочи", 0],
			["Классный пост", 0],
			["", 0],
		] as const) {
			assert.equal(spamBotCommentScore(text), score, text)
		}
		assert.equal(spamBotCommentScore(undefined), 0)
	})

	it("scores plain female names strong, plain first+last names weak and stylized names clear", () => {
		for (const [firstName, lastName, username, score] of [
			["Элина", "", undefined, 2],
			["Элина", "Мартинова", undefined, 2],
			["Элина Мартинова", "", undefined, 2],
			["Алиса", "", undefined, 2],
			["Полина", "", undefined, 2],
			["Тата", "Магнит", undefined, 2],
			["Avital", "Green", undefined, 2],
			["Анна-Мария", "Смирнова", undefined, 2],
			["Иван", "Петров", undefined, 1],
			["Peter", "Parker", undefined, 1],
			["Иван", "Петров", "user1234567", 2],
			["_BeStVoRgJi_", "", undefined, 0],
			["Rocky209", "", undefined, 0],
			["Peter", "", undefined, 0],
			["Eliss", "", undefined, 0],
			["RENSUKE", "", undefined, 0],
			["", "", undefined, 0],
		] as const) {
			assert.equal(
				spamBotNameScore(firstName, lastName, username),
				score,
				`${firstName} ${lastName} @${username}`,
			)
		}
	})

	it("marks low-trust bots with strong AI anticipation comments even without a linked channel", () => {
		for (const commentText of [
			"Ждать до 2027 года слишком долго.",
			"Вот это ожидание будет долгим но интересным 2027 жди нас",
		]) {
			for (const [firstName, lastName] of [
				["Элина", ""],
				["Элина", "Мартинова"],
			] as const) {
				assert.equal(
					spamBotProfile({
						commentText,
						firstName,
						lastName,
						commonChatsCount: 0,
						premium: false,
						linkedChannel: false,
					}),
					true,
					`${firstName} ${lastName}: ${commentText}`,
				)
			}
		}
	})

	it("marks low-trust bots with a linked channel and generic praise", () => {
		for (const [firstName, commentText] of [
			["Элина", "Звучит мило"],
			["Алиса", "Выглядит потрясающе"],
			["Полина", "Классный постер"],
		] as const) {
			assert.equal(
				spamBotProfile({
					commentText,
					firstName,
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
					channelTitle: "Мой канал",
				}),
				true,
				`${firstName}: ${commentText}`,
			)
		}
	})

	it("marks strong channel or bio matches immediately through spamBotProfile", () => {
		for (const input of [
			{ channelTitle: "ИИ РАЗДЕНЕТ 👀", commentText: "Спасибо" },
			{
				channelTitle: "Мой канал",
				channelAbout: "хентай, бесплатно, переходи t.me/x",
				commentText: "Спасибо",
			},
			{
				channelTitle: "Мой канал",
				channelPostText: "Byte VPN ⚡ 10 дней бесплатно",
				commentText: "Спасибо",
			},
			{ bio: "твоя похотливая дырка", commentText: "Спасибо" },
		]) {
			assert.equal(spamBotProfile(input), true, JSON.stringify(input))
		}
	})

	it("keeps real users, active chatters, questions and concrete comments clear", () => {
		for (const [label, input] of [
			[
				"premium with many chats",
				{
					firstName: "Элина",
					lastName: "Мартинова",
					commentText: "Ждать до 2027 года слишком долго.",
					commonChatsCount: 24,
					premium: true,
				},
			],
			[
				"no channel generic only",
				{
					firstName: "Элина",
					commentText: "Звучит мило",
					commonChatsCount: 0,
					premium: false,
				},
			],
			[
				"linked channel but high trust",
				{
					firstName: "Полина",
					commentText: "Звучит мило",
					commonChatsCount: 18,
					premium: true,
					linkedChannel: true,
					channelTitle: "Мой блог",
				},
			],
			[
				"personal photo trust",
				{
					firstName: "Алиса",
					commentText: "Звучит мило",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
					hasPhoto: true,
					personalPhoto: true,
				},
			],
			[
				"Eliss chatter",
				{
					firstName: "Eliss",
					commentText: "Ураа",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
					channelTitle: "Airborne Crew",
				},
			],
			[
				"Eliss normal reply",
				{
					firstName: "Eliss",
					commentText: "О комменты добавили",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
					channelTitle: "Airborne Crew",
				},
			],
			[
				"Rocky209",
				{
					firstName: "Rocky209",
					commentText: "Ебат так быстро?",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
					channelTitle: "Airborne Crew",
				},
			],
			[
				"question",
				{
					firstName: "Элина",
					commentText: "Стоит смотреть?",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
				},
			],
			[
				"question when",
				{
					firstName: "Элина",
					commentText: "Когда выйдет?",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
				},
			],
			[
				"thanks",
				{
					firstName: "Элина",
					commentText: "Спасибо",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
				},
			],
			[
				"зайки",
				{
					firstName: "Элина",
					commentText: "Зайки",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
				},
			],
			[
				"concrete personal comment",
				{
					firstName: "Элина",
					commentText: "Мне понравилась рисовка",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
				},
			],
			[
				"plain first+last without channel",
				{
					firstName: "Дмитрий",
					lastName: "Соколов",
					commentText: "Как же долго ждать",
					commonChatsCount: 0,
					premium: false,
				},
			],
			[
				"plain first+last with generic praise and channel",
				{
					firstName: "Дмитрий",
					lastName: "Соколов",
					commentText: "Звучит мило",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
				},
			],
			[
				"normal VPN review channel active user",
				{
					firstName: "Eliss",
					commentText: "Звучит мило",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
					channelTitle: "VPN обзор",
					channelAbout: "Обзоры VPN. Пишите @admin",
					bio: "VPN, t.me/x",
				},
			],
			[
				"normal art channel active user",
				{
					firstName: "Eliss",
					commentText: "Звучит мило",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
					channelTitle: "Хентай арт",
					channelAbout: "художник, рисую аниме",
					bio: "люблю хентай и аниме",
				},
			],
			[
				"stylized name",
				{
					firstName: "_BeStVoRgJi_",
					commentText: "Звучит мило",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
				},
			],
			[
				"premium real user with normal review channel",
				{
					firstName: "Элина",
					commentText: "Ждать до 2027 года слишком долго.",
					commonChatsCount: 14,
					premium: true,
					linkedChannel: true,
					channelTitle: "VPN обзор",
					channelAbout: "Обзоры VPN. Пишите @admin",
				},
			],
		] as const) {
			assert.equal(spamBotProfile(input), false, label)
		}
	})
})
