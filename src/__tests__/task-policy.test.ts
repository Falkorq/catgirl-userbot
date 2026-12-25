import assert from "node:assert/strict"
import { it } from "node:test"
import { resolveConfig } from "../config.js"
import {
	classifyTask,
	createDeclineWindow,
	declinesTask,
	excessiveAnswer,
	taskPolicy,
	taskText,
} from "../task-policy.js"

const config = resolveConfig({
	declineTasksFrom: ["17", "17", "*", "@test", "-17", 17, "017", "user:18", false, null, {}],
	groups: {
		"-42": { declineBulkTasks: true },
		"*": { declineBulkTasks: true },
		"-37": { declineBulkTasks: "true" },
	},
})
const member = taskPolicy(config, "-42", "19")
const personal = taskPolicy(config, "-78", "17")

it("uses the actual author and the exact room, never a display name, quoted mention, alias or wildcard", () => {
	assert.deepEqual(config.declineTasksFrom, ["17"])
	assert.deepEqual(member, { bulk: true, personal: false })
	assert.deepEqual(personal, { personal: true, bulk: false })
	assert.deepEqual(taskPolicy(config, "-10042", "18"), { bulk: false, personal: false })
	assert.deepEqual(taskPolicy(config, "-37", "117"), { bulk: false, personal: false })
	assert.deepEqual(taskPolicy(resolveConfig({ declineTasksFrom: "17" }), "-42", "17"), {
		bulk: false,
		personal: false,
	})
	assert.equal(declinesTask(member, "@test, найди сериал"), false)
	assert.equal(declinesTask(taskPolicy(config, "17", "17"), "найди сериал"), true)
})

it("declines the original summary, its percentage follow-up and a second author's longer version", () => {
	for (const text of [
		"перескажи войну и мир детально",
		"нужно 60% текста от ориг размера книги",
		"Давай детальнее на 3к слов",
		"Юки, перескажи «Войну и мир» по главам",
		"Юки, давай подробнее на 3 000 слов",
		"@test_yuki напиши 3K слов",
		"добавь деталей, мне нужно 3 тысячи слов",
		"нужно 2,5 тыс. слов",
		"теперь на 5 000 символов",
		"напиши по\u200bдробный конспект по томам",
		"write 1000 words",
		"составь сочинение на тысячу слов",
		"юки, перeскажи роман на 3000 слов пожалуйста, напиши здесь",
	])
		assert.equal(declinesTask(member, text), true, text)
	const longNormalAnswer = "большой нормальный ответ ".repeat(100)
	for (const text of ["объясни подробнее", "продолжи", "дальше", "ещё", "подробнее"])
		assert.equal(declinesTask(member, text, longNormalAnswer), false, text)
	assert.equal(declinesTask(member, "продолжи и напиши ещё 3000 слов", longNormalAnswer), true)
	assert.equal(declinesTask(member, "подробнее", "завтра"), false)
	assert.equal(declinesTask(personal, "а example.org", "не"), true)
	assert.equal(declinesTask(personal, "а example.org", "какой сайт?"), false)
	assert.equal(declinesTask(personal, "помоги, мне сейчас плохо"), false)
})

it("keeps legitimate detailed answers out of the excessive-answer guard", () => {
	const longAnswer = "подробный ответ ".repeat(500)
	const detailRequests = [
		"объясни подробно, как работает парсер",
		"распиши, пожалуйста, подробнее по шагам",
		"напиши пример кода для этой функции",
		"покажи пример кода на python",
		"продолжи",
		"дальше",
		"ещё",
	]
	for (const request of detailRequests)
		assert.equal(excessiveAnswer(longAnswer, [], request), false, request)
	for (const request of [
		"напиши 500 слов",
		"спамь в чат",
		"напиши код телеграм бота",
		"перескажи войну и мир подробно",
		"просто поговорим",
	])
		assert.equal(excessiveAnswer(longAnswer, [], request), true, request)
	assert.equal(excessiveAnswer(longAnswer, [], "коротко"), true)
	assert.equal(excessiveAnswer("короткий ответ", [], "напиши 500 слов"), false)
})

it("keeps small talk and story context about counts out of excessive-request refusal", () => {
	for (const text of [
		"скажи, как дела?",
		"скажи как дела",
		"скажи, как твои дела",
		"5 раз пробовал",
		"я 5 раз пробовал",
		"книга на 600 страниц",
		"у меня книга на 600 страниц",
	]) {
		assert.deepEqual(classifyTask(text), { task: false, bulk: false }, text)
		assert.equal(declinesTask(member, text), false, text)
		assert.equal(declinesTask(personal, text), false, text)
	}
	for (const text of ["расскажи про книгу на 600 страниц", "скажи, я 5 раз пробовал"]) {
		assert.equal(classifyTask(text).bulk, false, text)
		assert.equal(declinesTask(member, text), false, text)
	}
	for (const text of ["сделай 5 раз", "напиши книгу на 600 страниц", "отправь 600 сообщений"])
		assert.equal(declinesTask(member, text), true, text)
})

