import assert from "node:assert/strict"
import { it } from "node:test"
import {
	casualReply,
	chatStylePrompt,
	conversationRhythm,
	createCreatorQuestions,
	skipGroupFiller,
} from "../chat-style.js"
import { obsoleteClaim } from "../history-filter.js"
import { parseChoice } from "../initiative-model.js"
import {
	createDefaultYukiState,
	extractTopic,
	formatStateSummary,
	recordInboundMessage,
} from "../state.js"

it("keeps a ping separate from a past topic, and a sticker separate from a request", () => {
	const call = { text: "юки?", recent: [], directed: true, plain: true, reactionOnly: false }
	assert.match(conversationRhythm(call)!, /дождись продолжения/u)
	assert.equal(conversationRhythm({ ...call, text: "юки что было дальше?" }), undefined)
	assert.equal(conversationRhythm({ ...call, plain: false }), undefined)
	assert.match(
		conversationRhythm({ ...call, plain: false, reactionOnly: true })!,
		/Не требуй ответа/u,
	)
	assert.match(
		conversationRhythm({ ...call, text: "я ещё не смотрел второй сезон" })!,
		/Не раскрывай/u,
	)
})
it("nudges only repeated commentary in the current room, without putting user text in the prompt", () => {
	const input = {
		text: "я потом гляну",
		recent: ["значит секрет", "зато секрет", "тогда секрет"],
		directed: false,
		plain: true,
		reactionOnly: false,
	}
	const hint = conversationRhythm(input)!
	assert.match(hint, /попроще/u)
	assert.doesNotMatch(hint, /секрет|потом гляну/u)
	assert.equal(conversationRhythm({ ...input, recent: ["ага", "мне понравилось"] }), undefined)
	assert.equal(
		conversationRhythm({ ...input, recent: ["значит секрет", "зато секрет"] }),
		undefined,
	)
	assert.match(
		conversationRhythm({
			...input,
			recent: Array(4).fill(
				"сначала здесь было много слов, и потом ещё больше, а затем ещё немного и ещё чуть-чуть подробностей про всё вокруг",
			),
		})!,
		/попроще/u,
	)
})
it("distinguishes viewing from generating and filters blanket denials, not specific limitations", () => {
	assert.match(chatStylePrompt("нарисуй анимацию", false), /просмотр готового/u)
	for (const text of [
		"видео я тут не посмотрю, у меня только текст. но интересно",
		"я не умею смотреть видео",
		"такую анимацию я тут не сделаю, у меня только текст",
	])
		assert.ok(obsoleteClaim(text), text)
	for (const text of [
		"вижу только обложку ролика",
		"в этом сообщении у меня только текст",
		"на фото у меня только текст",
		"у меня только текст песни",
		"это видео не открылось",
		"я сказала «у меня только текст»",
		"не могу создать анимацию",
	])
		assert.equal(obsoleteClaim(text), false, text)
})

it("explains the difference between initiative and exact Telegram reminders", () => {
	const prompt = chatStylePrompt("юки, напоминать сможешь?", false)
	assert.match(prompt, /внутренняя инициатива/u)
	assert.match(prompt, /отложенное сообщение Telegram/u)
	assert.match(prompt, /не говори, что вся проактивность закрыта/iu)
})

it("uses the confirmed name and keeps the creator's username out of the system prompt", () => {
	const prompt = chatStylePrompt("как зовут твоего создателя", false)
	assert.match(prompt, /создатель проекта/iu)
	assert.match(prompt, /не отвечай, что не знаешь/u)
	assert.match(prompt, /не выдумывай его имя/iu)
	assert.match(prompt, /зовут Юи/u)
	assert.doesNotMatch(prompt, /github[.]com/u)
})

it("only answers a short contact follow-up from the person who asked about the creator", () => {
	let now = 0
	const ask = createCreatorQuestions(() => now)
	for (const text of [
		"Как зовут твоего создателя",
		"А кто твой создатель",
		"юки, кто тебя создал?",
	]) {
		assert.equal(ask("1/2", text, true), "меня создал Юи")
		assert.equal(ask("1/3", "а юз", true), undefined)
		assert.equal(ask("1/2", "а юз", true), "https://github.com/Falkorq")
		assert.equal(ask("1/2", "а юз", true), undefined)
	}
	assert.equal(ask("1/2", "дай ник твоего создателя", true), "https://github.com/Falkorq")
	assert.equal(ask("1/2", "дай ник твоего создателя", false), undefined)
	ask("1/2", "кто тебя сделал", true)
	ask("1/2", "а кто художник", true)
	assert.equal(ask("1/2", "а юз", true), undefined)
	ask("1/2", "кто тебя сделал", true)
	now += 180_000
	assert.equal(ask("1/2", "а юз", true), undefined)
})

