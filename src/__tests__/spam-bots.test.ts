import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { spamBotBio, spamBotChannel } from "../spam-bots.js"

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
		]) {
			assert.equal(spamBotChannel(title), true, title)
		}
		for (const bio of [
			"твоя похотливая дырка",
			"порно 18+",
			"порно бот",
			"Byte VPN ⚡ 10 дней бесплатно",
			"VPN безлимит, промокод YUKI",
		]) {
			assert.equal(spamBotBio(bio), true, bio)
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
			"люблю секс и рок-н-ролл",
			"люблю хентай и аниме",
			"порно",
			"NSFW",
		]) {
			assert.equal(spamBotBio(bio), false, String(bio))
		}
	})

	it("folds case, ё and invisible characters before matching", () => {
		assert.equal(spamBotChannel("ИИ РАЗДЕ\u200bНЕТ 👀", ""), true)
		assert.equal(spamBotChannel("ТВОЯ ПОХОТЛИВАЯ ДЫРКА"), true)
		assert.equal(spamBotChannel("БИТРИКС ВПН | ПОПРОБУЙ"), true)
		assert.equal(spamBotChannel("Byte\u00a0VPN\t⚡\u00a010\u00a0дней\u00a0бесплатно"), true)
	})
})