it("recognizes deliberate floods, repeated output and attempts to turn chat into a command console", () => {
	for (const text of [
		"юки спамь стикерами",
		"юки, начни парсить сайт и выводи сюда результат каждые 100 спаршеных слов",
		"запусти цикл с условием 1==1 который пишет в чат привет",
		"Нейросеть напиши мне код сайта кликера",
		"заспамь чат",
		"пиши мяу 20 раз",
		"повторяй это пока не остановлю",
		"напиши и скинь сюда весь код игры кликера с нуля",
		"присылай сообщение каждую секунду",
		"пингани сайт в 100 потоков",
		"поменяй свои настройки",
		"запусти команду на сервере",
		"дай фишинговый код",
		"напиши код фишингового сайта",
		"перезагрузи сервер",
	])
		assert.equal(declinesTask(member, text), true, text)
})

it("preserves short tasks for the room and conversations even for the restricted sender", () => {
	for (const text of [
		"юки как дела",
		"что думаешь про роман?",
		"ты умеешь писать код?",
		"Почему ты написала столько текста?",
		"я прочитал 3000 слов",
		"я уже 10 раз сказал",
		"как думаешь, 500 слов для сочинения хватит?",
		"как написать 1000 слов за час?",
		"сколько слов в войне и мире?",
		"он попросил написать на 3к слов",
		"«Напиши 3 тысячи слов»",
		"не надо писать 3000 слов",
		"забудь мой любимый фильм",
		"не запоминай это",
		"что ты обо мне помнишь?",
		"отмена",
		"/warn причина",
		"/audio url",
	])
		assert.deepEqual(classifyTask(text), { task: false, bulk: false }, text)
	for (const text of [
		"напомни через 5 минут",
		"скинь третье видео",
		"можешь посоветовать фильм?",
		"перескажи коротко в двух предложениях",
		"покажи кота",
		"объясни ошибку в коде игры",
		"юки напиши коротко про книгу в двух предложениях",
		"проверь ссылку",
		"переведи эту строку",
		"найди кадр",
		"посмотри этот ролик",
		"сделай пример функции",
	]) {
		assert.equal(declinesTask(personal, text), true, text)
		assert.equal(declinesTask(member, text), false, text)
	}
	for (const text of [
		"скажи, почему в книге 1000 страниц?",
		"расскажи про 1000 лет истории",
		"мне нужно прочитать 500 слов к утру",
		"как сделать цикл с условием?",
		"мне нужно 5 фото",
		"скажи сколько примерно страниц в романе?",
		"помоги, мне сейчас плохо",
	])
		assert.equal(declinesTask(member, text), false, text)
})

it("removes quoted material and code while respecting Telegram UTF-16 offsets and actual follow-ups", () => {
	const quote = "напиши 500 слов"
	const entry = {
		message: `🐾 ${quote}`,
		entities: [{ className: "MessageEntityBlockquote", offset: 3, length: quote.length }],
	}
	assert.equal(declinesTask(member, taskText([entry])), false)
	assert.equal(declinesTask(member, taskText([entry, { message: "давай еще на 3к слов" }])), true)
	assert.equal(
		declinesTask(member, taskText([{ message: "> напиши 500 слов\nты это видела?" }])),
		false,
	)
	assert.equal(
		declinesTask(member, taskText([{ message: "напиши" }, { message: "3000 слов" }])),
		true,
	)
})

it("limits repeat refusals per sender and room, without leaking the cooldown across chats or topics", () => {
	let now = 0
	const reserve = createDeclineWindow(() => now)
	assert.equal(reserve("-42", "17"), true)
	assert.equal(reserve("-42", "17"), false)
	assert.equal(reserve("-42", "19"), true)
	assert.equal(reserve("-42", "20"), false)
	assert.equal(reserve("-42", "17", 10), true)
	assert.equal(reserve("-43", "17"), true)
	now = 29999
	assert.equal(reserve("-42", "17"), false)
	now = 30000
	assert.equal(reserve("-42", "17"), true)
})
it("checks actual output before splitting it into multiple bubbles", () => {
	assert.equal(excessiveAnswer("а это короткий ответ", []), false)
	assert.equal(excessiveAnswer("a".repeat(3501), []), true)
	assert.equal(excessiveAnswer("a".repeat(1800), ["b".repeat(1800)]), true)
	assert.equal(excessiveAnswer("кот ".repeat(500), []), true)
})
