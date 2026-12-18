import type { Emotion } from "./actions.js"

// Only these drawings have been reviewed. Telegram can reorder or extend a set.
// Keep set and document IDs as decimal strings, never select by position.
const vanilla = { pack: "Vanillabyankhaubivaet_by_fStikBot", setId: "4095707760082025849" }
const manga = { pack: "GoodSpoonbill_by_fStikBot", setId: "6452408975991242661" }
const fgsfds = { pack: "fgsfds1", setId: "4323017843374292996" }
const pink = { pack: "Pgirlstickers_by_fStikBot", setId: "5984919017238823006" }
const memes = { pack: "Tjanka3_by_fStikBot", setId: "7575727285366423545" }
const line = { pack: "LINE_NEKOMIMI_PARADISE", setId: "541175087705882774" }
type Drawing = {
	pack: string
	setId: string
	id: string
	mood: Emotion
	description: string
	weight: number
}

function drawing(
	set: typeof vanilla,
	id: string,
	mood: Emotion,
	description: string,
	weight = 1,
): Drawing {
	return { ...set, id, mood, description, weight }
}

export const drawings: readonly Drawing[] = [
	drawing(
		vanilla,
		"6006067135556620638",
		"deadpan",
		"белая кошкодевочка невозмутимо смотрит в ответ",
		6,
	),
	drawing(
		vanilla,
		"6007972069516514396",
		"deadpan",
		"Ванилла косится в сторону, рядом многоточие",
		2,
	),
	drawing(vanilla, "6007955151640335160", "thanks", "Ванилла улыбается с закрытыми глазами", 3),
	drawing(vanilla, "6008194269649572155", "agree", "Ванилла довольно улыбается со звёздочкой", 2),
	drawing(vanilla, "6008185860103606891", "sleep", "Ванилла спит на подушке", 4),
	drawing(vanilla, "6006109342200238427", "cheer", "Ванилла радостно улыбается", 2),
	drawing(vanilla, "6008245109177454499", "peek", "Ванилла выглядывает из-за угла", 4),
	drawing(vanilla, "6007871666066034409", "think", "Ванилла с вопросительным знаком", 3),
	drawing(vanilla, "6006086252456055792", "oops", "Ванилла застыла в замешательстве", 2),
	drawing(vanilla, "6006088271090684215", "cat", "Ванилла в голубом платье с кошачьими лапками", 2),
	drawing(vanilla, "6008358479134199772", "play", "Ванилла улыбается с прищуром", 2),
	drawing(vanilla, "6008290240693801043", "play", "Ванилла хитро ухмыляется", 3),
	drawing(manga, "5474134688622717902", "cat", "чёрно-белая Ванилла подняла лапку", 6),
	drawing(manga, "5474483311118135349", "play", "чёрно-белая Чокола подмигивает", 6),
	drawing(manga, "5474413831432187331", "laugh", "Чокола заливается смехом", 3),
	drawing(manga, "5474500551116862991", "think", "Ванилла задумалась, прикрыв рот ладонью"),
	drawing(
		manga,
		"5474623653469498762",
		"peek",
		"Ванилла выглядывает из-за стены, подпись «смотрит»",
	),
	drawing(manga, "5474142153275877342", "play", "Чокола хитро смеётся, подпись «хе хе хе»"),
	drawing(manga, "5474174159372168428", "surprise", "Чокола с круглыми глазами и открытым ртом"),
	drawing(manga, "5474524010228232199", "sleep", "Ванилла уснула с чуть открытым ртом"),
	drawing(fgsfds, "5445273822653600984", "cat", "фиолетовые волосы и крупная подпись «:3»", 5),
	drawing(fgsfds, "5330431658493496227", "play", "девушка с синими волосами хихикает в ладони"),
	drawing(fgsfds, "5445251875370717789", "sleep", "девушка спит, раскинув руки"),
	drawing(fgsfds, "5272021469067495082", "laugh", "мышка широко ухмыляется"),
	drawing(fgsfds, "5272011629297439760", "cat", "довольная кошачья улыбка с закрытыми глазами"),
	drawing(pink, "5310215303265799926", "pout", "розововолосая девочка надулась, глаза блестят", 8),
	drawing(pink, "5310022038327416576", "pout", "девочка в розовом взглянула исподлобья"),
	drawing(pink, "5310158536683048658", "cheer", "девочка в розовом радостно раскинула руки", 2),
	drawing(pink, "5310237366512799443", "pout", "у розововолосой девочки одна слезинка на щеке"),
	drawing(memes, "5316668079311192628", "oops", "«ура, я опозорилась!»", 3),
	drawing(memes, "5316762066080529692", "deadpan", "«ясно понятно» с улыбкой"),
	drawing(memes, "5321398324362773377", "agree", "невозмутимое «пон»"),
	drawing(line, "541175087705894962", "wave", "Чокола подняла руку в знак приветствия"),
	drawing(line, "541175087705894963", "thanks", "Ванилла вежливо склонила голову", 2),
	drawing(line, "541175087705894970", "play", "Чокола подмигнула со звёздочкой"),
	drawing(line, "541175087705894975", "agree", "Чокола с табличкой OK", 3),
	drawing(
		line,
		"541175087705894980",
		"surprise",
		"Чокола удивилась, рядом два восклицательных знака",
		3,
	),
	drawing(line, "541175087705894982", "bye", "две кошкодевочки прощаются, подпись Good Bye"),
	drawing(line, "541175087705894994", "laugh", "Чокола смеётся с закрытыми глазами", 3),
	drawing(line, "541175087705894998", "cheer", "Чокола радуется среди цветочков", 3),
	drawing(line, "541175087705894999", "play", "Ванилла дразнится, показывая язык"),
	drawing(line, "541175087705895014", "sleep", "сонная кошкодевочка клюёт носом"),
	drawing(
		line,
		"541175087705895041",
		"bye",
		"две кошкодевочки выглядывают из-за края, надпись «до встречи»",
		2,
	),
]
export const drawingById = new Map(drawings.map((item) => [item.id, item]))
const sets = new Set(drawings.map((item) => item.setId))
const packs = new Set(drawings.map((item) => item.pack.toLowerCase()))
export function reviewedSet(idOrName: string) {
	return sets.has(idOrName) || packs.has(idOrName.toLowerCase())
}