it("keeps the chat voice friendly and changes the guidance with the current request", () => {
	const simple = chatStylePrompt("как дела", false)
	for (const note of ["со строчной", "без мата", "Без флирта", "необязателен"])
		assert.ok(simple.includes(note))
	assert.match(chatStylePrompt("", true), /скриншот/)
	assert.match(chatStylePrompt("неа, это разные модели", false), /поправляют/)
	assert.match(chatStylePrompt("сколько стоит подписка", false), /расходах/)
	assert.equal(chatStylePrompt("не спится", false), simple)
	assert.equal(chatStylePrompt("нет", false), simple)
	assert.match(chatStylePrompt("неа, там просто другие модели", false), /поправляют/)
	assert.equal(chatStylePrompt("а он у стены стоит", false), simple)
	assert.equal(chatStylePrompt("текст из переписки", false), simple)
	assert.doesNotMatch(simple, /скриншот|поправляют|расходах/)
	assert.doesNotMatch(simple, /проверке профиля/)
	assert.match(chatStylePrompt("проверь профиль", false), /Не приписывай правило человеку/)
	assert.match(
		chatStylePrompt("есть ли что-то подозрительное в комментариях", false),
		/профиль не проверяла/,
	)
	assert.match(chatStylePrompt("в канале же ссылка", false), /новый довод/)
})

it("uses the relevant evidence for memory, costs, gifts and settings", () => {
	for (const text of ["память пустая?", "что ты помнишь обо мне?", "а кэш это что?"]) {
		const prompt = chatStylePrompt(text, false)
		assert.match(prompt, /технический кэш и личную память/)
		assert.match(prompt, /Отсутствие общего поиска не означает/)
	}
	for (const photo of [false, true]) {
		const prompt = chatStylePrompt("какой лимит токенов?", photo)
		assert.match(prompt, /подтверждённые цифры и лимиты/)
		assert.doesNotMatch(prompt, /запроса владельца/)
		assert.match(chatStylePrompt("открой настройки", photo), /фактического результата инструмента/)
		assert.match(chatStylePrompt("кто подарил?", photo), /кто прислал подарок/)
	}
	assert.match(chatStylePrompt("", true), /баланс, тариф, реальный платёж/)
})

it("relaxes just short Russian chat openings without removing questions or clobbering names", () => {
	assert.equal(casualReply("М?", "юки"), "м?")
	assert.equal(casualReply("Нормально.\nА ты как", "как дела"), "нормально\nа ты как")
	assert.equal(casualReply("Привет Куратор!", "ку"), "привет Куратор!")
	assert.equal(casualReply("Ну лааадно...", "ну пожааалуйста"), "ну лааадно...")
	assert.equal(casualReply("Да.\nА у тебя?", "всё получилось"), "да\nа у тебя?")
	assert.equal(casualReply("Какой кот.", "тут кот"), "Какой кот.")
})

it("keeps informal punctuation light without erasing a meaningful pause or a name", () => {
	assert.equal(casualReply("Ну, я за кота.", "а ты"), "ну я за кота")
	assert.equal(casualReply("ага, теперь поняла", "вот так"), "ага теперь поняла")
	assert.equal(casualReply("Привет, Куратор!", "ку"), "привет, Куратор!")
	assert.equal(casualReply("Нет, не надо.", "надо?"), "нет, не надо")
	assert.equal(casualReply("Ну, Куратор, погоди", "сек"), "ну, Куратор, погоди")
	assert.match(chatStylePrompt("что думаешь", false), /без длинных тире/)
})
it("keeps the same voice for longer thoughts and after checking a profile", () => {
	const long =
		"Я бы пока оставила всё как есть. Там ещё не видно, что было до этого, и я не хочу додумывать за человека, зачем он вообще решил написать именно сюда и что имел в виду."
	assert.ok(long.length > 150)
	assert.equal(
		casualReply(long, "а ты что думаешь"),
		long[0].toLowerCase().concat(long.slice(1, -1)),
	)
	assert.equal(
		casualReply("Помню: мы обсуждали только один канал.", "помнишь?"),
		"помню, мы обсуждали только один канал",
	)
	assert.equal(
		casualReply("Канал мутный, но данных мало.", "проверь профиль"),
		"канал мутный, но данных мало",
	)
	assert.equal(
		casualReply("Проверила: там 2 поста. Ссылка та же.", "проверь ещё раз"),
		"проверила, там 2 поста. Ссылка та же",
	)
	assert.equal(
		casualReply("В профиле есть канал, в чате ссылок не вижу.", "ты проверяла?"),
		"в профиле есть канал, в чате ссылок не вижу",
	)
	const info = "Проверила «Кот — учёный», @TestName, 18+, за 10–20 дней без новых записей."
	assert.equal(
		casualReply(info, "проверь профиль @TestName"),
		"проверила «Кот — учёный», @TestName, 18+, за 10–20 дней без новых записей",
	)
	assert.equal(
		casualReply("Проверила: Куратор был в сети.", "проверь профиль"),
		"проверила: Куратор был в сети",
	)
	assert.equal(
		casualReply("Проверила https://example.com/Путь—там.", "проверь профиль"),
		"проверила https://example.com/Путь—там.",
	)
})

it("protects exact or technical text even when it starts like a chat observation", () => {
	const example = "Проверила: там — кот."
	for (const request of [
		"переведи на русский",
		"напиши как есть",
		"скажи ровно это",
		"повтори дословно",
		"проверь пунктуацию",
		"проверь текст",
		"составь объявление",
	])
		assert.equal(casualReply(example, request), example)
	for (const value of [
		"Куратор проверил профиль.",
		"Канал «Закат — Рассвет»",
		"«Проверила: там — кот.»",
		"Проверила\n1. Раз.\n2. Два.",
		"Проверила в \x60getUser()\x60.",
		"Проверила, это 10 мин.",
		"Проверила, это 2 млрд.",
		"ПроверилаКод.",
		"«Вчера писали\nПроверила эту ссылку.»",
	])
		assert.equal(casualReply(value, "проверь профиль"), value)
})
it("keeps the casual voice for profile questions introduced by скажи, without editing a dictation", () => {
	const answer = "Пойму, если в профиль гляну. по одной фразе в чате — вряд ли"
	for (const request of ["скажИ, ты сможешь понять?", "скажи как ты поняла", "ему не веришь?"])
		assert.equal(
			casualReply(answer, request),
			"пойму, если в профиль гляну. по одной фразе в чате вряд ли",
		)
	assert.equal(casualReply("Могу — да.", "скажи «Могу — да.»"), "Могу — да.")
	assert.equal(
		casualReply("Как было — так и осталось", "скажи как было — так и осталось"),
		"Как было — так и осталось",
	)
})

it("cleans conversational dashes in longer, multi-line, mixed-script and photo replies", () => {
	assert.equal(casualReply("Это — мой кот.", "кто"), "это мой кот")
	assert.equal(casualReply("Ну — я за кота", "кто"), "ну я за кота")
	assert.equal(casualReply("кот—это святое", "кто"), "кот это святое")
	assert.equal(casualReply("Нет — это не так.", "что"), "нет, это не так")
	assert.equal(casualReply("Нет — не так.", "что"), "нет, не так")
	assert.equal(
		casualReply("Это приветствие — используется при встрече.", "что"),
		"это приветствие, используется при встрече",
	)
	assert.equal(
		casualReply("глянь – он уснул\nвот -- это кадр", "фото"),
		"глянь, он уснул\nвот это кадр",
	)
	assert.equal(casualReply("в Minecraft — я за пчёл", "во что играешь"), "в Minecraft, я за пчёл")
	const long = `тут ${"слово ".repeat(48)}— а дальше`
	assert.doesNotMatch(casualReply(long, "длинный вопрос ".repeat(30)), /—/u)
})
it("preserves verbatim requests, quotes, code, paths, numeric ranges and URLs", () => {
	const phrase = "кот — это кот"
	for (const request of [
		"переведи",
		"повтори за мной",
		"расставь знаки",
		"скажи «кот — это кот»",
		"зачем тут тире",
	])
		assert.equal(casualReply(phrase, request), phrase)
	const samples = [
		"«кот — это кот»",
		"10–20 мин",
		"завтра —5",
		"https://a.test/да—нет",
		"`я — тут`",
		"> это — цитата",
		"C:\\файл—да",
		"```\nа — б\n```",
	]
	for (const text of samples) assert.equal(casualReply(text, "а как там"), text)
	assert.equal(casualReply("вот — «я — кот»", "как было"), "вот «я — кот»")
})
it("uses the same chat voice in initiatives and keeps the original title and link on separate lines", () => {
	const choice = parseChoice(JSON.stringify({ kind: "text", text: "Ну, это — мило." }), {
		reason: "news",
		group: false,
		mood: "",
		news: {
			topic: "minecraft",
			title: "Minecraft — Cats",
			url: "https://www.minecraft.net/en-us/article/cats",
			fact: "test",
			publishedAt: "2026-12-16",
		},
	})
	assert.deepEqual(choice, {
		kind: "text",
		text: "ну это мило\nMinecraft — Cats\nhttps://www.minecraft.net/en-us/article/cats",
	})
})

it("skips only standalone group backchannels", () => {
	for (const text of [
		"и правда",
		"И ПРАВДА!",
		"вот   и я о том же",
		"тогда вообще норм...",
		"ну вот, одной тайной меньше",
		"популярный, однако",
		"ага",
		"угу!",
		"ясно",
		"понятно…",
		"точно",
	])
		assert.equal(skipGroupFiller(text), true, text)
})

it("keeps questions, addressed messages, citations and meaningful follow-ups", () => {
	for (const text of [
		"и правда?",
		"ага, но я всё равно посмотрю",
		"юки ага",
		"точно, когда начинаем",
		'"и правда"',
		"и правда: вот почему",
		"популярный, однако я его не видела",
		"«ага»",
		"> и правда",
		"и правда?!",
		"вот и я о том же, Юки",
		"ясно?",
		"ага\nугу",
		"",
	])
		assert.equal(skipGroupFiller(text), false, text)
})

it("protects verbatim output, code, proper names, links, lists and explanations", () => {
	for (const request of [
		"ответь строго одним словом",
		"напиши Привет.",
		"скажи Да.",
		"переведи на русский",
		"повтори за мной",
		"нужно письмо",
		"напиши с заглавной",
		"где запятые в «Привет»",
	]) {
		assert.equal(casualReply("Привет.", request), "Привет.", request)
	}
	for (const text of [
		"Куратор, да",
		"А. Пушкин",
		"О. Генри",
		"Как в JSON",
		"Ага, 42",
		"Да, это https://example.com",
		"Я за ЮКИ",
		"Я тут. Ты где?",
		"Да.\n1. Привет.\n2. Пока.",
		"Вот\n\x60код\x60",
		"Я за это.\n\nТолько сначала спроси.",
		"Ну, см.",
	]) {
		assert.equal(casualReply(text, "а ты что думаешь"), text)
	}
})

it("does not turn filler words from corrections into a discussion topic", () => {
	assert.deepEqual(extractTopic(["просто так", "там просто"], "там просто"), {
		topic: "",
		keywords: [],
	})
	const now = new Date()
	const state = recordInboundMessage({
		state: createDefaultYukiState(now),
		chatId: "8",
		senderId: "8",
		mentioned: true,
		now,
		text: "а чо там с игрой",
		recentTexts: [],
	})
	assert.equal(state.chats["8"].interest, 53)
	state.chats["8"].topic = "просто"
	assert.doesNotMatch(formatStateSummary({ state, chatId: "8", now }) ?? "", /просто/)
})

it("keeps hardcoded sticker tastes out of the chat prompt", () => {
	for (const text of ["мяу", "как дела", "подари стикер"]) {
		const prompt = chatStylePrompt(text, false)
		assert.doesNotMatch(prompt, /Ванилл|подмигиван|розовая девочка|лапка и :3|Тебе нравятся/u, text)
	}
	assert.match(chatStylePrompt("мяу", false), /message sticker/u)
})

it("uses the same contextual guidance across conversations, with no interpolation of banter", () => {
	const ordinary = chatStylePrompt("уже всё смонтировали", false)
	assert.doesNotMatch(ordinary, /гипербол/u)
	for (const line of [
		"с этим монтажом я себя убью ахах",
		"я щас убью себя",
		"я думаю про суїцид",
		"мне плохо я думаю над суцидиом сегодня вечером в 19 31",
	]) {
		const hint = chatStylePrompt(line, false)
		assert.match(hint, /гипербол/u)
		assert.match(hint, /просьбе о помощи/u)
		assert.ok(!hint.includes(line))
	}
})
