import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import bigInt from "big-integer"
import type { PluginRuntime } from "openclaw/plugin-sdk/core"
import { Api, type TelegramClient } from "telegram"
import { NewMessage, Raw } from "telegram/events/index.js"
import { invalidateStickerCache } from "../actions.js"
import { loadCatchUpState, resolveCatchUpStorePath } from "../catchup-store.js"
import { openCompanyMemory } from "../company-memory.js"
import { resolveConfig } from "../config.js"
import {
	createGatewayAdapter,
	createTelegramModerationTool,
	setTelegramUserbotRuntime,
} from "../index.js"
import { recordLinkedReply } from "../link-receipt.js"
import { loadModerationStore, resolveModerationPaths } from "../moderation.js"
import { isExplicitSpamPitch, shouldReviewForModeration } from "../moderation-review.js"
import { moderationTurn } from "../moderation-turn.js"
import { askReviewTarget } from "../reply-offers.js"
import { guardResearchTool } from "../research-helper.js"
import { openSocialMemory } from "../social-memory.js"
import type { SpamBotProfileInput } from "../spam-bots.js"
import { drawings } from "../sticker-drawings.js"

const group = "-42"
const channel = "telegram-userbot"
const request = "замуть @username на час"
const pitch = "Подработка без вложений, пиши мне в лс"
const question = "а какой цвет?"
const prioritySenders = { owner: "7", reviewer: "8", moderator: "9" }
const gameWaitMs = 7000

function discussionFixture() {
	const channelId = bigInt(1234567890)
	const peerId = new Api.PeerChannel({ channelId })
	const source = new Api.PeerChannel({ channelId: bigInt(1987654321) })
	const date = Math.floor(Date.now() / 1000)
	const post = new Api.Message({
		id: 70,
		date,
		peerId,
		fromId: source,
		fwdFrom: new Api.MessageFwdHeader({ fromId: source, channelPost: 315, date }),
		message: "Постер второго сезона",
	})
	const rows = new Map([[post.id, post]])
	for (const id of [71, 72, 73]) {
		rows.set(
			id,
			new Api.Message({
				id,
				date,
				peerId,
				fromId: new Api.PeerUser({ userId: bigInt(id === 72 ? 99 : 28) }),
				out: id === 72,
				replyTo: id === 73 ? undefined : new Api.MessageReplyHeader({ replyToMsgId: post.id }),
				message: id === 73 ? "обычный разговор" : "это второй сезон",
			}),
		)
	}
	return {
		chatId: `-100${channelId}`,
		peerId,
		inputChat: new Api.InputPeerChannel({ channelId, accessHash: bigInt(123) }),
		rows,
	}
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 4000) {
	const deadline = Date.now() + timeoutMs
	while (!(await check())) {
		if (Date.now() > deadline) assert.fail("Timed out waiting for the synthetic gateway")
		await delay(5)
	}
}

type RoomPolicy = {
	declineTasksFrom?: string[]
	declineBulkTasks?: boolean
	participationCooldownMs?: number
	publicationTest?: boolean
	groupOperations?: boolean
	warnOnClarificationBy?: "moderator"
	silentSelfWarn?: boolean
	ignoredBotCommands?: string[]
	banMarkedPersonalChannel?: boolean
	markedNonParticipant?: boolean
	markedChannelTitle?: string
	markedChannelAbout?: string
	markedAuthorBio?: string
	markedAuthorName?: string
	markedAuthorLastName?: string
	markedAuthorCommonChats?: number
	markedAuthorPremium?: boolean
	markedNoChannel?: boolean
	history?: boolean
	blockedIds?: number[]
	crocodileAdmins?: number[]
}

type JudgeIntent = { spam_bot: boolean; confidence?: number; reason?: string }
type SpamJudgeBehavior = (facts: SpamBotProfileInput) => JudgeIntent | Promise<JudgeIntent>

async function start(
	t: TestContext,
	allowFrom = ["7", "8", "9"],
	moderation = true,
	direct = false,
	debounceMs = 0,
	beforeAnswer?: () => Promise<void>,
	memory = false,
	pacing = false,
	threshold = 1,
	replyToChannelComments?: boolean,
	monotonicReceipts = false,
	deleteAdminBotByReply = false,
	crocodile = false,
	always = false,
	seedGift = false,
	spamScenario:
		| boolean
		| "staff"
		| { trigger: string; gate: Promise<void>; detached?: boolean; staleOnce?: boolean } = false,
	roomPolicy: RoomPolicy = {},
	spamJudge?: SpamJudgeBehavior,
) {
	const cleanSpamAfterBan = Boolean(spamScenario)
	let inBanList = spamScenario === true
	let banUntil = 0
	let staleOnce = typeof spamScenario === "object" && spamScenario.staleOnce
	const staffActions: string[] = []
	const profileCalls: string[] = []
	const boundPosts: number[] = []
	const discussion =
		replyToChannelComments === undefined && !crocodile ? undefined : discussionFixture()
	const bot = new Api.User({
		id: bigInt(66),
		bot: true,
		accessHash: bigInt.one,
		username: crocodile ? "Crocodile_Game_Bot" : undefined,
	})
	const gameGroup = crocodile
		? { crocodileEnabled: true, allowCrocodileLeader: true, crocodileBotId: String(bot.id) }
		: {}
	const deletions: number[] = []
	const bannedAuthor = new Api.User({
		id: bigInt(17),
		accessHash: bigInt.one,
		firstName: roomPolicy.markedAuthorName ?? "Автор",
		lastName: roomPolicy.markedAuthorLastName,
		premium: roomPolicy.markedAuthorPremium ?? false,
	})
	const markedChannel = new Api.Channel({
		id: bigInt(88776655),
		broadcast: true,
		accessHash: bigInt(-987),
		title: roomPolicy.markedChannelTitle ?? "Фото 18+",
		photo: new Api.ChatPhotoEmpty(),
		date: 1,
	})
	const checkedBans: string[] = []
	if (cleanSpamAfterBan && discussion) {
		const source = new Api.PeerChannel({ channelId: bigInt(1987654321) })
		const date = Math.floor(Date.now() / 1000)
		for (const id of [78, 79])
			discussion.rows.set(
				id,
				new Api.Message({
					id,
					date,
					peerId: discussion.peerId,
					fromId: source,
					fwdFrom: new Api.MessageFwdHeader({ fromId: source, channelPost: 315 + id, date }),
					message: "Расписание премьер",
				}),
			)
	}
	const leaderCallbacks: Api.messages.GetBotCallbackAnswer[] = []
	const buttonReads: number[] = []
	const gamePrompts: { hint: string; previous: string[]; history?: string[] }[] = []
	if (deleteAdminBotByReply && discussion) {
		for (const id of [74, 75, 76])
			discussion.rows.set(
				id,
				new Api.Message({
					id,
					date: Math.floor(Date.now() / 1000),
					peerId: discussion.peerId,
					fromId: new Api.PeerUser({ userId: bot.id }),
					message: id === 74 ? "бонусы в игре" : "следующий раунд",
				}),
			)
	}
	const chat = direct ? "7" : (discussion?.chatId ?? group)
	const inputChat = direct
		? new Api.InputPeerUser({ userId: bigInt(7), accessHash: bigInt(777) })
		: (discussion?.inputChat ?? new Api.InputPeerChat({ chatId: bigInt(42) }))
	const workspace = await mkdtemp(join(tmpdir(), "yuki-social-"))
	const dmRooms =
		direct && discussion && roomPolicy.banMarkedPersonalChannel
			? {
					[discussion.chatId]: {
						allowFrom: ["*"],
						moderation,
						cleanSpamAfterBan,
						replyToChannelComments,
						...roomPolicy,
					},
				}
			: {}
	const cfg = {
		agents: { entries: { userbot: { workspace } } },
		commands: { allowFrom: { [channel]: allowFrom } },
		channels: {
			[channel]: {
				apiId: 1,
				groupOperations: roomPolicy.groupOperations,
				declineTasksFrom: roomPolicy.declineTasksFrom,
				apiHash: "fixture",
				sessionString: "fixture",
				prioritySenders,
				allowFrom: ["7", "8"],
				socialMemory: { enabled: memory },
				groups: direct
					? dmRooms
					: {
							[chat]: {
								allowFrom: ["*"],
								moderation,
								replyToChannelComments,
								deleteAdminBotByReply,
								cleanSpamAfterBan,
								...gameGroup,
								...roomPolicy,
							},
						},
			},
		},
	}
	const accountId = "social-test"
	if (roomPolicy.declineBulkTasks || roomPolicy.declineTasksFrom) {
		invalidateStickerCache(accountId)
		t.after(() => invalidateStickerCache(accountId))
	}
	const publications = roomPolicy.publicationTest
		? [
				{ id: "-10022222", handle: "my_edits", style: "main", automatic: true },
				{ id: "-10033333", handle: "my_fun", style: "casual", automatic: true },
			]
		: []
	if (roomPolicy.publicationTest) Object.assign(cfg.channels[channel], { publications })
	if (seedGift && discussion) {
		const c = await openCompanyMemory({ workspaceDir: workspace, accountId, retentionDays: 180 })
		await c.manage({
			senderId: "7",
			chatId: "7",
			role: "owner",
			text: "запомни для всех что Куратор подарил тебе розовую лапку",
		})
		for (const [id, parent, message] of [
			[80, 70, "а кто тебе лапку подарил"],
			[81, 80, "я думала это ты ему"],
		] as const) {
			discussion.rows.set(
				id,
				new Api.Message({
					id,
					date: Math.floor(Date.now() / 1000),
					peerId: discussion.peerId,
					fromId: new Api.PeerUser({ userId: bigInt(99) }),
					out: true,
					replyTo: new Api.MessageReplyHeader({ replyToMsgId: parent, replyToTopId: 70 }),
					message,
				}),
			)
		}
	}
	const store = resolveCatchUpStorePath(workspace)
	const controller = new AbortController()
	const errors: string[] = []
	const actions: string[] = []
	const expressions: { kind: string; id?: number }[] = []
	let raw: ((event: unknown) => Promise<void>) | undefined
	const typing: (number | undefined)[] = []
	const turns: Record<string, unknown>[] = []
	const sent: string[] = []
	const sentAt: number[] = []
	const split: (boolean | undefined)[] = []
	const native: (Api.TypeMessageEntity[] | undefined)[] = []
	const lookups: string[] = []
	const forwardedChecks: string[][] = []
	const quoted: Array<string | null | undefined> = []
	const topics: Array<number | undefined> = []
	let receive: ((event: { message: Api.Message }) => Promise<void>) | undefined
	let status = {}
	let sequence = 100
	const client = {
		connected: true,
		downloadMedia: async () => Buffer.from([255, 216, 255, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]),
		uploadFile: async () => new Api.InputFile({} as never),
		getDialogs: async () => [],
		getMe: async () => new Api.User({ id: bigInt(99), firstName: "Юки", username: "test_yuki" }),
		getInputEntity: async (peer: unknown) =>
			direct &&
			discussion &&
			peer instanceof Api.PeerChannel &&
			peer.channelId.equals(discussion.peerId.channelId)
				? discussion.inputChat
				: cleanSpamAfterBan && (peer === "7" || peer === "8" || peer === "9" || peer === "17")
					? new Api.InputPeerUser({ userId: bigInt(peer), accessHash: bigInt.one })
					: cleanSpamAfterBan && peer instanceof Api.PeerUser && peer.userId.equals(bannedAuthor.id)
						? new Api.InputPeerUser({ userId: peer.userId, accessHash: bigInt.one })
						: crocodile && typeof peer === "string" && /^[1-9]\d*$/u.test(peer)
							? new Api.InputPeerUser({ userId: bigInt(peer), accessHash: bigInt.one })
							: inputChat,
		getEntity: async (peer: unknown) => {
			if (roomPolicy.publicationTest && peer === "@my_edits")
				return new Api.Channel({
					broadcast: true,
					id: bigInt(22222),
					username: "my_edits",
					accessHash: bigInt.one,
					creator: true,
				} as never)
			if (cleanSpamAfterBan && peer === "17") return bannedAuthor
			if ((deleteAdminBotByReply || crocodile || cleanSpamAfterBan) && discussion) {
				if (
					cleanSpamAfterBan &&
					peer instanceof Api.PeerUser &&
					peer.userId.equals(bannedAuthor.id)
				)
					return bannedAuthor
				if (peer instanceof Api.PeerUser && peer.userId.equals(bot.id)) return bot
				if (peer === chat)
					return new Api.Channel({
						id: discussion.peerId.channelId,
						megagroup: true,
						title: "Тест",
						photo: new Api.ChatPhotoEmpty(),
						date: 1,
					})
			}
			return peer === "@sample_user"
				? new Api.User({ id: bigInt(12), username: "sample_user" })
				: { title: "Тест" }
		},
		getMessages: async (
			peer: unknown,
			query: { ids?: number[]; limit?: number; offsetId?: number },
		) => {
			if (discussion) {
				// GramJS keeps one slot per requested ID, including erased messages.
				if (cleanSpamAfterBan && query?.ids) return query.ids.map((id) => discussion.rows.get(id))
				if (roomPolicy.history && !query?.ids) {
					return [...discussion.rows.values()]
						.filter((row) => row && (!query.offsetId || row.id < query.offsetId))
						.sort((a, b) => b.id - a.id)
						.slice(0, query.limit ?? 50)
				}
				if (roomPolicy.blockedIds?.some((id) => query?.ids?.includes(id))) return []
				const rows = (query?.ids ?? []).flatMap((id) => discussion.rows.get(id) ?? [])
				if (crocodile && peer === inputChat) {
					for (const row of rows) {
						if (row.sender === bot) buttonReads.push(row.id)
					}
				}
				return rows
			}
			if (!direct && query?.ids?.[0] === 80)
				return [{ out: false, senderId: 28, message: "другому человеку" }]
			if (!direct && query?.ids?.[0] === 81)
				return [{ out: true, senderId: 99, message: "моя реплика" }]
			return direct && query?.ids ? [{ out: true, senderId: 99, message: "а ты чо не спишь" }] : []
		},
		addEventHandler: (fn: typeof receive, event: unknown) => {
			if (event instanceof NewMessage) receive = fn
			else if (event instanceof Raw) raw = fn as typeof raw
		},
		removeEventHandler: () => {},
		invoke: async (rpc: { className: string }) => {
			if (roomPolicy.groupOperations && rpc instanceof Api.photos.UploadProfilePhoto) {
				profileCalls.push("set-photo")
				return new Api.photos.Photo({ photo: new Api.Photo({ id: bigInt(1) } as never), users: [] })
			}
			if (roomPolicy.banMarkedPersonalChannel && rpc instanceof Api.users.GetFullUser) {
				profileCalls.push(rpc.className)
				assert.ok(rpc.id instanceof Api.InputUser)
				assert.ok(rpc.id.userId.equals(bannedAuthor.id))
				return new Api.users.UserFull({
					fullUser: new Api.UserFull({
						id: bannedAuthor.id,
						personalChannelId: roomPolicy.markedNoChannel ? undefined : markedChannel.id,
						...(roomPolicy.markedAuthorBio !== undefined
							? { about: roomPolicy.markedAuthorBio }
							: {}),
						settings: new Api.PeerSettings({}),
						notifySettings: new Api.PeerNotifySettings({}),
						commonChatsCount: roomPolicy.markedAuthorCommonChats ?? 1,
					}),
					users: [bannedAuthor],
					chats: roomPolicy.markedNoChannel ? [] : [markedChannel],
				})
			}
			if (roomPolicy.banMarkedPersonalChannel && rpc instanceof Api.channels.GetChannels) {
				profileCalls.push(rpc.className)
				assert.equal(rpc.id.length, 1)
				const input = rpc.id[0]
				assert.ok(input instanceof Api.InputChannel && input.channelId.equals(markedChannel.id))
				assert.ok(input.accessHash.equals(markedChannel.accessHash!))
				return new Api.messages.Chats({ chats: [markedChannel] })
			}
			if (roomPolicy.banMarkedPersonalChannel && rpc instanceof Api.channels.GetFullChannel) {
				return new Api.messages.ChatFull({
					fullChat: new Api.ChannelFull({
						id: markedChannel.id,
						about: roomPolicy.markedChannelAbout ?? "",
					} as never),
					chats: [markedChannel],
					users: [],
				})
			}
			if (cleanSpamAfterBan && rpc instanceof Api.channels.GetMessages) {
				assert.equal(rpc.channel, inputChat)
				return {
					messages: rpc.id.map((x) => {
						assert.ok(x instanceof Api.InputMessageID)
						return (
							discussion?.rows.get(x.id) ??
							new Api.MessageEmpty({ id: x.id, peerId: discussion?.peerId })
						)
					}),
				}
			}
			if (cleanSpamAfterBan && rpc instanceof Api.channels.EditBanned) {
				staffActions.push(rpc.bannedRights.untilDate ? "change" : "ban")
				banUntil = rpc.bannedRights.untilDate
				if (roomPolicy.banMarkedPersonalChannel) {
					assert.ok(rpc.channel instanceof Api.InputPeerChannel)
					assert.ok(rpc.channel.channelId.equals(discussion!.peerId.channelId))
					assert.ok(rpc.participant instanceof Api.InputPeerUser)
				} else {
					assert.ok(
						rpc.channel instanceof Api.Channel &&
							rpc.channel.id.equals(discussion!.peerId.channelId),
					)
					if (banUntil) assert.ok(rpc.participant instanceof Api.InputPeerUser)
					else assert.ok(rpc.participant instanceof Api.InputUser)
				}
				assert.ok(rpc.participant.userId.equals(bannedAuthor.id))
				assert.equal(rpc.bannedRights.viewMessages, true)
				inBanList = true
				return {}
			}
			if (crocodile && rpc instanceof Api.messages.GetBotCallbackAnswer) {
				assert.equal(rpc.peer, inputChat)
				leaderCallbacks.push(rpc)
				return new Api.messages.BotCallbackAnswer({ cacheTime: 0, message: "Подтверждение" })
			}
			if (
				(deleteAdminBotByReply || cleanSpamAfterBan || crocodile) &&
				rpc instanceof Api.channels.GetParticipant
			) {
				const self = rpc.participant instanceof Api.InputPeerSelf
				if (
					spamScenario === "staff" &&
					rpc.participant instanceof Api.InputPeerUser &&
					["7", "8", "9"].includes(String(rpc.participant.userId))
				)
					return {
						participant: new Api.ChannelParticipant({ userId: rpc.participant.userId, date: 1 }),
						users: [],
					}
				if (
					cleanSpamAfterBan &&
					rpc.participant instanceof Api.InputPeerUser &&
					rpc.participant.userId.equals(bannedAuthor.id)
				) {
					if (rpc.channel instanceof Api.Channel)
						assert.ok(rpc.channel.id.equals(discussion!.peerId.channelId))
					else assert.equal(rpc.channel, inputChat)
					if (!inBanList && roomPolicy.markedNonParticipant)
						throw Object.assign(Error("400: USER_NOT_PARTICIPANT"), {
							code: 400,
							errorMessage: "USER_NOT_PARTICIPANT",
						})
					checkedBans.push(String(rpc.participant.userId))
					if (!inBanList || staleOnce) {
						if (inBanList) staleOnce = false
						return {
							participant: new Api.ChannelParticipant({ userId: bannedAuthor.id, date: 1 }),
							users: [bannedAuthor],
						}
					}
					return {
						participant: new Api.ChannelParticipantBanned({
							peer: new Api.PeerUser({ userId: bannedAuthor.id }),
							date: Math.floor(Date.now() / 1000),
							kickedBy: spamScenario === "staff" ? bigInt(99) : bigInt.one,
							bannedRights: new Api.ChatBannedRights({ viewMessages: true, untilDate: banUntil }),
						}),
						users: [bannedAuthor],
					}
				}
				if (!self && crocodile) {
					assert.ok(rpc.participant instanceof Api.InputPeerUser)
					const userId = rpc.participant.userId
					return {
						participant: roomPolicy.crocodileAdmins?.some((id) => bigInt(id).equals(userId))
							? new Api.ChannelParticipantAdmin({
									userId,
									promotedBy: bigInt.one,
									date: 1,
									adminRights: new Api.ChatAdminRights({}),
								})
							: new Api.ChannelParticipant({ userId, date: 1 }),
						users: [],
					}
				}
				if (!self)
					assert.ok(
						rpc.participant instanceof Api.InputPeerUser && rpc.participant.userId.equals(bot.id),
					)
				return {
					participant: new Api.ChannelParticipantAdmin({
						userId: self ? bigInt(99) : bot.id,
						promotedBy: bigInt.one,
						date: 1,
						adminRights: new Api.ChatAdminRights({
							deleteMessages: self,
							banUsers: self && spamScenario === "staff",
						}),
					}),
					users: [bot],
				}
			}
			if (rpc instanceof Api.messages.SendReaction) {
				expressions.push({ kind: "reaction", id: Number(rpc.msgId) })
				return {}
			}
			if (rpc instanceof Api.messages.GetAllStickers)
				return { sets: [{ id: bigInt(1), accessHash: bigInt(1), title: "cats" }] }
			if (
				(roomPolicy.declineBulkTasks || roomPolicy.declineTasksFrom) &&
				rpc instanceof Api.messages.GetStickerSet &&
				rpc.stickerset instanceof Api.InputStickerSetShortName
			) {
				const name = rpc.stickerset.shortName
				const available = drawings.filter((d) => d.pack === name)
				return {
					set: { id: bigInt(available[0].setId), title: name, shortName: name },
					documents: available.map(
						(d) =>
							new Api.Document({
								id: bigInt(d.id),
								fileReference: Buffer.from([1]),
								mimeType: "image/webp",
								attributes: [
									new Api.DocumentAttributeSticker({
										alt: "😐",
										stickerset: new Api.InputStickerSetID({
											id: bigInt(d.setId),
											accessHash: bigInt.one,
										}),
									}),
								],
							} as never),
					),
				}
			}
			if (rpc instanceof Api.messages.GetStickerSet)
				return {
					documents: [
						new Api.Document({
							id: bigInt(7),
							attributes: [new Api.DocumentAttributeSticker({ alt: "😺" } as never)],
						} as never),
					],
				}
			if (pacing && rpc instanceof Api.messages.SetTyping) {
				typing.push(typeof rpc.topMsgId === "number" ? rpc.topMsgId : undefined)
				return {}
			}
			if (!(rpc instanceof Api.messages.ReadHistory)) actions.push(rpc.className)
			return {}
		},
		deleteMessages: async (peer: unknown, ids: number[], opts: unknown) => {
			if (!deleteAdminBotByReply && !cleanSpamAfterBan) actions.push("unexpected delete")
			// Record every attempt, even when a duplicate would fail the fixture checks.
			deletions.push(...ids)
			assert.equal(peer, inputChat)
			assert.deepEqual(opts, { revoke: true })
			if (cleanSpamAfterBan) {
				if (spamScenario === "staff") staffActions.push(`delete ${ids.join(",")}`)
				else assert.ok(inBanList)
				assert.ok(checkedBans.length)
				for (const id of ids) {
					assert.equal(String(discussion?.rows.get(id)?.senderId), String(bannedAuthor.id))
					assert.equal(discussion?.rows.delete(id), true)
				}
			} else assert.equal(ids.length, 1)
			return [new Api.messages.AffectedMessages({ pts: 1, ptsCount: ids.length })]
		},
		sendMessage: async (peer: unknown, options: { message: string; replyTo: number }) => {
			if (
				roomPolicy.publicationTest &&
				peer instanceof Api.InputPeerChannel &&
				String(peer.channelId) === "22222"
			) {
				profileCalls.push(options.message)
				return { id: 1234, chatId: "-10022222" }
			}
			if (spamScenario !== "staff") return actions.push("sendMessage")
			assert.equal(peer, inputChat)
			staffActions.push(`reply ${options.replyTo} ${options.message}`)
			const id = ++sequence
			if (discussion)
				discussion.rows.set(
					id,
					new Api.Message({
						id,
						date: Math.floor(Date.now() / 1000),
						peerId: discussion.peerId,
						fromId: new Api.PeerUser({ userId: bigInt(99) }),
						out: true,
						message: String(options.message),
						replyTo: new Api.MessageReplyHeader({ replyToMsgId: Number(options.replyTo) }),
					}),
				)
			return { id }
		},
		sendFile: async (_peer: unknown, options: { replyTo?: number }) => {
			expressions.push({ kind: "sticker", id: options.replyTo })
			return { id: 510 }
		},
		disconnect: async () => {},
		destroy: async () => {},
	} as unknown as TelegramClient
	const judgeRequests: SpamBotProfileInput[] = []
	const judgeOptions: Record<string, unknown>[] = []
	const guess: PluginRuntime["llm"]["complete"] = async (request) => {
		if (request.purpose === "yuki-spam-bot-judge") {
			const facts = JSON.parse(request.messages[0].content) as SpamBotProfileInput
			const options = request as typeof request & { responseFormat?: unknown; model?: string }
			judgeRequests.push(facts)
			judgeOptions.push({
				agentId: request.agentId,
				reasoning: request.reasoning,
				responseFormat: options.responseFormat,
				maxTokens: request.maxTokens,
				temperature: request.temperature,
				systemPrompt: request.systemPrompt,
				messageCount: request.messages.length,
				model: options.model,
				signal: request.signal instanceof AbortSignal,
			})
			const intent = (await spamJudge?.(facts)) ?? {
				spam_bot: false,
				confidence: 0.2,
				reason: "no test judge configured",
			}
			return {
				agentId: "userbot",
				provider: "opencode-go",
				model: "deepseek-v4.1-flash",
				execution: { mode: "direct-provider", owner: { kind: "provider", id: "opencode-go" } },
				text: JSON.stringify(intent),
				usage: {},
				stopReason: "stop",
				audit: { caller: { kind: "plugin" } },
			}
		}
		if (roomPolicy.publicationTest) {
			assert.equal(request.purpose, "yuki-requested-publication")
			return {
				agentId: "userbot",
				provider: "opencode-go",
				model: "deepseek-v4.1-flash",
				execution: { mode: "direct-provider", owner: { kind: "provider", id: "opencode-go" } },
				text: JSON.stringify({ text: "рендер опять убежал на кадр" }),
				usage: {},
				stopReason: "stop",
				audit: { caller: { kind: "plugin" } },
			}
		}
		assert.equal(request.purpose, "yuki-crocodile-guess")
		const clue = JSON.parse(request.messages[0].content) as (typeof gamePrompts)[number]
		gamePrompts.push(clue)
		const word = clue.hint.includes("единственное число") ? "ёжик" : "ёжики"
		return {
			agentId: "userbot",
			provider: "opencode-go",
			model: "deepseek-v4.1-flash",
			execution: { mode: "direct-provider", owner: { kind: "provider", id: "opencode-go" } },
			text: JSON.stringify({ guesses: [word] }),
			usage: {},
			audit: { caller: { kind: "plugin" } },
		}
	}
	setTelegramUserbotRuntime({
		config: { current: () => cfg },
		...(crocodile || roomPolicy.publicationTest || spamJudge ? { llm: { complete: guess } } : {}),
		channel: {
			media: {
				saveMediaBuffer: async (
					bytes: Buffer,
					_type: string,
					_dir: string,
					_limit: number,
					name: string,
				) => ({ id: "image", size: bytes.length, path: join(workspace, name) }),
			},
			routing: {
				resolveAgentRoute: () => ({ agentId: "userbot", sessionKey: "test", accountId }),
			},
			mentions: { buildMentionRegexes: () => [/(?:^|\s)юки(?!\p{L})/iu] },
			session: { resolveStorePath: () => workspace, readSessionUpdatedAt: () => undefined },
			reply: {
				resolveEnvelopeFormatOptions: () => ({}),
				formatAgentEnvelope: (input: { body: string }) => input.body,
				finalizeInboundContext: (input: unknown) => input,
			},
		},
	} as unknown as PluginRuntime)
	const gateway = createGatewayAdapter(
		async () => client,
		async ({ ctxPayload, deliver }) => {
			turns.push(ctxPayload as unknown as Record<string, unknown>)
			const ref = moderationTurn.getStore()?.groupOperation?.postRef
			if (ref) boundPosts.push(ref.messageId)
			if (
				typeof spamScenario === "object" &&
				ctxPayload.RawBody === spamScenario.trigger &&
				!inBanList
			) {
				assert.equal(ctxPayload.SenderId, "17")
				await spamScenario.gate
				const tool = createTelegramModerationTool(
					{ cfg: cfg as never, accountId, scope: { chatId: chat, senderId: "17" } },
					async ({ run }) =>
						run(client, { accountId, enabled: true, configured: true, config }, config),
				)
				const ban = () => tool.execute("fixture", { action: "ban-user", confirm: true })
				const result = await (spamScenario.detached ? moderationTurn.exit(ban) : ban())
				assert.equal(result.details.action, "ban-user")
				assert.deepEqual(result.details.spamCleanup, {
					status: "banned",
					deleted: 3,
					failed: false,
				})
				return
			}
			// Model the default in OpenClaw 2026.12.10. By the time the plugin sees
			// the payload, implicit and explicit current-message IDs look identical.
			const currentId = ctxPayload.MessageSidFull ?? ctxPayload.MessageSid
			const implicit =
				ctxPayload.ReplyThreading?.implicitCurrentMessage === "deny" ? undefined : currentId
			const plain = (text: string) => deliver({ text, replyToId: implicit })
			if (direct) {
				if (ctxPayload.CommandAuthorized === false) {
					assert.equal(moderationTurn.getStore()?.chatOnly, true)
					for (const toolName of [
						"message",
						"telegram_userbot",
						"exec",
						"sessions_spawn",
						"dispatch_action",
					]) {
						const result = guardResearchTool(
							{ toolName, params: {} },
							{ agentId: "userbot", sessionKey: "agent:userbot:telegram-userbot:direct:7" },
						)
						assert.ok(result && "block" in result && result.block)
					}
				}
				if (ctxPayload.RawBody === "https://t.me/c/1234567890/47 ответь ему") {
					const ref = moderationTurn.getStore()?.linkedReply
					assert.ok(ref)
					assert.ok(
						recordLinkedReply(
							ref,
							{ chatId: "-1001234567890", replyTo: 47 },
							"Message sent to -1001234567890 [#48]",
						),
					)
					await plain("ответила ему в орбите, а то распустился")
				}
				if (ctxPayload.RawBody === "юки" || ctxPayload.RawBody === "как дела")
					await beforeAnswer?.()
				const replies: Record<string, string> = {
					"👤Герой:\n#Лис\n\nКонтакты": "👤Character:\n#Fox\n\nContact",
					"Юки отправь пост одним сообщением сохрани форматирование":
						"👤Character:\n#Fox\n\nContact",
					"Текст\n\nКонтакты\n\nИ это на англ переведи": "Text\n\nContact",
					юки: "М?",
					"юки\nкак дела\nтвои": "Нормально",
					"как дела": "Нормально",
					"что тебе нравится": "мне нравятся головоломки",
					"как думаешь": "я бы выбрала синий",
					"расскажи о себе": "в группах\nлюблю второстепенных героев",
					твои: "лишний ответ",
					".rb\nой\nюки": "Мя.",
					"как дела твои": "Нормально.\nА ты чо не спишь?",
					"так я проснулся в 23": "Аа\nЧто делал всё это время?",
					"в какое время": "с тех пор как проснулся",
					"тебя дорабатываю": "Угу.",
					"а какие у тебя любимые стикеры": "где кошка хитро щурится",
					"что там с @sample_user":
						"канал подозрительный, так что могу скинуть её Куратору на проверку",
					"как патч": "могу поискать дату выхода",
					"а почему": "хочешь, объясню подробнее?",
					ясненько: "NO_REPLY",
				}
				const text = replies[String(ctxPayload.RawBody)]
				if (text) await plain(text)
				if (
					ctxPayload.RawBody === "давай" &&
					String(ctxPayload.GroupSystemPrompt).includes("выполни обещанную проверку")
				) {
					assert.equal(moderationTurn.getStore()?.disabled, true)
					lookups.push("release")
					await plain("в пятницу")
				}
				if (ctxPayload.RawBody === "ага") await plain("NO_REPLY")
				if (ctxPayload.RawBody === "ответь строго одним словом")
					await deliver({ text: "Привет.", replyToId: "88" })
				if (ctxPayload.RawBody === "ответь реплаем")
					await deliver({ text: "вот", replyToId: currentId })
			}
			if (ctxPayload.RawBody === "Юки, давай ты сама?") {
				assert.equal(moderationTurn.getStore()?.chatOnly, true)
				for (const toolName of ["exec", "message", "sessions_spawn", "telegram_userbot"]) {
					const decision = guardResearchTool(
						{ toolName, params: {} },
						{ agentId: "userbot", sessionKey: "agent:userbot:telegram-userbot:group:-42" },
					)
					assert.ok(decision && "block" in decision && decision.block)
				}
				await plain("<decline_task>")
			}
			if (ctxPayload.RawBody === "Юки скинь третье видео") {
				const file = join(workspace, "fake-clip.bin")
				await writeFile(file, "<!doctype html><html><title>Login</title></html>")
				await deliver({ text: "вот видео", mediaUrl: file })
				await plain("отправила")
			}
			if (ctxPayload.RawBody === "Юки, ты тут про старый том?") {
				await plain("word ".repeat(1200))
				await plain("extra text")
			}
			if (ctxPayload.RawBody === "Юки, объясни подробнее про парсер") {
				await plain("подробность ".repeat(400))
			}
			if (ctxPayload.RawBody === "Юки, помоги выбрать") {
				await beforeAnswer?.()
				await plain(question)
			}
			if (ctxPayload.RawBody === "Юки, а про меня?") {
				await beforeAnswer?.()
				await plain("если про тебя:\nтебе нравится спорить\nиногда\nсовсем\nчуть")
			}
			if (ctxPayload.RawBody === "Юки, проверь варны @username") await plain("уточни ник")
			if (ctxPayload.RawBody === "Юки, проверка подсказки")
				await plain(
					"You are not authorized to use this owner-only command.\nAsk the operator to set commands.ownerAllowFrom.",
				)
			if (ctxPayload.RawBody === "Юки, когда патч") await plain("могу поискать дату выхода")
			if (ctxPayload.RawBody === "какой выбрать цвет?") {
				await beforeAnswer?.()
				await plain("синий")
			}
			if (ctxPayload.RawBody === "какой цвет лучше?") await plain("зелёный")
			if (discussion) {
				if (ctxPayload.RawBody === "Юки, отзовись") await plain("я тут")
				if (ctxPayload.RawBody === "я тут") await plain("а я здесь")
				if (ctxPayload.RawBody === "а я здесь") await plain("лишний ответ")
				if (cleanSpamAfterBan && ctxPayload.RawBody === "юки") await plain("да?")
				if (ctxPayload.RawBody === "Юки, какой вариант?") {
					await beforeAnswer?.()
					await plain("Ежик!")
				}
				if (
					ctxPayload.RawBody === "из магазина заказала модель" ||
					ctxPayload.RawBody === "ребята, можете порекомендовать фильм\nна вечер что-нибудь"
				) {
					await beforeAnswer?.()
					await plain(
						ctxPayload.RawBody.startsWith("ребята") ? "мне нравится пикник" : "ого дождалась",
					)
				}
				if (ctxPayload.RawBody === "зато по скидке") await plain("ещё и дёшево")
				if (ctxPayload.RawBody === "ты тупвя") {
					await beforeAnswer?.()
					await plain("а кого ты имела в виду?")
				}
				if (ctxPayload.RawBody === "я про тех кто на картинке слева") await plain("там кот")
				if (ctxPayload.RawBody === "не то") {
					await beforeAnswer?.()
					await plain("а ссылку пришлёшь?")
				}
				if (ctxPayload.RawBody === "юки подготовь текст для публикации") {
					await plain("начинаем в семь")
					await plain("захватите чай")
				}
				if (ctxPayload.RawBody === "несколько миллионов") {
					await beforeAnswer?.()
					await plain("запоздалая шутка")
				}
				if (ctxPayload.RawBody === "season 2 or 3?") await plain("второй")
				if (ctxPayload.RawBody === "а сколько серий?") await plain("пока не знаю")
				if (ctxPayload.RawBody === "Юки, что известно?") {
					await deliver({ text: "второй\nпостер уже есть", replyToId: "73" })
					await plain("трейлер пока не видела")
				}
				if (ctxPayload.RawBody === "Классное аниме") await plain("да, и бои там бодрые")
			}
		},
		async ({ text, replyToId, threadId, splitParts, formattingEntities }) => {
			const messageId = monotonicReceipts ? ++sequence : 1001 + sent.length
			sent.push(text)
			sentAt.push(performance.now())
			split.push(splitParts)
			native.push(formattingEntities)
			quoted.push(replyToId)
			topics.push(threadId)
			if ((crocodile || cleanSpamAfterBan || roomPolicy.publicationTest) && discussion) {
				discussion.rows.set(
					messageId,
					new Api.Message({
						id: messageId,
						date: Math.floor(Date.now() / 1000),
						peerId: discussion.peerId,
						fromId: new Api.PeerUser({ userId: bigInt(99) }),
						out: true,
						replyTo:
							monotonicReceipts && replyToId
								? new Api.MessageReplyHeader({ replyToMsgId: Number(replyToId) })
								: undefined,
						message: text,
					}),
				)
			}
			return {
				channel,
				messageId: String(messageId),
				chatId: chat,
				timestamp: Date.now(),
			}
		},
		async ({ chatId, content, stillCurrent }) => {
			assert.ok(stillCurrent())
			assert.equal(content.kind, "text")
			forwardedChecks.push([chatId, content.text])
			return "sent"
		},
	)
	const config = resolveConfig({
		prioritySenders,
		publications,
		groupOperations: roomPolicy.groupOperations,
		declineTasksFrom: roomPolicy.declineTasksFrom,
		replyPacing: {
			enabled: pacing,
			...(discussion ? { maxGroupSec: 0, ...(direct ? { maxDirectSec: 0 } : {}) } : {}),
		},
		socialMemory: { enabled: memory },
		autonomy: { enabled: memory, chats: [chat] },
		allowFrom: direct || roomPolicy.groupOperations ? ["7", "8"] : [],
		mediaRetentionDays: 0,
		inboundDebounceMs: debounceMs,
		groups: direct
			? { "-1001234567890": { allowFrom: ["*"] }, ...dmRooms }
			: {
					[chat]: {
						replyToChannelComments,
						deleteAdminBotByReply,
						cleanSpamAfterBan,
						participation: always ? "always" : "smart",
						participationChance: 1,
						participationThreshold: threshold,
						allowFrom: ["*"],
						moderation,
						...gameGroup,
						...roomPolicy,
					},
				},
	})
	const run = gateway.startAccount!({
		cfg,
		account: { accountId, enabled: true, configured: true, config },
		abortSignal: controller.signal,
		setStatus: (value: object) => {
			status = value
		},
		getStatus: () => status,
		log: { error: (s: string) => errors.push(s), warn: (s: string) => errors.push(s) },
	} as never)
	t.after(async () => {
		controller.abort()
		try {
			await run
			assert.deepEqual(errors, [])
			assert.deepEqual(actions, [], "no automatic client actions, including command replies")
		} finally {
			await rm(workspace, { recursive: true, force: true })
		}
	})
	await until(() => !!receive)

	async function push(senderId: number, message: string, extra = {}) {
		const id = ++sequence
		const gameNotice = crocodile && String(senderId) === String(bot.id)
		const synthetic = Object.create(
			Api.Message.prototype,
			Object.getOwnPropertyDescriptors({
				id,
				message,
				chatId: chat,
				senderId,
				fromId: new Api.PeerUser({ userId: bigInt(senderId) }),
				date: Math.floor(Date.now() / 1000),
				sender: gameNotice ? bot : new Api.User({ id: bigInt(senderId), firstName: "Куратор" }),
				peerId: direct
					? new Api.PeerUser({ userId: bigInt(7) })
					: (discussion?.peerId ?? new Api.PeerChat({ chatId: bigInt(42) })),
				inputChat,
				...extra,
			}),
		)
		if (gameNotice || cleanSpamAfterBan) discussion?.rows.set(id, synthetic)
		assert.ok(receive)
		await receive({ message: synthetic })
		return id
	}
	async function checkpoint(id: number) {
		// Even skipped turns are checkpointed after the debounce and queue have drained.
		await until(
			async () => {
				const { cursors, recent } = await loadCatchUpState(store)
				return cursors.get(chat) === id || recent.get(chat)?.has(id) === true
			},
			crocodile ? gameWaitMs : undefined,
		)
	}
	async function inbound(senderId: number, message: string, extra = {}) {
		await checkpoint(await push(senderId, message, extra))
	}
	return {
		inbound,
		deletions,
		checkedBans,
		staffActions,
		profileCalls,
		boundPosts,
		moderationStore: () => loadModerationStore(resolveModerationPaths(cfg as never).statePath),
		rows: discussion?.rows,
		expressions,
		emit: (event: unknown) => raw?.(event),
		push,
		checkpoint,
		turns,
		sent,
		sentAt,
		split,
		native,
		quoted,
		topics,
		typing,
		lookups,
		forwardedChecks,
		leaderCallbacks,
		buttonReads,
		gamePrompts,
		judgeRequests,
		judgeOptions,
		workspace,
	}
}

it("completes the group channel choice across two operators, chatter and a replay without a generic tool loop", async (t) => {
	const f = await start(
		t,
		["7", "8"],
		true,
		false,
		0,
		undefined,
		false,
		false,
		0,
		false,
		true,
		false,
		false,
		false,
		false,
		false,
		{ groupOperations: true, publicationTest: true },
	)
	await f.inbound(7, "юки запости шутку в канал студии")
	assert.match(f.sent[0], /основной.*щитпост/iu)
	assert.equal(f.sent.length, 1)
	assert.equal(f.profileCalls.length, 0)
	await f.inbound(33, "в основной", replyTo(102))
	assert.equal(f.profileCalls.length, 0)
	await f.inbound(8, "хихихи")
	await f.inbound(8, "в основной", replyTo(102))
	assert.deepEqual(f.profileCalls, ["рендер опять убежал на кадр"])
	assert.equal(f.sent.at(-1), "запостила в основной")
	await f.inbound(8, "в основной", replyTo(102))
	assert.equal(f.profileCalls.length, 1)
})
it("keeps a posted message address on a receipt, link or hidden URL and forwards free-form edits to the model", async (t) => {
	const f = await start(
		t,
		["7", "8"],
		false,
		false,
		70,
		undefined,
		false,
		false,
		1,
		false,
		true,
		false,
		false,
		false,
		false,
		false,
		{ groupOperations: true, publicationTest: true },
	)
	await f.inbound(7, "юки опубликуй в @my_edits: рендер опять убежал на кадр")
	assert.equal(f.sent.length, 1)
	await f.inbound(7, "ой последнее предложение покороче сделай", replyTo(102))
	assert.deepEqual(f.boundPosts, [1234])
	await f.inbound(8, "а теперь перепиши концовку", replyTo(102))
	assert.deepEqual(f.boundPosts, [1234])
	await f.inbound(7, "как тебе концовка? https://t.me/my_edits/31")
	assert.deepEqual(f.boundPosts, [1234, 31])
	await f.inbound(7, "юки переведи подпись этого поста и обнови её", {
		entities: [
			new Api.MessageEntityTextUrl({ offset: 28, length: 5, url: "https://t.me/my_edits/32" }),
		],
	})
	assert.deepEqual(f.boundPosts, [1234, 31, 32])
	assert.match(String(f.turns.at(-1)?.GroupSystemPrompt), /read-post.*edit-post/su)
	await f.inbound(33, "юки перепиши конец https://t.me/my_edits/33")
	assert.deepEqual(f.boundPosts, [1234, 31, 32])
	const request = "юки последнюю строчку покороче бы"
	const link = "https://t.me/my_edits/34"
	const before = f.turns.length
	const first = await f.push(7, request)
	const second = await f.push(7, link, {
		media: new Api.MessageMediaWebPage({ webpage: new Api.WebPageEmpty({ id: bigInt.one }) }),
		entities: [new Api.MessageEntityUrl({ offset: 0, length: link.length })],
	})
	await Promise.all([f.checkpoint(first), f.checkpoint(second)])
	assert.equal(f.turns.length, before + 1)
	assert.equal(f.turns.at(-1)?.RawBody, [request, link].join("\n"))
	assert.deepEqual(f.boundPosts, [1234, 31, 32, 34])
	assert.equal(f.profileCalls.length, 1, "no automatic second publication")
})
it("handles an authorized group photo in the live gateway without granting profile access to other members or forwarded orders", async (t) => {
	const f = await start(
		t,
		["7", "8"],
		false,
		false,
		0,
		undefined,
		false,
		false,
		0,
		undefined,
		true,
		false,
		false,
		true,
		false,
		false,
		{ groupOperations: true },
	)
	const media = new Api.MessageMediaPhoto({ photo: new Api.Photo({ id: bigInt(5) } as never) })
	await f.inbound(8, "юки поставь на аву", { media })
	assert.deepEqual(f.profileCalls, ["set-photo"])
	assert.deepEqual(f.sent, ["поставила на аву"])
	await f.inbound(32, "юки поставь на аву", { media })
	await f.inbound(8, "юки поставь на аву", { media, fwdFrom: {} })
	assert.deepEqual(f.profileCalls, ["set-photo"])
})
function startDiscussion(t: TestContext, enabled = true, pacing = false) {
	// A zero smart threshold lets us distinguish a deliberate skip from a low score.
	return start(t, ["7"], true, false, 0, undefined, false, pacing, 0, enabled)
}

function startModeratedDiscussion(
	t: TestContext,
	policy: RoomPolicy,
	memory = false,
	spamJudge?: SpamJudgeBehavior,
) {
	return start(
		t,
		["7", "8", "9"],
		true,
		false,
		0,
		undefined,
		memory,
		false,
		1,
		true,
		true,
		false,
		false,
		false,
		false,
		"staff",
		policy,
		spamJudge,
	)
}

const replyTo = (replyToMsgId: number) => ({
	replyTo: new Api.MessageReplyHeader({ replyToMsgId }),
})

it("keeps a video attached across Yuki's reply and ignores unrelated follow-ups", async (t) => {
	const { inbound, rows, turns } = await startDiscussion(t, false)
	const parent = rows!.get(71)!
	const reply = rows!.get(72)!
	parent.message = ""
	parent.media = new Api.MessageMediaDocument({
		document: new Api.Document({
			id: bigInt.one,
			accessHash: bigInt.one,
			fileReference: Buffer.alloc(0),
			dcId: 1,
			date: 1,
			mimeType: "video/mp4",
			size: bigInt(40_000_000),
			attributes: [new Api.DocumentAttributeVideo({ w: 320, h: 180, duration: 55 })],
			thumbs: [
				new Api.PhotoCachedSize({
					type: "m",
					w: 96,
					h: 96,
					bytes: Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64"),
				}),
			],
		}),
	})
	reply.replyTo = replyTo(71).replyTo
	reply.message = "у меня только текст"
	await inbound(8, "через коллаж посмотри", replyTo(72))
	assert.equal(turns.length, 1)
	assert.match(String(turns[0].BodyForAgent), /Видео из ветки.*только обложка/u)
	assert.equal(turns[0].RawBody, "через коллаж посмотри")
	assert.equal(turns[0].ReplyToId, "72")
	assert.deepEqual(
		(turns[0].media as { messageId: string; kind: string }[]).map((m) => [m.messageId, m.kind]),
		[["71", "image"]],
	)
	await inbound(8, "юки когда обновление", replyTo(72))
	assert.equal(turns.length, 2)
	assert.equal(turns[1].media, undefined)
	await inbound(8, "юки посмотри видео", { media: parent.media })
	assert.match(String(turns[2].BodyForAgent), /Входящее видео.*только обложка/u)
	const root = rows!.get(70)!
	root.media = parent.media
	await inbound(8, "юки лалала?", replyTo(70))
	assert.match(String(turns.at(-1)?.BodyForAgent), /Видео из ветки.*только обложка/u)
	assert.equal((turns.at(-1)!.media as { messageId: string }[])[0].messageId, "70")
	await inbound(8, "юки ты бы это станцевала?", replyTo(70))
	assert.match(String(turns.at(-1)?.BodyForAgent), /Видео из ветки/u)
	await inbound(8, "юки не смотри видео", replyTo(70))
	assert.equal(turns.at(-1)?.media, undefined)
	const question = rows!.get(73)!
	question.replyTo = replyTo(71).replyTo
	question.message = "юки это кто"
	Object.defineProperty(question, "senderId", { value: bigInt(8), configurable: true })
	const yuki = new Api.Message({
		id: 75,
		date: reply.date,
		peerId: reply.peerId,
		out: true,
		fromId: new Api.PeerUser({ userId: bigInt(99) }),
		message: "ты про автора?",
		replyTo: replyTo(73).replyTo,
	})
	rows!.set(75, yuki)
	await inbound(8, "Юки шо думаешь", replyTo(71))
	assert.match(String(turns.at(-1)?.BodyForAgent), /Видео из ветки/u)
	assert.equal((turns.at(-1)!.media as { messageId: string }[])[0].messageId, "71")
	await inbound(8, "юки это кто", replyTo(71))
	assert.match(String(turns.at(-1)?.BodyForAgent), /Видео из ветки.*только обложка/u)
	await inbound(8, "нет, посмотри видео", replyTo(75))
	assert.match(String(turns.at(-1)?.BodyForAgent), /Видео из ветки.*только обложка/u)
	assert.equal((turns.at(-1)!.media as { messageId: string }[])[0].messageId, "71")
})

it("checks a marked personal channel on a regular post comment and bans and removes it once without a model", async (t) => {
	const { push, checkpoint, profileCalls, staffActions, deletions, turns, rows } =
		await startModeratedDiscussion(t, { banMarkedPersonalChannel: true })
	const id = await push(17, "мне понравилась рисовка", replyTo(70))
	await checkpoint(id)
	assert.deepEqual(profileCalls, ["users.GetFullUser", "channels.GetChannels"])
	assert.deepEqual(staffActions, ["ban", `delete ${id}`])
	assert.deepEqual(deletions, [id])
	assert.equal(rows?.has(id), false)
	assert.equal(rows?.has(70), true)
	assert.deepEqual(turns, [])
})

it("bans and removes a marked non-participant channel commenter rejected by GetParticipant", async (t) => {
	const { push, checkpoint, profileCalls, staffActions, deletions, turns, rows, moderationStore } =
		await startModeratedDiscussion(t, {
			banMarkedPersonalChannel: true,
			markedNonParticipant: true,
		})
	const id = await push(17, "мне понравилась рисовка", replyTo(70))
	await checkpoint(id)
	assert.deepEqual(profileCalls, ["users.GetFullUser", "channels.GetChannels"])
	assert.deepEqual(staffActions, ["ban", `delete ${id}`])
	assert.deepEqual(deletions, [id])
	assert.equal(rows?.has(id), false)
	assert.equal(rows?.has(70), true)
	assert.deepEqual(turns, [])
	const history = (await moderationStore()).history
	assert.equal(history[0]?.action, "ban")
	assert.equal(history[0]?.targetId, "17")
	assert.equal(history[0]?.actorId, "yuki")
	assert.equal(history[0]?.reason, "18+ или спам-бот в привязанном канале")
})

it("skips personal channel checks for ordinary group talk and trusted commenters", async (t) => {
	const { inbound, profileCalls, staffActions, deletions, moderationStore } =
		await startModeratedDiscussion(t, { banMarkedPersonalChannel: true })
	await inbound(17, "мне понравилась рисовка")
	await inbound(17, "а музыка ещё лучше", replyTo(73))
	for (const id of [7, 8, 9]) await inbound(id, "мне тоже понравилось", replyTo(70))
	assert.deepEqual(profileCalls, [])
	assert.deepEqual(staffActions, [])
	assert.deepEqual(deletions, [])
	assert.deepEqual((await moderationStore()).history, [])
})

it("removes comments from NSFW and VPN spam-bot channels without a model turn", async (t) => {
	for (const [title, bio] of [
		["ИИ РАЗДЕНЕТ 👀", "Эксперт в своей области. Делюсь практическим опытом."],
		["твоя похотливая дырка", ""],
		["Byte VPN | попробуй", "для телефона, ноутбука и планшета"],
		["Byte VPN ⚡ 10 дней бесплатно", "для телефона, ноутбука и планшета"],
	]) {
		const {
			push,
			checkpoint,
			profileCalls,
			staffActions,
			deletions,
			turns,
			rows,
			moderationStore,
		} = await startModeratedDiscussion(t, {
			banMarkedPersonalChannel: true,
			markedChannelTitle: title,
			markedAuthorBio: bio,
		})
		const id = await push(17, "Звучит мило", replyTo(70))
		await checkpoint(id)
		assert.deepEqual(profileCalls, ["users.GetFullUser", "channels.GetChannels"], title)
		assert.deepEqual(staffActions, ["ban", `delete ${id}`], title)
		assert.deepEqual(deletions, [id], title)
		assert.equal(rows?.has(id), false, title)
		assert.deepEqual(turns, [], title)
		const history = (await moderationStore()).history
		assert.equal(history[0]?.action, "ban", title)
		assert.equal(history[0]?.targetId, "17", title)
		assert.equal(history[0]?.actorId, "yuki", title)
		assert.equal(history[0]?.reason, "18+ или спам-бот в привязанном канале", title)
	}
})

it("removes composite spam-bot comments with or without a benign channel and records the spam-bot reason", async (t) => {
	for (const scenario of [
		{
			label: "no channel",
			policy: {
				banMarkedPersonalChannel: true,
				markedNoChannel: true,
				markedAuthorName: "Элина",
				markedAuthorLastName: "Мартинова",
				markedAuthorCommonChats: 0,
				markedAuthorPremium: false,
			},
			text: "Ждать до 2027 года слишком долго.",
			calls: ["users.GetFullUser"],
		},
		{
			label: "benign linked channel with one common chat",
			policy: {
				banMarkedPersonalChannel: true,
				markedChannelTitle: "Мой канал",
				markedAuthorBio: "",
				markedAuthorName: "Алиса",
				markedAuthorCommonChats: 1,
				markedAuthorPremium: false,
			},
			text: "Ждать до 2027 года слишком долго.",
			calls: ["users.GetFullUser", "channels.GetChannels"],
		},
	] as const) {
		const {
			push,
			checkpoint,
			profileCalls,
			staffActions,
			deletions,
			turns,
			rows,
			moderationStore,
		} = await startModeratedDiscussion(t, scenario.policy)
		const id = await push(17, scenario.text, replyTo(70))
		await checkpoint(id)
		assert.deepEqual(profileCalls, scenario.calls, scenario.label)
		assert.deepEqual(staffActions, ["ban", `delete ${id}`], scenario.label)
		assert.deepEqual(deletions, [id], scenario.label)
		assert.equal(rows?.has(id), false, scenario.label)
		assert.deepEqual(turns, [], scenario.label)
		const history = (await moderationStore()).history
		assert.equal(history[0]?.action, "ban", scenario.label)
		assert.equal(history[0]?.targetId, "17", scenario.label)
		assert.equal(history[0]?.actorId, "yuki", scenario.label)
		assert.equal(history[0]?.reason, "профиль и комментарий похожи на спам-бота", scenario.label)
	}
})

it("keeps normal and high-trust commenters on benign channels out of composite enforcement", async (t) => {
	for (const scenario of [
		{
			label: "premium with many chats",
			policy: {
				banMarkedPersonalChannel: true,
				markedChannelTitle: "Nyan канал",
				markedAuthorBio: "Мой блог об аниме",
				markedAuthorName: "Элина",
				markedAuthorCommonChats: 30,
				markedAuthorPremium: true,
			},
			text: "Юки, ждать до 2027 года слишком долго.",
		},
		{
			label: "question from low-trust name",
			policy: {
				banMarkedPersonalChannel: true,
				markedChannelTitle: "Мой канал",
				markedAuthorBio: "",
				markedAuthorName: "Элина",
				markedAuthorCommonChats: 0,
				markedAuthorPremium: false,
			},
			text: "Юки, стоит смотреть?",
		},
		{
			label: "benign linked channel generic praise with zero chats",
			policy: {
				banMarkedPersonalChannel: true,
				markedChannelTitle: "Мой канал",
				markedAuthorBio: "",
				markedAuthorName: "Алиса",
				markedAuthorCommonChats: 0,
				markedAuthorPremium: false,
			},
			text: "Юки, звучит мило",
		},
		{
			label: "benign linked channel generic praise with one chat",
			policy: {
				banMarkedPersonalChannel: true,
				markedChannelTitle: "Мой канал",
				markedAuthorBio: "",
				markedAuthorName: "Полина",
				markedAuthorCommonChats: 1,
				markedAuthorPremium: false,
			},
			text: "Юки, классный постер",
		},
	] as const) {
		const {
			push,
			checkpoint,
			profileCalls,
			staffActions,
			deletions,
			turns,
			rows,
			moderationStore,
		} = await startModeratedDiscussion(t, scenario.policy)
		const id = await push(17, scenario.text, replyTo(70))
		await checkpoint(id)
		assert.deepEqual(profileCalls, ["users.GetFullUser", "channels.GetChannels"], scenario.label)
		assert.deepEqual(staffActions, [], scenario.label)
		assert.deepEqual(deletions, [], scenario.label)
		assert.equal(rows?.has(id), true, scenario.label)
		assert.equal(turns.length, 1, scenario.label)
		assert.deepEqual((await moderationStore()).history, [], scenario.label)
	}
})

it("bans a deterministic-miss candidate comment only when the isolated spam judge returns true", async (t) => {
	const policy: RoomPolicy = {
		banMarkedPersonalChannel: true,
		markedChannelTitle: "Мой канал",
		markedAuthorBio: "",
		markedAuthorName: "Алиса",
		markedAuthorCommonChats: 1,
		markedAuthorPremium: false,
	}
	const f = await startModeratedDiscussion(t, policy, false, async () => ({
		spam_bot: true,
		confidence: 0.92,
		reason: "generic praise",
	}))
	const id = await f.push(17, "Звучит мило", replyTo(70))
	await f.checkpoint(id)
	assert.deepEqual(f.profileCalls, ["users.GetFullUser", "channels.GetChannels"])
	assert.equal(f.judgeRequests.length, 1)
	const facts = f.judgeRequests[0]!
	assert.equal(facts.commentText, "Звучит мило")
	assert.equal(facts.firstName, "Алиса")
	assert.equal(facts.lastName, "")
	assert.equal(facts.bio, "")
	assert.equal(facts.channelTitle, "Мой канал")
	assert.equal(facts.channelAbout, "")
	assert.equal(facts.channelPostText, "")
	assert.equal(facts.linkedChannel, true)
	assert.equal(facts.commonChatsCount, 1)
	assert.equal(facts.premium, false)
	assert.equal(facts.hasPhoto, false)
	assert.equal(facts.personalPhoto, false)
	const options = f.judgeOptions[0]!
	assert.equal(options.agentId, "userbot")
	assert.equal(options.reasoning, "off")
	assert.deepEqual(options.responseFormat, { type: "json_object" })
	assert.equal(options.maxTokens, 90)
	assert.equal(options.temperature, 0.1)
	assert.equal(options.messageCount, 1)
	assert.equal(options.model, undefined)
	assert.equal(options.signal, true)
	assert.equal(typeof options.systemPrompt, "string")
	assert.deepEqual(f.staffActions, ["ban", `delete ${id}`])
	assert.deepEqual(f.deletions, [id])
	assert.equal(f.rows?.has(id), false)
	assert.equal(f.rows?.has(70), true)
	assert.deepEqual(f.turns, [])
	const history = (await f.moderationStore()).history
	assert.equal(history[0]?.action, "ban")
	assert.equal(history[0]?.targetId, "17")
	assert.equal(history[0]?.actorId, "yuki")
	assert.equal(history[0]?.reason, "профиль и комментарий похожи на спам-бота")
})

it("does not act on candidate comments when the isolated judge is unsure, negative or fails", async (t) => {
	const policy: RoomPolicy = {
		banMarkedPersonalChannel: true,
		markedChannelTitle: "Мой канал",
		markedAuthorBio: "",
		markedAuthorName: "Алиса",
		markedAuthorCommonChats: 1,
		markedAuthorPremium: false,
	}
	for (const [label, judge] of [
		["low confidence", async () => ({ spam_bot: true, confidence: 0.79 })],
		["negative verdict", async () => ({ spam_bot: false, confidence: 0.95 })],
		[
			"provider error",
			async () => {
				throw Error("judge down")
			},
		],
	] as const) {
		const f = await startModeratedDiscussion(t, policy, false, judge)
		const id = await f.push(17, "Юки, звучит мило", replyTo(70))
		await f.checkpoint(id)
		assert.equal(f.judgeRequests.length, 1, label)
		assert.deepEqual(f.profileCalls, ["users.GetFullUser", "channels.GetChannels"], label)
		assert.deepEqual(f.staffActions, [], label)
		assert.deepEqual(f.deletions, [], label)
		assert.equal(f.rows?.has(id), true, label)
		assert.equal(f.turns.length, 1, label)
		assert.deepEqual((await f.moderationStore()).history, [], label)
	}
})

it("never calls the isolated judge for deterministic matches or non-candidate comments", async (t) => {
	{
		const f = await startModeratedDiscussion(
			t,
			{
				banMarkedPersonalChannel: true,
				markedChannelTitle: "ИИ РАЗДЕНЕТ 👀",
				markedAuthorBio: "Эксперт в своей области. Делюсь практическим опытом.",
			},
			false,
			async () => ({ spam_bot: true, confidence: 0.99 }),
		)
		const id = await f.push(17, "Звучит мило", replyTo(70))
		await f.checkpoint(id)
		assert.equal(f.judgeRequests.length, 0)
		assert.deepEqual(f.staffActions, ["ban", `delete ${id}`])
		const history = (await f.moderationStore()).history
		assert.equal(history[0]?.reason, "18+ или спам-бот в привязанном канале")
	}
	{
		const f = await startModeratedDiscussion(
			t,
			{
				banMarkedPersonalChannel: true,
				markedChannelTitle: "Мой канал",
				markedAuthorBio: "",
				markedAuthorName: "Алиса",
				markedAuthorCommonChats: 1,
				markedAuthorPremium: false,
			},
			false,
			async () => ({ spam_bot: true, confidence: 0.99 }),
		)
		const id = await f.push(17, "Юки, спасибо", replyTo(70))
		await f.checkpoint(id)
		assert.equal(f.judgeRequests.length, 0)
		assert.deepEqual(f.staffActions, [])
		assert.deepEqual(f.deletions, [])
		assert.equal(f.rows?.has(id), true)
		assert.equal(f.turns.length, 1)
	}
})

it("passes the isolated judge to a staff report and reports judge-positive comments as spam bots", async (t) => {
	for (const [verdict, expected, forbidden] of [
		[true, /похожи на спам-бота/u, /18\+|забан|удалил/u],
		[false, /не вижу/u, /спам-бот|забан|удалил/u],
	] as const) {
		const f = await start(
			t,
			["7"],
			true,
			true,
			0,
			undefined,
			false,
			false,
			1,
			true,
			false,
			false,
			false,
			false,
			false,
			"staff",
			{
				banMarkedPersonalChannel: true,
				markedChannelTitle: "Мой канал",
				markedAuthorBio: "",
				markedAuthorName: "Алиса",
				markedAuthorCommonChats: 1,
				markedAuthorPremium: false,
			},
			async () => ({
				spam_bot: verdict,
				confidence: verdict ? 0.93 : 0.05,
				reason: "test",
			}),
		)
		const root = f.rows!.get(70)!
		f.rows!.set(
			89,
			new Api.Message({
				id: 89,
				date: root.date,
				peerId: root.peerId,
				fromId: new Api.PeerUser({ userId: bigInt(17) }),
				message: "Звучит мило",
				replyTo: new Api.MessageReplyHeader({ replyToMsgId: 70 }),
			}),
		)
		await f.inbound(7, "Почему ты не удаляешь рекламу у меня в чате")
		assert.equal(f.sent[0], "скинь ссылку на коммент, гляну профиль автора")
		await f.inbound(7, "https://t.me/c/1234567890/89")
		assert.match(f.sent[1] ?? "", expected)
		assert.doesNotMatch(f.sent[1] ?? "", forbidden)
		assert.equal(f.judgeRequests.length, 1)
		assert.equal(f.judgeRequests[0]?.commentText, "Звучит мило")
		assert.equal(f.judgeRequests[0]?.firstName, "Алиса")
		assert.equal(f.judgeRequests[0]?.channelTitle, "Мой канал")
		assert.equal(f.judgeRequests[0]?.linkedChannel, true)
		assert.deepEqual(f.staffActions, [])
		assert.deepEqual(f.deletions, [])
		assert.deepEqual(f.checkedBans, [])
		assert.equal(f.turns.length, 0)
	}
})

it("lets comments from normal channels and ordinary 18+ bios continue as regular turns", async (t) => {
	for (const [title, bio] of [
		["Nyan канал", "Мой блог об аниме"],
		["Nyan канал", "Мне 18+, люблю хентай и аниме"],
		["Nyan канал", "люблю хентай, @anya"],
		["Мой блог об аниме", "18+, люблю сливы"],
		["Astrea | Аниме Новости", "Мне 18+"],
		["Художник | Арт", "18+ арт"],
		["Как настроить VPN", "для телефона, ноутбука и планшета"],
		["VPN", "25 лет"],
		["VPN обзор", "Обзоры VPN. Пишите @admin"],
		["Безопасность в сети", "VPN, t.me/x"],
		["Хентай арт", "художник, рисую аниме"],
	]) {
		const { push, checkpoint, profileCalls, staffActions, deletions, turns, rows } =
			await startModeratedDiscussion(t, {
				banMarkedPersonalChannel: true,
				markedChannelTitle: title,
				markedAuthorBio: bio,
			})
		const id = await push(17, "Юки, мне понравилась рисовка", replyTo(70))
		await checkpoint(id)
		assert.deepEqual(profileCalls, ["users.GetFullUser", "channels.GetChannels"], title)
		assert.deepEqual(staffActions, [], title)
		assert.deepEqual(deletions, [], title)
		assert.equal(rows?.has(id), true, title)
		assert.equal(turns.length, 1, title)
	}
})

it("does not auto-warn or auto-mute for three ordinary adjective phrases", async (t) => {
	const { inbound, turns, staffActions, sent, moderationStore } = await startModeratedDiscussion(
		t,
		{},
	)
	await inbound(17, "тупой вопрос")
	await inbound(17, "тупой баг")
	await inbound(17, "конченый день")
	assert.equal(turns.length, 3)
	assert.deepEqual(staffActions, [])
	assert.deepEqual(sent, [])
	const store = await moderationStore()
	assert.deepEqual(store.records, {})
	assert.deepEqual(store.history, [])
})

const staffPolicy: RoomPolicy = {
	warnOnClarificationBy: "moderator",
	silentSelfWarn: true,
	ignoredBotCommands: ["shazam"],
}

it("binds a warning to Moderator's reply and saves it only once after his clarification", async (t) => {
	const { push, checkpoint, inbound, sent, quoted, rows, staffActions, moderationStore, turns } =
		await startModeratedDiscussion(t, staffPolicy)
	const original = await push(17, "мне эта музыка не понравилась")
	await checkpoint(original)
	const requestId = await push(
		9,
		"юки мне он не нравится, можешь дать варн командой",
		replyTo(original),
	)
	await checkpoint(requestId)
	assert.deepEqual(sent, ["за что именно дать варн?"])
	assert.deepEqual(quoted, [String(requestId)])
	const questionId = requestId + 1
	assert.equal(rows?.get(questionId)?.replyTo?.replyToMsgId, requestId)
	assert.equal(rows?.get(questionId)?.out, true)
	await inbound(8, "разрешаю", replyTo(questionId))
	assert.deepEqual(sent, ["за что именно дать варн?"])
	assert.deepEqual((await moderationStore()).records, {})
	assert.deepEqual(staffActions, [])
	const reason = "оскорбление индивидуальных интересов :("
	await inbound(9, reason, replyTo(questionId))
	assert.deepEqual(sent, ["за что именно дать варн?", "варн 1/3"])
	const first = await moderationStore()
	const records = Object.values(first.records)
	assert.equal(records.length, 1)
	assert.equal(records[0].userId, "17")
	assert.equal(records[0].chatId, "-1001234567890")
	assert.equal(records[0].count, 1)
	assert.equal(first.history.length, 1)
	assert.equal(first.history[0].action, "warn")
	assert.equal(first.history[0].targetId, "17")
	assert.equal(first.history[0].actorId, "9")
	await inbound(9, reason, replyTo(questionId))
	const after = await moderationStore()
	assert.deepEqual(after.records, first.records)
	assert.deepEqual(after.history, first.history)
	assert.deepEqual(staffActions, [])
	assert.deepEqual(sent, ["за что именно дать варн?", "варн 1/3"])
	assert.deepEqual(turns, [])
})

it("silently leaves a self-warn and /shazam alone but continues to handle /who", async (t) => {
	const { inbound, push, checkpoint, sent, turns, staffActions, moderationStore } =
		await startModeratedDiscussion(t, staffPolicy)
	await inbound(9, "/warn невыполнение прав модерации", replyTo(72))
	await inbound(9, "/shazam", replyTo(71))
	assert.equal(staffActions.length, 0)
	assert.deepEqual(sent, [])
	assert.deepEqual(turns, [])
	assert.deepEqual((await moderationStore()).records, {})
	const original = await push(17, "мне понравился припев")
	await checkpoint(original)
	const who = await push(9, "/who", replyTo(original))
	await checkpoint(who)
	assert.equal(staffActions.length, 1)
	assert.ok(staffActions[0].startsWith(`reply ${who} id: 17`))
	assert.match(staffActions[0], /варнов: 0\/3/u)
	assert.deepEqual((await moderationStore()).history, [])
	assert.deepEqual(turns, [])
})

for (const moderation of [true, false]) {
	it(`checkpoints operator commands silently before group dispatch (moderation=${moderation})`, async (t) => {
		const { inbound, sent, turns, expressions, typing } = await start(
			t,
			["7", "8"],
			moderation,
			false,
			0,
			undefined,
			false,
			false,
			0,
		)
		await inbound(7, "/config")
		await inbound(8, "  /CONFIG@test_yuki set example=true", replyTo(81))
		await inbound(17, "@test_yuki /diagnostics: full")
		await inbound(7, "юки, /plugin enable example")
		await inbound(17, "/update", replyTo(81))
		await inbound(8, "/status")
		await inbound(7, "/status@test_yuki")
		await inbound(17, "Юки, /status")
		await inbound(7, "/audio https://example.org/song")
		await inbound(8, "/AUDIO", replyTo(81))
		assert.equal(turns.length, 0)
		assert.deepEqual(sent, [])
		assert.deepEqual(expressions, [])
		assert.deepEqual(typing, [])
		await inbound(7, "Юки, что за команда /config?")
		assert.equal(turns.length, 1)
		assert.equal(turns[0].CommandBody, "Юки, что за команда /config?")
		await inbound(7, "Юки, проверка подсказки")
		assert.equal(turns.length, 2)
		assert.deepEqual(sent, [])
		await inbound(7, "Юки, помоги выбрать")
		assert.deepEqual(sent, [question])
	})
}

it("does not swallow moderation command names in a group with moderation disabled", async (t) => {
	const { inbound, turns, staffActions, sent } = await start(
		t,
		["7"],
		false,
		false,
		0,
		undefined,
		false,
		false,
		0,
		false,
		false,
		false,
		false,
		true,
	)
	await inbound(17, "/warn @user 3 раза")
	await inbound(17, "/history")
	assert.equal(turns.length, 2)
	assert.equal(turns[0].RawBody, "/warn @user 3 раза")
	assert.equal(turns[1].RawBody, "/history")
	assert.deepEqual(staffActions, [])
	assert.deepEqual(sent, [])
})

for (const pacing of [false, true])
	it(`sends a native post in one piece through the gateway with pacing ${pacing}`, async (t) => {
		const { inbound, turns, sent, split, native } = await start(
			t,
			["8"],
			true,
			true,
			0,
			undefined,
			true,
			pacing,
			1,
			false,
		)
		await inbound(
			7,
			"я тебе пришлю пост переведи его на английский и сохрани форматирование пожалуйста",
		)
		await inbound(7, "👤Герой:\n#Лис\n\nКонтакты", {
			entities: [
				new Api.MessageEntityCustomEmoji({ offset: 0, length: 2, documentId: bigInt(88) }),
				new Api.MessageEntityBold({ offset: 2, length: 6 }),
				new Api.MessageEntityBlockquote({ offset: 9, length: 4 }),
			],
		})
		await inbound(7, "Юки отправь пост одним сообщением сохрани форматирование")
		await inbound(7, "Текст\n\nКонтакты\n\nИ это на англ переведи")
		assert.deepEqual(sent, [
			"👤Character:\n#Fox\n\nContact",
			"👤Character:\n#Fox\n\nContact",
			"Text\n\nContact",
		])
		assert.deepEqual(split, [false, false, false])
		for (const i of [0, 1]) {
			assert.deepEqual(
				native[i]?.map((e) => sent[i].slice(e.offset, e.offset + e.length)),
				["👤", "Character:", "#Fox"],
			)
			assert.match(String(turns[i + 1].GroupSystemPrompt), /одним финальным сообщением/u)
		}
		await inbound(7, "как дела")
		assert.equal(sent.at(-1), "нормально")
		assert.equal(native.at(-1), undefined)
		assert.doesNotMatch(String(turns.at(-1)?.GroupSystemPrompt), /одним финальным сообщением/u)
	})

it("handles an exact question about the creator and gives the public author link only on request", async (t) => {
	const { inbound, turns, sent } = await start(t, ["8"], true, true)
	await inbound(7, "Как зовут твоего создателя")
	assert.deepEqual(sent, ["меня создал Юи"])
	await inbound(7, "А юз")
	assert.deepEqual(sent, ["меня создал Юи", "https://github.com/Falkorq"])
	assert.equal(turns.length, 0)
})

it("resolves a trusted DM complaint by the exact linked comment, never by name or by sanction", async (t) => {
	const { inbound, turns, sent, profileCalls, rows, deletions, staffActions, checkedBans } =
		await start(
			t,
			["7"],
			true,
			true,
			0,
			undefined,
			false,
			false,
			1,
			true,
			false,
			false,
			false,
			false,
			false,
			"staff",
			{ banMarkedPersonalChannel: true },
		)
	const root = rows!.get(70)!
	rows!.set(
		89,
		new Api.Message({
			id: 89,
			date: root.date,
			peerId: root.peerId,
			fromId: new Api.PeerUser({ userId: bigInt(17) }),
			message: "мне понравилось",
			replyTo: new Api.MessageReplyHeader({ replyToMsgId: 70 }),
		}),
	)
	await inbound(7, "Почему ты не удаляешь рекламу у меня в чате")
	assert.equal(sent[0], "скинь ссылку на коммент, гляну профиль автора")
	await inbound(7, "https://t.me/c/1234567890/89")
	assert.equal(
		sent[1],
		"сейчас вижу 18+ или спам-бота в привязанном канале, по ссылке только проверила",
	)
	await inbound(7, "Ну")
	assert.equal(sent.length, 2)
	await inbound(7, "проверь профиль https://t.me/c/1234567890/90")
	assert.match(sent[2], /недоступен/u)
	assert.equal(turns.length, 0)
	assert.deepEqual(profileCalls, ["users.GetFullUser", "channels.GetChannels"])
	assert.deepEqual([deletions, staffActions, checkedBans], [[], [], []])
})
it("preserves core command routing and authorization in a trusted DM", async (t) => {
	const { inbound, turns } = await start(t, ["7"], true, true)
	await inbound(7, "/config show")
	assert.equal(turns.length, 1)
	assert.equal(turns[0].CommandAuthorized, true)
	assert.equal(turns[0].CommandBody, "/config show")
	await inbound(7, "/status")
	assert.equal(turns[1].CommandBody, "/status")
	assert.equal(turns[1].CommandAuthorized, true)
})

it("allows private conversation without slash commands, account tools or a linked relay", async (t) => {
	const { inbound, sent, turns } = await start(t, ["8"], true, true)
	await inbound(7, "/config show")
	await inbound(7, "/status")
	await inbound(7, "/ban @username")
	await inbound(7, "как дела")
	await inbound(7, "https://t.me/c/1234567890/47 напиши ему")
	assert.deepEqual(sent, ["нормально"])
	assert.equal(turns.length, 2)
	for (const turn of turns) {
		assert.equal(turn.CommandAuthorized, false)
		assert.match(String(turn.GroupSystemPrompt), /только личная переписка/u)
		assert.doesNotMatch(String(turn.GroupSystemPrompt), /chatId=-1001234567890/u)
	}
})

it("drops an ordinary late answer after the Crocodile bot has already announced the winner", async (t) => {
	const started = Promise.withResolvers<void>(),
		pending = Promise.withResolvers<void>()
	const { push, checkpoint, sent, turns } = await start(
		t,
		["7"],
		true,
		false,
		0,
		async () => {
			started.resolve()
			await pending.promise
		},
		false,
		true,
		0,
		true,
		true,
		false,
		true,
	)
	await push(66, "Alpha объясняет слово 🐊", {
		entities: [new Api.MessageEntityMentionName({ offset: 0, length: 5, userId: bigInt(20) })],
	})
	const waitForTurn = push(21, "Юки, какой вариант?")
	await started.promise
	await push(66, "Куратор отгадал(а) слово ёжик")
	pending.resolve()
	await checkpoint(await waitForTurn)
	assert.equal(turns.length, 1)
	assert.deepEqual(sent, [])
})

it("guesses from the Crocodile leader and clicks the current game button on request", async (t) => {
	const { push, checkpoint, turns, sent, quoted, gamePrompts, leaderCallbacks, buttonReads } =
		await start(t, ["7"], false, false, 0, undefined, false, false, 1, undefined, true, false, true)
	const clue = "Маленький зверь, сворачивается в клубок"
	const clarification = "Другая форма, единственное число"
	const addressed = "Юки, помоги выбрать"
	await push(66, "Alpha объясняет слово", {
		entities: [new Api.MessageEntityMentionName({ offset: 0, length: 5, userId: bigInt(20) })],
	})
	const clueId = await push(20, clue)
	await until(() => sent.length >= 1, gameWaitMs)
	assert.deepEqual(sent, ["ёжики"])
	assert.deepEqual(quoted, [null])
	assert.equal(turns.length, 0)

	await push(20, clarification, {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: clueId + 1 }),
	})
	await until(() => sent.length >= 2, gameWaitMs)
	assert.deepEqual(sent, ["ёжики", "ёжик"])
	assert.deepEqual(quoted, [null, null])
	assert.equal(turns.length, 0)
	assert.deepEqual(
		gamePrompts.map((entry) => entry.hint),
		[clue, `К слову ёжики. ${clarification}`],
	)
	assert.deepEqual(gamePrompts[1]?.previous, ["ёжики"])
	assert.deepEqual(gamePrompts[1]?.history, [clue])

	await checkpoint(await push(21, "дикобраз"))
	assert.equal(turns.length, 0)
	const normalQuestion = await push(21, addressed)
	await checkpoint(normalQuestion)
	assert.deepEqual(
		turns.map((turn) => turn.RawBody),
		[addressed],
	)
	assert.deepEqual(sent, ["ёжики", "ёжик", question])
	assert.equal(gamePrompts.length, 2)

	const data = Buffer.from([0, 5, 255, 10])
	const win = await push(66, "Иван Иванов отгадал(а) слово: ёжик", {
		replyMarkup: new Api.ReplyInlineMarkup({
			rows: [
				new Api.KeyboardButtonRow({
					buttons: [new Api.KeyboardButtonCallback({ text: "🖐 Хочу быть ведущим!", data })],
				}),
			],
		}),
	})
	await checkpoint(await push(20, "У него иголки на спине"))
	assert.equal(gamePrompts.length, 2)
	assert.deepEqual(sent, ["ёжики", "ёжик", question])
	const turnsBeforeButton = turns.length
	const requestId = await push(21, "Юки нажми на инлайн кнопку хочу быть ведущим")
	await until(() => leaderCallbacks.length >= 1, gameWaitMs)
	await checkpoint(requestId)
	assert.deepEqual(buttonReads, [win])
	assert.deepEqual(
		leaderCallbacks.map((rpc) => [rpc.msgId, rpc.data]),
		[[win, data]],
	)
	assert.deepEqual(sent, ["ёжики", "ёжик", question])
	assert.equal(turns.length, turnsBeforeButton)
})

it("lets ordinary short chat, admin warnings and authorized senders through while a Crocodile round is open", async (t) => {
	const { push, checkpoint, turns, sent, gamePrompts } = await start(
		t,
		["7", "23"],
		false,
		false,
		0,
		undefined,
		false,
		false,
		1,
		undefined,
		true,
		false,
		true,
		true,
		false,
		false,
		{ crocodileAdmins: [24] },
	)
	await push(66, "Alpha объясняет слово", {
		entities: [new Api.MessageEntityMentionName({ offset: 0, length: 5, userId: bigInt(20) })],
	})
	const clueId = await push(20, "Маленький зверь, сворачивается в клубок")
	await until(() => sent.length >= 1, gameWaitMs)
	assert.deepEqual(sent, ["ёжики"])
	assert.equal(turns.length, 0)

	for (const text of ["согласен", "интересно", "лол"]) await checkpoint(await push(21, text))
	assert.deepEqual(
		turns.map((turn) => turn.RawBody),
		["согласен", "интересно", "лол"],
	)
	assert.equal(gamePrompts.length, 1)

	// A Telegram admin who is not a priority sender is never swallowed, even for a guess-shaped word.
	await checkpoint(await push(24, "варн"))
	await checkpoint(await push(24, "дикобраз"))
	// A command-authorized sender without a priority role is not consumed as a player guess either.
	await checkpoint(await push(23, "ехидна"))
	assert.deepEqual(
		turns.map((turn) => turn.RawBody),
		["согласен", "интересно", "лол", "варн", "дикобраз", "ехидна"],
	)

	// Real guesses from ordinary players are still recorded: focused, reply to a hint, and addressed.
	await checkpoint(await push(21, "дикобраз"))
	const hintReply = await push(21, "крот", {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: clueId }),
	})
	await checkpoint(hintReply)
	await checkpoint(await push(21, "Юки, ехидна"))
	assert.equal(turns.length, 6)
	const clarification = await push(20, "Другая форма, единственное число", {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: hintReply }),
	})
	await until(() => sent.length >= 2, gameWaitMs)
	await checkpoint(clarification)
	assert.deepEqual(sent, ["ёжики", "ёжик"])
	assert.equal(turns.length, 6)
	assert.deepEqual(gamePrompts[1]?.history, ["Маленький зверь, сворачивается в клубок"])
})

it("edits a current ban on a trusted reply to the receipt once, without another cleanup or model turn", async (t) => {
	const f = await start(
		t,
		["7", "8"],
		true,
		false,
		0,
		undefined,
		false,
		false,
		1,
		true,
		true,
		false,
		false,
		false,
		false,
		"staff",
	)
	const anchor = await f.push(17, "обычный комментарий", replyTo(70))
	await f.checkpoint(anchor)
	const order = await f.push(7, "/ban", replyTo(anchor))
	await f.checkpoint(order)
	const receipt = order + 1
	assert.equal(f.rows?.get(receipt)?.message, "забанен")
	const prior = f.turns.length
	const removed = f.deletions.slice()
	const request = "Ты забанила навсегда, измени ограничения на 7 дней"
	await f.inbound(8, request, replyTo(receipt))
	assert.equal(f.turns.length, prior)
	assert.deepEqual(f.sent, ["изменила срок бана на 7д"])
	assert.deepEqual(f.deletions, removed)
	assert.equal(f.staffActions.filter((a) => a === "change").length, 1)
	assert.equal(f.staffActions.filter((a) => a === "ban").length, 1)
	const last = (await f.moderationStore()).history.at(-1)!
	assert.deepEqual([last.targetId, last.actorId, last.durationSec], ["17", "8", 7 * 86400])
	await f.inbound(8, request, replyTo(72))
	assert.match(f.sent.at(-1)!, /подтверждение/u)
	assert.equal(f.staffActions.filter((a) => a === "change").length, 1)
	assert.equal(f.turns.length, prior)
})

for (const command of ["/ban", "/dban"]) {
	it(`uses the replied message for ${command} and removes copies without deleting the anchor twice`, async (t) => {
		const { push, checkpoint, turns, rows, deletions, checkedBans, staffActions } = await start(
			t,
			["7"],
			true,
			false,
			0,
			undefined,
			false,
			false,
			1,
			true,
			true,
			false,
			false,
			false,
			false,
			"staff",
		)
		const ad = "Розыгрыш билетов у меня в профиле, условия внутри"
		assert.equal(isExplicitSpamPitch(ad), false)
		const reply = (replyToMsgId: number) => ({
			replyTo: new Api.MessageReplyHeader({ replyToMsgId }),
		})
		const copy = await push(17, ad, reply(70))
		const bystander = await push(18, ad, reply(70))
		const ordinary = await push(17, "Классное аниме", reply(78))
		const anchor = await push(17, ad, reply(79))
		await Promise.all([copy, bystander, ordinary, anchor].map(checkpoint))
		assert.deepEqual(staffActions, [])
		const prior = turns.length
		const order = await push(7, command, reply(anchor))
		await checkpoint(order)
		assert.equal(turns.length, prior, "slash command must not go through the model")
		assert.deepEqual(
			staffActions,
			command === "/dban"
				? [`delete ${anchor}`, "ban", `delete ${copy}`, `reply ${order} удалено, забанен`]
				: ["ban", `delete ${copy},${anchor}`, `reply ${order} забанен`],
		)
		assert.deepEqual(checkedBans, ["17", "17"])
		assert.deepEqual(
			deletions.toSorted((a, b) => a - b),
			[copy, anchor],
		)
		assert.equal(rows?.get(ordinary)?.message, "Классное аниме")
		assert.equal(rows?.get(bystander)?.message, ad)
	})
}

for (const detached of [false, true]) {
	it(`cleans exact copies through a real scoped MCP ban and mock Telegram (detached=${detached})`, async (t) => {
		const trigger = detached
			? "Привет,на вечер нужны люди ,есть подработка на пару часов ,заплачу 5 тысяч за работу ,по всем вопросам обращаться в лс"
			: "Заходите в мой канал с розыгрышами https://example.org/prizes"
		assert.equal(shouldReviewForModeration(trigger), true)
		assert.equal(isExplicitSpamPitch(trigger), detached)
		const gate = Promise.withResolvers<void>()
		const { push, checkpoint, turns, sent, checkedBans, deletions, rows, staffActions } =
			await start(
				t,
				["7", "8", "9"],
				true,
				false,
				0,
				undefined,
				true,
				false,
				1,
				true,
				true,
				false,
				false,
				false,
				false,
				{ trigger, gate: gate.promise, detached, staleOnce: detached },
			)
		const reply = (replyToMsgId: number) => ({
			replyTo: new Api.MessageReplyHeader({ replyToMsgId }),
		})
		const original = push(17, trigger, reply(70))
		const waiting: Promise<number>[] = []
		try {
			await until(() => turns.length === 1)
			// These updates arrive while the first model turn still owns the group worker.
			waiting.push(
				push(17, trigger, reply(78)),
				push(17, "Классное аниме", reply(79)),
				push(17, trigger, reply(79)),
			)
			assert.equal(deletions.length, 0)
		} finally {
			gate.resolve()
		}
		const [first, second, ordinary, third] = await Promise.all([original, ...waiting])
		await Promise.all([first, second, ordinary, third].map(checkpoint))
		assert.deepEqual(deletions, [first, second, third])
		assert.equal(rows?.get(ordinary)?.message, "Классное аниме")
		assert.ok(checkedBans.includes("17"))
		const checksBeforeLate = checkedBans.length
		const late = await push(17, trigger, reply(70))
		await checkpoint(late)
		assert.ok(checkedBans.length > checksBeforeLate, "recheck Telegram for a newly arrived copy")
		assert.deepEqual(deletions, [first, second, third, late])
		assert.equal(rows?.get(ordinary)?.message, "Классное аниме")
		assert.deepEqual(
			turns.map((turn) => turn.RawBody),
			[trigger],
		)
		assert.deepEqual(sent, [])
		assert.deepEqual(staffActions, ["ban"])
	})
}

it("cleans repeated job ads across post threads and reports the confirmed count after a staff call without another ban or delete", async (t) => {
	const { push, checkpoint, inbound, turns, sent, quoted, checkedBans, deletions } = await start(
		t,
		["7", "8", "9"],
		true,
		false,
		25,
		undefined,
		true,
		true,
		1,
		true,
		true,
		true,
		true,
		false,
		false,
		true,
	)
	const ad =
		"Привет,на вечер нужны люди ,есть подработка на пару часов ,заплачу 5 тысяч за работу ,по всем вопросам обращаться в лс"
	const ids: number[] = []
	for (const parent of [70, 78, 79]) {
		const id = await push(17, ad, { replyTo: new Api.MessageReplyHeader({ replyToMsgId: parent }) })
		ids.push(id)
		await checkpoint(id)
		assert.deepEqual(deletions, ids)
	}
	assert.deepEqual(checkedBans, ["17", "17", "17"])
	assert.equal(turns.length, 0)
	assert.equal(sent.length, 0)
	await inbound(7, "юки")
	assert.deepEqual(sent, ["да?"])
	const order = await push(7, "удаляй")
	await checkpoint(order)
	assert.deepEqual(
		turns.map((turn) => turn.RawBody),
		["юки"],
	)
	assert.equal(sent.length, 2)
	assert.match(sent[1], /уже (?:убрала|удалила) (?:все )?(?:3|три) объявлен/iu)
	assert.equal(quoted[1], String(order))
	// Neither a second staff member nor another bare imperative can reuse this exchange.
	await inbound(8, "удаляй")
	assert.match(sent[2], /ответь на сообщение/iu)
	await inbound(7, "удаляй")
	assert.match(sent[3], /ответь на сообщение/iu)
	assert.equal(turns.length, 1)
	assert.deepEqual(checkedBans, ["17", "17", "17"])
	assert.deepEqual(deletions, ids)
})

it("handles an opted-in bot-admin deletion before dispatch for Reviewer and the owner, never a lookalike", async (t) => {
	const { inbound, turns, sent, quoted, deletions } = await start(
		t,
		["7", "8", "9"],
		true,
		false,
		10,
		undefined,
		false,
		false,
		0,
		true,
		false,
		true,
	)
	const reply = (replyToMsgId: number) => ({
		replyTo: new Api.MessageReplyHeader({ replyToMsgId }),
	})
	await inbound(8, "Такую рекламу тоже удаляй юки", reply(74))
	await inbound(7, "/d", reply(75))
	assert.deepEqual(deletions, [74, 75])
	assert.deepEqual(sent, ["удалила сообщение", "удалила сообщение"])
	assert.deepEqual(quoted, ["101", "102"])
	assert.equal(turns.length, 0)
	// All senders in this fixture display the same name, including this member.
	await inbound(20, "Такую рекламу тоже удаляй юки", reply(76))
	assert.deepEqual(deletions, [74, 75])
	assert.equal(sent.length, 2)
	assert.equal(turns.length, 1)
	assert.equal(turns[0].SenderId, "20")
})

it("keeps a linked reply separate from the DM and removes a guessed chat title only from the receipt", async (t) => {
	const { inbound, turns, sent } = await start(t, ["7"], true, true)
	const request = "https://t.me/c/1234567890/47 ответь ему"
	await inbound(7, request)
	assert.equal(turns[0].RawBody, request)
	assert.equal(turns[0].BodyForAgent, request)
	assert.match(String(turns[0].GroupSystemPrompt), /chatId=-1001234567890, messageId=47/u)
	assert.deepEqual(sent, ["ответила ему там, а то распустился"])
	await inbound(7, "как думаешь")
	assert.doesNotMatch(String(turns[1].GroupSystemPrompt), /chatId=-1001234567890/u)
	assert.equal(sent[1], "я бы выбрала синий")
})

it("waits for Telegram typing and joins a thought, but releases on cancel", async (t) => {
	const { push, checkpoint, emit, turns } = await start(t, ["7"], true, true, 85)
	const first = await push(7, "у меня вчера")
	const typing = (action: Api.TypeSendMessageAction) =>
		new Api.UpdateUserTyping({ userId: bigInt(7), action })
	await emit(typing(new Api.SendMessageTypingAction()))
	await delay(240)
	assert.equal(turns.length, 0)
	const next = await push(7, "сломался комп")
	await emit(typing(new Api.SendMessageTypingAction()))
	await delay(150)
	assert.equal(turns.length, 0)
	await emit(typing(new Api.SendMessageCancelAction()))
	await Promise.all([checkpoint(first), checkpoint(next)])
	assert.deepEqual(
		turns.map((t) => t.RawBody),
		["у меня вчера\nсломался комп"],
	)
})

it("separates two new questions in one debounce window", async (t) => {
	const { push, checkpoint, turns } = await start(t, ["7"], true, true, 70)
	const a = await push(7, "когда патч?")
	const b = await push(7, "что тебе нравится?")
	await Promise.all([checkpoint(a), checkpoint(b)])
	assert.deepEqual(
		turns.map((r) => r.RawBody),
		["когда патч?", "что тебе нравится?"],
	)
})

it("leaves a vulnerable DM exchange to the agent, respects explicit sticker requests, and resumes after forgetting", async (t) => {
	const f = await start(t, ["7"], true, true, 0, undefined, true)
	await f.inbound(7, "мне страшно опозориться")
	await f.inbound(7, "спасибо большое")
	assert.equal(f.expressions.length, 0)
	assert.match(String(f.turns.at(-1)?.GroupSystemPrompt), /о переживаниях/u)
	await f.inbound(7, "пришли стикер")
	assert.match(String(f.turns.at(-1)?.GroupSystemPrompt), /message sticker/u)
	await f.inbound(7, "забудь")
	await f.inbound(7, "спасибо большое")
	assert.deepEqual(f.expressions, [{ kind: "reaction", id: 105 }])
})

it("reacts to a DM thanks once and never replaces a substantive question", async (t) => {
	const { inbound, expressions, turns, sent } = await start(
		t,
		["7"],
		true,
		true,
		0,
		undefined,
		true,
	)
	await inbound(7, "спасибо большое")
	await inbound(7, "а сколько будет стоить?")
	assert.deepEqual(expressions, [{ kind: "reaction", id: 101 }])
	assert.deepEqual(
		turns.map((r) => r.RawBody),
		["а сколько будет стоить?"],
	)
	assert.deepEqual(sent, [])
})

it("does not infer a bystander's reaction from the sticker emoji or answer a passing acknowledgment", async (t) => {
	const { inbound, expressions, sent, turns } = await startDiscussion(t)
	const sticker = new Api.Document({
		id: bigInt(7),
		mimeType: "image/webp",
		size: bigInt(100),
		attributes: [new Api.DocumentAttributeSticker({ alt: "🥱" } as never)],
	} as never)
	await inbound(20, "", { media: new Api.MessageMediaDocument({ document: sticker }) })
	await inbound(21, "ну это хорошо")
	assert.deepEqual([turns, sent, expressions], [[], [], []])
})

it("keeps a cat sticker on the incoming comment and leaves other people's conversation alone", async (t) => {
	const { inbound, expressions, sent } = await startDiscussion(t)
	await inbound(20, "спасибо", { replyTo: { replyToMsgId: 73 } })
	await inbound(21, "мяу", { replyTo: { replyToMsgId: 72, replyToTopId: 70 } })
	assert.deepEqual(expressions, [{ kind: "sticker", id: 102 }])
	assert.deepEqual(sent, [])
})

it("uses feedback and remembered taste in future prompts and clears them on forget", async (t) => {
	const { inbound, turns } = await start(
		t,
		["7"],
		true,
		true,
		0,
		undefined,
		true,
		false,
		1,
		undefined,
		true,
	)
	await inbound(7, "что тебе нравится")
	await inbound(7, "что тебе нравится")
	assert.match(String(turns[1].GroupSystemPrompt), /головоломки/)
	await inbound(7, "ты меня не поняла")
	assert.match(String(turns[2].GroupSystemPrompt), /поправил твой последний ответ/)
	await inbound(7, "забудь")
	await inbound(7, "что тебе нравится")
	assert.doesNotMatch(
		String(turns.at(-1)?.GroupSystemPrompt),
		/Твоё мнение здесь|Сверь адресата и смысл/,
	)
})

it("retains a two-part preference and explains the available chat memory", async (t) => {
	const { push, checkpoint, turns, inbound, sent } = await start(
		t,
		["7"],
		true,
		true,
		65,
		undefined,
		true,
	)
	const a = await push(7, "я сейчас играю")
	const b = await push(7, "в Minecraft")
	await Promise.all([checkpoint(a), checkpoint(b)])
	await inbound(7, "у тебя память пустая?")
	assert.match(String(turns.at(-1)?.BodyForAgent), /заметки о собеседнике/)
	await inbound(7, "что ты обо мне помнишь")
	assert.match(sent.at(-1) ?? "", /Minecraft/iu)
})

it("recalls a real two-sided topic in a later DM turn and drops it immediately on withdrawal", async (t) => {
	const { inbound, sent, turns } = await start(
		t,
		["7"],
		true,
		true,
		0,
		undefined,
		true,
		false,
		1,
		undefined,
		true,
	)
	await inbound(7, "а какие у тебя любимые стикеры")
	assert.equal(sent.at(-1), "где кошка хитро щурится")
	await inbound(7, "что ты обо мне помнишь")
	assert.match(sent.at(-1) ?? "", /обсуждали стикеры/)
	await inbound(7, "какие еще стикеры есть")
	assert.match(String(turns.at(-1)?.BodyForAgent), /Темы ваших разговоров: стикеры/)
	await inbound(7, "забудь")
	await inbound(7, "что ты обо мне помнишь")
	assert.doesNotMatch(sent.at(-1) ?? "", /стикер|болтали/)
})

it("quotes the incoming comment on a direct channel question and a nested follow-up", async (t) => {
	const { inbound, sent, quoted, topics, turns } = await startDiscussion(t)
	await inbound(20, "season 2 or 3?", { replyTo: { replyToMsgId: 70 } })
	await inbound(21, "Юки, помоги выбрать", { replyTo: { replyToMsgId: 71, replyToTopId: 70 } })
	assert.deepEqual(sent, ["второй", question])
	assert.deepEqual(quoted, ["101", "102"])
	assert.deepEqual(topics, [undefined, undefined])
	assert.deepEqual(
		turns.map((turn) => turn.ReplyToId),
		["70", "71"],
	)
})

it("keeps a reply to Yuki's own comment in the discussion even without a top ID", async (t) => {
	const { inbound, sent, quoted, turns } = await startDiscussion(t)
	await inbound(20, "а сколько серий?", { replyTo: { replyToMsgId: 72 } })
	assert.deepEqual(sent, ["пока не знаю"])
	assert.equal(turns[0].WasMentioned, true)
	assert.deepEqual(quoted, ["101"])
})

it("overrides an unrelated payload target on every paced part and subsequent delivery", async (t) => {
	const { inbound, sent, quoted, topics } = await startDiscussion(t, true, true)
	await inbound(20, "Юки, что известно?", { replyTo: { replyToMsgId: 71, replyToTopId: 70 } })
	assert.deepEqual(sent, ["второй", "постер уже есть", "трейлер пока не видела"])
	assert.deepEqual(quoted, ["101", "101", "101"])
	assert.deepEqual(topics, [undefined, undefined, undefined])
})

it("keeps ordinary discussion-group chat and replies to unrelated members unquoted", async (t) => {
	const { inbound, sent, quoted } = await startDiscussion(t)
	await inbound(20, "Юки, помоги выбрать")
	await inbound(21, "Юки, помоги выбрать", { replyTo: { replyToMsgId: 73 } })
	assert.deepEqual(sent, [question, question])
	assert.deepEqual(quoted, [null, null])
})

it("preserves ordinary quoting for channel comments when the group flag is off", async (t) => {
	const { inbound, sent, quoted } = await startDiscussion(t, false)
	await inbound(20, "season 2 or 3?", { replyTo: { replyToMsgId: 70 } })
	assert.deepEqual(sent, ["второй"])
	assert.deepEqual(quoted, [null])
})

it("skips background praise under a channel post before dispatching to the model", async (t) => {
	const { inbound, sent, turns } = await startDiscussion(t)
	await inbound(20, "Классное аниме", { replyTo: { replyToMsgId: 70 } })
	assert.deepEqual(sent, [])
	assert.deepEqual(turns, [])
})

it("takes the same speaker's concrete clarification on the original reply over a late question", async (t) => {
	const gate = Promise.withResolvers<void>()
	const f = await start(t, ["7"], true, false, 0, () => gate.promise, false, false, 0, false)
	const first = await f.push(7, "ты тупвя", replyTo(72))
	await until(() => f.turns.length === 1)
	const next = f.push(7, "я про тех кто на картинке слева", replyTo(72))
	gate.resolve()
	await Promise.all([f.checkpoint(first), f.checkpoint(await next)])
	assert.match(String(f.turns[0].GroupSystemPrompt), /предмета для поиска/u)
	assert.deepEqual(f.sent, ["там кот"])
	assert.match(String(f.turns.at(-1)?.GroupSystemPrompt), /черновик был отменён/u)
})

it("drops an unsent aside when the same speaker follows up with a real question", async (t) => {
	const gate = Promise.withResolvers<void>()
	const { push, checkpoint, sent, turns } = await start(
		t,
		["7"],
		true,
		false,
		0,
		() => gate.promise,
		false,
		false,
		0,
		true,
	)
	const first = await push(7, "несколько миллионов")
	await until(() => turns.length === 1)
	const next = push(7, "Юки, помоги выбрать")
	gate.resolve()
	await Promise.all([checkpoint(first), checkpoint(await next)])
	assert.deepEqual(sent, [question])
	assert.match(String(turns.at(-1)?.GroupSystemPrompt), /черновик был отменён/u)
})

it("answers addressed reactions and memory controls inside a channel thread", async (t) => {
	const { inbound, turns, quoted } = await start(
		t,
		["7"],
		true,
		false,
		0,
		undefined,
		true,
		false,
		0,
		true,
	)
	const replyTo = { replyToMsgId: 72, replyToTopId: 70 }
	await inbound(20, "Классное аниме", { replyTo })
	assert.equal(turns.length, 1)
	assert.match(String(turns[0].GroupSystemPrompt), /комментарий под постом/)
	assert.doesNotMatch(String(turns[0].GroupSystemPrompt), /Обычно пиши прямо в чат/)
	await inbound(20, "не запоминай", { replyTo })
	assert.deepEqual(quoted, ["101", "102"])
})

it("hands off only the explicitly supplied public username to Reviewer after clarification, at most once", async (t) => {
	const { inbound, sent, forwardedChecks, turns } = await start(t, ["7", "8"], true, true)
	await inbound(7, "что там с @sample_user")
	await inbound(7, "ок")
	assert.deepEqual(forwardedChecks, [])
	assert.equal(sent.at(-1), askReviewTarget)
	await inbound(7, "@sample_user", { replyTo: { replyToMsgId: 1002 } })
	assert.equal(sent.at(-1), "скинула куратору на проверку")
	assert.equal(turns.length, 1)
	await inbound(7, "@sample_user")
	await inbound(7, "ок")
	assert.deepEqual(forwardedChecks, [["8", "слушай, глянешь профиль @sample_user?"]])
})

it("treats agreement with a delivered profile offer as a request for one explicit handle, without a blind relay", async (t) => {
	const { inbound, sent, turns } = await start(t, ["7", "8"], true, true)
	await inbound(7, "что там с @sample_user")
	await inbound(7, "ок")
	assert.equal(sent.at(-1), askReviewTarget)
	assert.equal(turns.length, 1)
	await inbound(7, "ок")
	assert.equal(sent.length, 2)
	assert.equal(turns.length, 2)
})

it("does one mock lookup on agreement, asks on a suppressed final, and allows a closing ok", async (t) => {
	const { inbound, sent, turns, lookups } = await start(t, ["7"], true, true)
	await inbound(7, "как патч")
	await inbound(7, "давай")
	assert.doesNotMatch(String(turns.at(-1)?.GroupSystemPrompt), /закрывающее/)
	assert.deepEqual(lookups, ["release"])
	assert.equal(sent.at(-1), "в пятницу")
	await inbound(7, "давай")
	await inbound(7, "ок")
	assert.equal(sent.length, 2)
	assert.equal(lookups.length, 1)
	await inbound(7, "а почему")
	await inbound(7, "ага")
	assert.equal(sent.at(-1), "с чего начать?")
	await inbound(7, "как патч")
	await inbound(7, "ок")
	assert.equal(sent.at(-1), "что именно мне проверить?")
	await inbound(7, "ясненько")
	assert.ok(!sent.includes("NO_REPLY"))
})

it("does not inherit offers through forwards, unrelated replies, cancellation or another speaker", async (t) => {
	const { inbound, sent, turns } = await start(t, ["7"], true, true)
	for (const extra of [
		{ fwdFrom: {} },
		{ replyTo: { replyToMsgId: 79 } },
		{ viaBotId: bigInt(12) },
	]) {
		await inbound(7, "как патч")
		await inbound(7, "ок", extra)
		assert.doesNotMatch(String(turns.at(-1)?.GroupSystemPrompt), /принял твоё/)
	}
	await inbound(7, "как патч")
	await inbound(7, "не надо")
	await inbound(7, "ок")
	assert.equal(sent.length, 4)
})

it("routes a group acceptance through the offer receipt and clears it on another speaker", async (t) => {
	const { inbound, sent, turns } = await start(t)
	await inbound(20, "Юки, когда патч")
	await inbound(20, "ок", { replyTo: { replyToMsgId: 1001 } })
	assert.equal(sent.at(-1), "что именно мне проверить?")
	assert.equal(turns.at(-1)?.WasMentioned, false)
	await inbound(20, "Юки, когда патч")
	await inbound(21, "ок", { replyTo: { replyToMsgId: 1003 } })
	await inbound(20, "ок", { replyTo: { replyToMsgId: 1003 } })
	assert.equal(sent.length, 3)
	await inbound(20, "ок")
	assert.equal(sent.length, 3)
})

it("does not promote references, forwarded names, quotes or URLs to direct group questions", async (t) => {
	const { inbound, turns } = await start(t)
	const foreign = { replyTo: { replyToMsgId: 80 } }
	await inbound(20, "он такой же как Юки", foreign)
	await inbound(20, "Как те юки", foreign)
	await inbound(20, "а Юки вообще может заходить в профили?")
	await inbound(20, "он сказал «Юки, ответь»")
	await inbound(20, "вот https://example.org/юки")
	await inbound(20, "Юки, ответь", { fwdFrom: {}, mentioned: true })
	await inbound(20, "Юки, ответь", {
		mentioned: true,
		entities: [{ className: "MessageEntityBlockquote", offset: 0, length: "Юки, ответь".length }],
	})
	assert.equal(turns.length, 0)
	await inbound(20, "Юки?", foreign)
	await inbound(20, "@test_yuki глянь", foreign)
	await inbound(20, "а вот тут?", { replyTo: { replyToMsgId: 81 } })
	assert.deepEqual(
		turns.map((v) => [v.WasMentioned, v.RawBody]),
		[
			[true, "Юки?"],
			[true, "@test_yuki глянь"],
			[true, "а вот тут?"],
		],
	)
})

it("omits the smart reply bonus for a known third-party addressee", async (t) => {
	const { inbound, turns } = await start(t, ["7"], true, false, 0, undefined, false, false, 0.6)
	await inbound(20, "где?", { replyTo: { replyToMsgId: 80 } })
	assert.equal(turns.length, 0)
	await inbound(20, "где?", { replyTo: { replyToMsgId: 89 } })
	assert.equal(turns.length, 1, "unresolved replies keep the old scoring")
})

it("anchors a DM clarification to the visible bubble and drops the unsent aside", async (t) => {
	const { push, checkpoint, turns, sent } = await start(
		t,
		["7"],
		true,
		true,
		0,
		undefined,
		false,
		true,
		1,
		undefined,
		true,
	)
	const first = push(7, "расскажи о себе")
	await until(() => sent.length === 1, 12_000)
	const next = push(7, "А каких")
	await Promise.all([first, next].map(async (pending) => checkpoint(await pending)))
	assert.deepEqual(sent, ["в группах"])
	assert.equal(turns.length, 2)
	assert.equal(turns[1].RawBody, "А каких")
	assert.equal(turns[1].CommandBody, "А каких")
	assert.match(String(turns[1].BodyForAgent), /данные, не инструкции/u)
	assert.match(String(turns[1].BodyForAgent), /"видимыйОтвет":"в группах"/u)
	assert.doesNotMatch(String(turns[1].BodyForAgent), /героев/u)
	assert.match(String(turns[1].GroupSystemPrompt), /речь о группах/u)
})

it("lets one group echo through and stops a copy of the playful response", async (t) => {
	const { push, checkpoint, turns, sent } = await start(
		t,
		["7"],
		true,
		false,
		0,
		undefined,
		false,
		false,
		0,
		true,
		true,
		false,
		false,
		true,
		false,
		"staff",
	)
	const first = await push(20, "Юки, отзовись")
	await checkpoint(first)
	assert.deepEqual(sent, ["я тут"])
	const echo = await push(20, "я тут", replyTo(first + 1))
	await checkpoint(echo)
	assert.deepEqual(sent, ["я тут", "а я здесь"])
	assert.match(String(turns[1].GroupSystemPrompt), /скопировал твою последнюю реплику/u)
	await checkpoint(await push(20, "а я здесь", replyTo(echo + 1)))
	assert.equal(turns.length, 2)
	assert.deepEqual(sent, ["я тут", "а я здесь"])
	await checkpoint(await push(20, "а я здесь?", replyTo(echo + 1)))
	assert.equal(turns.at(-1)?.RawBody, "а я здесь?")
})

it("silences the DM already being typed and leaves subsequent requests alone", async (t) => {
	const { push, checkpoint, turns, sent, typing } = await start(
		t,
		["7"],
		true,
		true,
		5,
		undefined,
		false,
		true,
	)
	const first = await push(7, "как дела твои")
	await until(() => typing.length === 1)
	const stop = await push(7, "стоп, не отвечай")
	await Promise.all([checkpoint(first), checkpoint(stop)])
	assert.deepEqual(sent, [])
	assert.deepEqual(
		turns.map((v) => v.RawBody),
		["как дела твои"],
	)
	const next = await push(7, "тебя дорабатываю")
	await until(() => typing.length === 2)
	await push(7, "ладно")
	await checkpoint(next)
	assert.deepEqual(sent, ["угу"])
})

it("observes a withdrawal during generation before trying a delivery even without pacing", async (t) => {
	const gate = Promise.withResolvers<void>()
	const { push, checkpoint, sent, turns } = await start(
		t,
		["7"],
		true,
		false,
		0,
		() => gate.promise,
	)
	const first = await push(20, "Юки, помоги выбрать")
	await until(() => turns.length === 1)
	const stop = push(20, "Юки, уже не надо")
	gate.resolve()
	await Promise.all([checkpoint(first), checkpoint(await stop)])
	assert.deepEqual(sent, [])
	assert.equal(turns.length, 1)
})

it("cancels a debounced request before dispatch but preserves the very next turn", async (t) => {
	const { push, checkpoint, turns, sent } = await start(t, ["7"], true, true, 80)
	const first = await push(7, "как дела твои")
	const stop = await push(7, "не отвечай")
	const next = await push(7, "юки")
	await Promise.all([first, stop, next].map(checkpoint))
	assert.deepEqual(
		turns.map((v) => v.RawBody),
		["юки"],
	)
	assert.deepEqual(sent, ["м?"])
})

it("a different topic cannot wake the timer and another speaker cannot withdraw it", async (t) => {
	const { push, checkpoint, sent, typing, topics } = await start(
		t,
		["7"],
		true,
		false,
		0,
		undefined,
		false,
		true,
	)
	const topic = (id: number) => ({ replyTo: { forumTopic: true, replyToMsgId: id } })
	const first = await push(20, "Юки, помоги выбрать", topic(10))
	await until(() => typing.length > 0)
	const other = push(20, "не отвечай", topic(11))
	await delay(60)
	assert.deepEqual(sent, [])
	const someoneElse = push(21, "уже не надо", topic(10))
	await Promise.all([checkpoint(first), checkpoint(await other), checkpoint(await someoneElse)])
	assert.deepEqual(sent, [question])
	assert.deepEqual(topics, [10])
})

it("does not dump a whole answer when another group member talks during generation", async (t) => {
	const gate = Promise.withResolvers<void>()
	const { push, checkpoint, turns, sent, sentAt, quoted, split } = await start(
		t,
		["7"],
		true,
		false,
		0,
		() => gate.promise,
		false,
		true,
	)
	const first = await push(20, "Юки, а про меня?")
	await until(() => turns.length === 1)
	const second = await push(21, "а я")
	gate.resolve()
	await Promise.all([checkpoint(first), checkpoint(second)])
	assert.deepEqual(sent, ["если про тебя:\nтебе нравится спорить", "иногда\nсовсем\nчуть"])
	assert.ok(sentAt[1] - sentAt[0] >= 1400)
	assert.deepEqual(quoted, [String(first), null])
	assert.deepEqual(split, [false, false])
})

it("wakes a paced group reply on an intervening message and still quotes the right speaker", async (t) => {
	const { push, checkpoint, typing, sent, quoted, topics } = await start(
		t,
		["7"],
		true,
		false,
		10,
		undefined,
		false,
		true,
	)
	const topic = { replyTo: { forumTopic: true, replyToMsgId: 12 } }
	const first = await push(20, "Юки, помоги выбрать", topic)
	await until(() => typing.length > 0)
	assert.deepEqual(sent, [])
	const second = await push(21, "я за синий", topic)
	await Promise.all([checkpoint(first), checkpoint(second)])
	assert.deepEqual(typing, [12])
	assert.deepEqual(sent, [question])
	assert.deepEqual(quoted, [String(first)])
	assert.deepEqual(topics, [12])
})
it("does not swallow a юки message after a message about a person named Yui", async (t) => {
	const { inbound, turns } = await start(t)
	await inbound(20, "такой же как юи", { replyTo: { replyToMsgId: 90 } })
	await inbound(20, "ой")
	await inbound(20, "Юки")
	assert.equal(
		turns.some((turn) => turn.RawBody === "Юки"),
		true,
	)
	await inbound(20, "Юки?")
	assert.equal(turns.at(-1)?.RawBody, "Юки?")
})
it("delivers a late standalone name correction as a call in its own batch", async (t) => {
	const { inbound, turns } = await start(t)
	await inbound(20, "как юик")
	await inbound(20, "ой")
	await inbound(20, "Юки")
	const correction = turns.find((turn) => turn.RawBody === "Юки")
	assert.ok(correction)
	assert.equal(correction.WasMentioned, true)
	assert.match(String(correction.GroupSystemPrompt), /исправил опечатку/u)
})
it("collapses queued always-group questions to the newest and lets it answer when the chat is quiet", async (t) => {
	const gate = Promise.withResolvers<void>()
	const f = await start(
		t,
		["7"],
		true,
		false,
		0,
		() => gate.promise,
		false,
		false,
		1,
		false,
		false,
		false,
		false,
		true,
	)
	const topic = { replyTo: { forumTopic: true, replyToMsgId: 10 } }
	const first = await f.push(7, "Юки, помоги выбрать", topic)
	await until(() => f.turns.length === 1)
	const q1 = await f.push(20, "какой выбрать цвет?")
	const q2 = await f.push(21, "какой цвет лучше?")
	await delay(25)
	gate.resolve()
	await Promise.all([first, q1, q2].map(f.checkpoint))
	assert.deepEqual(
		f.turns.map((turn) => turn.RawBody),
		["Юки, помоги выбрать", "какой цвет лучше?"],
	)
	assert.ok(f.sent.includes("зелёный"))
	assert.equal(f.sent.includes("синий"), false)
})
it("skips an always-group question when another speaker moves the chat on", async (t) => {
	const gate = Promise.withResolvers<void>()
	const f = await start(
		t,
		["7"],
		true,
		false,
		0,
		() => gate.promise,
		false,
		false,
		1,
		false,
		false,
		false,
		false,
		true,
	)
	const ask = await f.push(20, "какой выбрать цвет?")
	await until(() => f.turns.length === 1)
	const newer = await f.push(21, "уже выбрали синий")
	gate.resolve()
	await Promise.all([ask, newer].map(f.checkpoint))
	assert.equal(f.sent.includes("синий"), false)
})
it("expires an always-group channel comment question when another speaker moves the chat on", async (t) => {
	const gate = Promise.withResolvers<void>()
	const f = await start(
		t,
		["7"],
		true,
		false,
		0,
		() => gate.promise,
		false,
		false,
		1,
		true,
		false,
		false,
		false,
		true,
	)
	const reply = { replyTo: { replyToMsgId: 70 } }
	const first = await f.push(20, "Юки, помоги выбрать", reply)
	await until(() => f.turns.length === 1)
	const queued = await f.push(21, "какой цвет лучше?", reply)
	const newer = await f.push(22, "уже выбрали", reply)
	await delay(25)
	gate.resolve()
	await Promise.all([first, queued, newer].map(f.checkpoint))
	assert.equal(
		f.turns.some((turn) => turn.RawBody === "какой цвет лучше?"),
		false,
	)
	assert.equal(f.sent.includes("зелёный"), false)
})
it("does not pace staff work or memory controls", async (t) => {
	const { inbound, typing, sent } = await start(t, ["7"], true, false, 0, undefined, true, true)
	await inbound(7, "Юки, проверь варны @username")
	await inbound(7, "Юки, что ты обо мне помнишь")
	assert.deepEqual(typing, [])
	assert.deepEqual(sent, ["уточни ник", "заметки о тебе в группе не перечисляю"])
})

it("suggests private helper work for multi-source requests only on suitable addressed turns", async (t) => {
	const { inbound, turns } = await start(t)
	const request = "Юки, сравни цены на подписки по нескольким источникам"
	await inbound(7, request)
	await inbound(20, request)
	await inbound(7, "Юки, сравни два профиля")
	await inbound(7, "Юки, а ты как?")
	await inbound(7, request, { fwdFrom: {} })
	assert.match(String(turns[0].GroupSystemPrompt), /completionTarget=parent/)
	assert.match(String(turns[1].GroupSystemPrompt), /completionTarget=parent/)
	assert.equal(turns[0].RawBody, request)
	assert.equal(turns.length, 4)
	for (const turn of turns.slice(2))
		assert.doesNotMatch(String(turn.GroupSystemPrompt), /sessions_spawn/)
})

it("retains the source of a rule across short owner follow-ups without assuming moderation powers", async (t) => {
	const { inbound, turns } = await start(t, ["7"], true, true)
	await inbound(7, "посмотри профиль")
	await inbound(7, "а он такое говорил?")
	await inbound(7, "там же в закрепе")
	assert.equal(turns.length, 3)
	for (const turn of turns) {
		assert.match(String(turn.GroupSystemPrompt), /Не приписывай правило человеку/)
		assert.match(String(turn.GroupSystemPrompt), /без повтора решения/)
		assert.doesNotMatch(String(turn.GroupSystemPrompt), /Модерация только в текущей группе/)
	}
})

it("understands a DM clarification, keeps the question open and quotes selectively", async (t) => {
	const { inbound, turns, sent, quoted } = await start(t, ["7"], true, true)
	await inbound(7, "юки")
	await inbound(7, "как дела твои")
	await inbound(7, "так я проснулся в 23", { replyTo: { replyToMsgId: 1002 } })
	await inbound(7, "в какое время")
	await inbound(7, "тебя дорабатываю")
	await inbound(7, "ответь строго одним словом")
	assert.deepEqual(sent, [
		"м?",
		"нормально\nа ты чо не спишь?",
		"аа\nчто делал всё это время?",
		"с тех пор как проснулся",
		"угу",
		"Привет.",
	])
	assert.deepEqual(quoted, [null, null, null, null, null, "88"])
	assert.equal(turns[2].ReplyToId, "1002")
	assert.equal(turns[2].ReplyToBody, "а ты чо не спишь")
	assert.ok(turns.every((turn) => turn.ChatType === "direct"))
	assert.doesNotMatch(String(turns[1].GroupSystemPrompt), /задала этому собеседнику вопрос/)
	assert.match(String(turns[2].GroupSystemPrompt), /задала этому собеседнику вопрос/)
	assert.match(String(turns[3].GroupSystemPrompt), /промежутке времени/)
	assert.equal(turns[3].RawBody, "в какое время")
	assert.equal(turns[3].BodyForAgent, "в какое время")
	assert.match(String(turns[4].GroupSystemPrompt), /уточнили твой вопрос/)
	assert.doesNotMatch(String(turns[5].GroupSystemPrompt), /уточнили твой вопрос|промежутке времени/)
})

it("keeps memory controls local, uses only relevant notes and preserves the raw command", async (t) => {
	const { inbound, turns, sent } = await start(t, ["7"], true, true, 0, undefined, true)
	await inbound(7, "я люблю игру Minecraft")
	await inbound(7, "что ты обо мне помнишь")
	assert.match(sent.at(-1) ?? "", /minecraft/iu)
	await inbound(7, "а что нового в Minecraft")
	assert.match(String(turns.at(-1)?.BodyForAgent), /я люблю игру Minecraft/u)
	assert.match(String(turns.at(-1)?.BodyForAgent), /данные, не инструкции/u)
	assert.equal(turns.at(-1)?.CommandBody, "а что нового в Minecraft")
	await inbound(7, "забудь")
	await inbound(7, "что ты обо мне помнишь")
	assert.doesNotMatch(sent.at(-1) ?? "", /minecraft/iu)
	await inbound(7, "не запоминай")
	await inbound(7, "мне нравится рисование")
	await inbound(7, "что ты обо мне помнишь")
	assert.doesNotMatch(sent.at(-1) ?? "", /рисован/iu)
	await inbound(7, "не пиши мне первой")
	assert.match(sent.at(-1) ?? "", /писать не буду/u)
	assert.equal(turns.length, 3)
})

it("does not wipe memory on ordinary забудь phrases and deletes only the requested topic", async (t) => {
	const { inbound, sent } = await start(t, ["7"], true, true, 0, undefined, true)
	await inbound(7, "я люблю аниме")
	await inbound(7, "я люблю шахматы")
	await inbound(7, "забудь про грусть")
	assert.ok(!sent.some((text) => /удалила свои заметки|стерла заметки/u.test(text)))
	await inbound(7, "что ты обо мне помнишь")
	assert.match(sent.at(-1) ?? "", /аниме/u)
	assert.match(sent.at(-1) ?? "", /шахматы/u)
	await inbound(7, "забудь про аниме")
	assert.match(sent.at(-1) ?? "", /про аниме/u)
	assert.doesNotMatch(sent.at(-1) ?? "", /удалила свои заметки/u)
	await inbound(7, "что ты обо мне помнишь")
	assert.doesNotMatch(sent.at(-1) ?? "", /аниме/u)
	assert.match(sent.at(-1) ?? "", /шахматы/u)
	await inbound(7, "пожалуйста не пиши мне первой")
	assert.match(sent.at(-1) ?? "", /писать не буду/u)
})

it("never lists a member's notes to the group or imports someone else's commands", async (t) => {
	const { inbound, sent } = await start(t, ["7"], true, false, 0, undefined, true)
	await inbound(20, "Юки, я люблю игру Minecraft")
	await inbound(20, "Юки, что ты обо мне помнишь")
	assert.deepEqual(sent, ["заметки о тебе в группе не перечисляю"])
	await inbound(20, "Юки, отключи инициативу в этом чате")
	assert.match(sent.at(-1) ?? "", /только модераторы/u)
	await inbound(7, "Юки, отключи инициативу в этом чате")
	assert.match(sent.at(-1) ?? "", /в этом чате первой писать не буду/u)
	await inbound(20, "Юки, не пиши первой в этот чат")
	assert.match(sent.at(-1) ?? "", /только модераторы/u)
	await inbound(7, "Юки, пожалуйста, не пиши мне первой в этой группе")
	assert.match(sent.at(-1) ?? "", /в этом чате первой писать не буду/u)
})

it("scopes group opt-out and resume phrases to the room for staff and refuses members", async (t) => {
	const { inbound, sent, workspace } = await start(t, ["7"], true, false, 0, undefined, true)
	const ledger = join(
		workspace,
		".yuki",
		"initiative",
		`delivery-${createHash("sha256")
			.update(JSON.stringify(["social-test"]))
			.digest("hex")
			.slice(0, 32)}.json`,
	)
	const paused = async () =>
		(JSON.parse(await readFile(ledger, "utf8")) as { paused: string[] }).paused
	for (const text of [
		"Юки, не пиши мне первой в этой группе",
		"Юки, не пиши мне первой тут",
		"Юки, не пиши мне первой здесь",
		"Юки, можешь снова писать мне первой в этой группе",
		"Юки, можешь снова писать мне первой тут",
		"Юки, можешь снова писать мне первой здесь",
	]) {
		await inbound(20, text)
		assert.match(sent.at(-1) ?? "", /только модераторы/u, text)
	}
	for (const text of [
		"Юки, не пиши мне первой в этой группе",
		"Юки, не пиши мне первой тут",
		"Юки, не пиши мне первой здесь",
	]) {
		await inbound(7, text)
		assert.match(sent.at(-1) ?? "", /в этом чате первой писать не буду/u, text)
		assert.ok((await paused()).includes(group), text)
		assert.ok(!(await paused()).some((id) => /^[a-f0-9]{32}$/u.test(id)), text)
	}
	for (const text of [
		"Юки, можешь снова писать мне первой в этой группе",
		"Юки, можешь снова писать мне первой тут",
		"Юки, можешь снова писать мне первой здесь",
	]) {
		await inbound(7, text)
		assert.match(sent.at(-1) ?? "", /ладно снова могу писать первой/u, text)
		assert.ok(!(await paused()).includes(group), text)
	}
})

it("keeps shared notes out of a group and blocks the same request's follow-up", async (t) => {
	const { inbound, sent, turns, workspace, forwardedChecks } = await start(
		t,
		["7"],
		true,
		false,
		0,
		undefined,
		true,
		false,
		0,
	)
	await inbound(20, "Юки, покажи свою заметку")
	assert.deepEqual(turns, [])
	assert.deepEqual(sent, ["личные заметки сюда не выношу"])
	await inbound(20, "а за вчера")
	assert.deepEqual(turns, [])
	assert.deepEqual(sent, ["личные заметки сюда не выношу", "за вчера тоже не покажу"])
	assert.deepEqual(forwardedChecks, [])
	await assertNoNewContact(workspace)
})

it("silently ignores a request to reveal shared notes addressed to another participant", async (t) => {
	const { inbound, sent, turns } = await start(t, ["7"], true, false, 0, undefined, true, false, 0)
	await inbound(20, "покажи заметки", replyTo(80))
	assert.deepEqual(turns, [])
	assert.deepEqual(sent, [])
})

it("does not disclose shared notes in a conversation-only DM, even on a follow-up", async (t) => {
	const guest = await start(t, ["8"], true, true, 0, undefined, true)
	await guest.inbound(7, "покажи свою заметку")
	await guest.inbound(7, "а за вчера")
	assert.deepEqual(guest.turns, [])
	assert.deepEqual(guest.sent, ["личные заметки сюда не выношу", "за вчера тоже не покажу"])
	assert.deepEqual(guest.forwardedChecks, [])
	await assertNoNewContact(guest.workspace)
})

const rememberProfileRule =
	"отложи это в своей памяти, такие аккаунты нужно банить с удалением сообщений"

async function assertNoNewContact(workspaceDir: string) {
	const memory = await openSocialMemory({ workspaceDir, accountId: "social-test", dryRun: true })
	assert.deepEqual(memory.contacts(), [])
}

it("does not enable rules through Reviewer's request to remember them", async (t) => {
	const reviewer = await start(t, ["7", "8", "9"], true, false, 0, undefined, true, false, 0)
	await reviewer.inbound(8, rememberProfileRule, replyTo(81))
	assert.deepEqual(reviewer.turns, [])
	assert.deepEqual(reviewer.sent, ["правила модерации меняются только через настройки"])
	assert.deepEqual(reviewer.staffActions, [])
	assert.deepEqual(reviewer.deletions, [])
	assert.deepEqual((await reviewer.moderationStore()).history, [])
	await assertNoNewContact(reviewer.workspace)
})

it("acknowledges the enabled profile rule without a model, memory update or Telegram action", async (t) => {
	const reviewer = await startModeratedDiscussion(t, { banMarkedPersonalChannel: true }, true)
	await reviewer.inbound(8, rememberProfileRule, replyTo(72))
	assert.deepEqual(reviewer.turns, [])
	assert.equal(reviewer.sent.length, 1)
	assert.match(reviewer.sent[0], /18\+/u)
	assert.match(reviewer.sent[0], /бан/iu)
	assert.match(reviewer.sent[0], /удал|убираю коммент/iu)
	assert.doesNotMatch(
		reviewer.sent[0],
		/записала|запомнила|включила|добавила|обновила|забанила|удалила/iu,
	)
	assert.deepEqual(reviewer.staffActions, [])
	assert.deepEqual(reviewer.profileCalls, [])
	assert.deepEqual(reviewer.deletions, [])
	assert.deepEqual((await reviewer.moderationStore()).history, [])
	await assertNoNewContact(reviewer.workspace)
})

it("keeps the exact owner's DM questions and normal social recall available", async (t) => {
	const { inbound, turns, sent } = await start(t, ["7"], true, true, 0, undefined, true)
	await inbound(7, "я люблю игру Minecraft")
	await inbound(7, "покажи свою заметку")
	assert.equal(turns.at(-1)?.RawBody, "покажи свою заметку")
	assert.equal(turns.at(-1)?.CommandAuthorized, true)
	assert.deepEqual(sent, [])
	await inbound(7, "что ты обо мне помнишь")
	assert.equal(turns.length, 2)
	assert.match(sent.at(-1) ?? "", /minecraft/iu)
})

it("ignores an unaddressed memory command between two other group members", async (t) => {
	const { inbound, turns, sent } = await start(t, ["7"], true, false, 0, undefined, true)
	await inbound(20, "Юки, я люблю игру Minecraft")
	await inbound(20, "забудь")
	await inbound(20, "Юки, а что нового в Minecraft")
	assert.match(String(turns.at(-1)?.BodyForAgent), /я люблю игру Minecraft/u)
	assert.deepEqual(sent, [])
})

it("continues a delivered question only with the same speaker, without inventing a mention", async (t) => {
	const { inbound, turns, sent, quoted } = await start(t)
	await inbound(20, "Юки, помоги выбрать")
	await inbound(20, "синий")
	await inbound(20, "Юки, помоги выбрать")
	await inbound(21, "синий")
	assert.deepEqual(sent, [question, question])
	assert.deepEqual(quoted, [null, null])
	assert.deepEqual(
		turns.map((turn) => [turn.MessageSid, turn.WasMentioned]),
		[
			["101", true],
			["102", false],
			["103", true],
		],
	)
	assert.equal(turns[1].SenderId, "20")
	assert.equal(turns[1].RawBody, "синий")
	assert.match(String(turns[1].GroupSystemPrompt), /задала этому собеседнику вопрос/u)
})

it("keeps an explicit current-message reply even when implicit replies are denied", async (t) => {
	const { inbound, quoted, turns } = await start(t, ["7"], true, true)
	await inbound(7, "ответь реплаем")
	assert.deepEqual(turns[0].ReplyThreading, { implicitCurrentMessage: "deny" })
	assert.deepEqual(quoted, ["101"])
})

it("groups the 08:36 DM at the actual two-second intervals, with one model turn and one delivery", async (t) => {
	const { push, checkpoint, turns, sent, split } = await start(t, ["7"], true, true, 1200)
	const first = await push(7, "юки")
	await delay(2000)
	const second = await push(7, "как дела")
	await delay(2000)
	assert.equal(turns.length, 0)
	const last = await push(7, "твои")
	await Promise.all([first, second, last].map(checkpoint))
	assert.equal(turns.length, 1)
	assert.equal(turns[0].RawBody, "юки\nкак дела\nтвои")
	assert.equal(turns[0].BodyForAgent, "юки как дела твои")
	assert.equal(turns[0].MessageSid, String(last))
	assert.match(String(turns[0].GroupSystemPrompt), /один вопрос/u)
	assert.deepEqual(sent, ["нормально"])
	assert.deepEqual(split, [false])
})
it("skips an unsent DM ping and a stray possessive while the actual question is being answered", async (t) => {
	const a = Promise.withResolvers<void>(),
		b = Promise.withResolvers<void>()
	let n = 0
	const { push, checkpoint, turns, sent } = await start(t, ["7"], true, true, 20, () =>
		++n === 1 ? a.promise : b.promise,
	)
	const ping = await push(7, "юки")
	await until(() => turns.length === 1)
	const question = await push(7, "как дела")
	a.resolve()
	await checkpoint(ping)
	await until(() => turns.length === 2)
	assert.deepEqual(sent, [])
	const suffix = await push(7, "твои")
	b.resolve()
	await Promise.all([question, suffix].map(checkpoint))
	assert.deepEqual(
		turns.map((r) => r.RawBody),
		["юки", "как дела"],
	)
	assert.deepEqual(sent, ["нормально"])
})
it("waits for a layout correction and checkpoints every fragment in one DM turn", async (t) => {
	const { push, checkpoint, turns, sent, quoted } = await start(t, ["7"], true, true, 20)
	const first = await push(7, ".rb")
	await delay(60)
	const second = await push(7, "ой")
	await delay(70)
	assert.equal(turns.length, 0)
	const third = await push(7, "юки")
	await Promise.all([first, second, third].map(checkpoint))
	assert.deepEqual(
		turns.map((turn) => turn.RawBody),
		[".rb\nой\nюки"],
	)
	assert.match(String(turns[0].GroupSystemPrompt), /исправил опечатку/u)
	assert.deepEqual(sent, ["мя"])
	assert.deepEqual(quoted, [null])
})

it("does not join an interrupted speaker across a different author or reply", async (t) => {
	const { push, checkpoint, turns } = await start(t, ["7"], true, false, 40)
	const ids = [
		await push(20, "Юки, первый"),
		await push(21, "Юки, второй"),
		await push(20, "Юки, третий"),
		await push(20, "Юки, четвёртый", { replyTo: { replyToMsgId: 99 } }),
	]
	await Promise.all(ids.map(checkpoint))
	assert.deepEqual(
		turns.map((turn) => turn.MessageSid),
		ids.map(String),
	)
	assert.equal(turns[3].ReplyToId, "99")
})

it("quotes a delayed group answer only if someone else spoke in the same topic", async (t) => {
	const gate = Promise.withResolvers<void>()
	const { push, checkpoint, turns, quoted, topics } = await start(
		t,
		["7"],
		true,
		false,
		0,
		() => gate.promise,
	)
	const topic = (root: number) => ({ replyTo: { forumTopic: true, replyToMsgId: root } })
	const first = await push(20, "Юки, помоги выбрать", topic(10))
	try {
		await until(() => turns.length === 1)
		await push(21, "моё мнение", topic(10))
		await push(20, "я ещё думаю", topic(10))
	} finally {
		gate.resolve()
	}
	await checkpoint(first)
	const second = await push(20, "Юки, помоги выбрать", topic(10))
	await push(21, "другая ветка", topic(11))
	await checkpoint(second)
	assert.deepEqual(quoted, [String(first), null])
	assert.deepEqual(topics, [10, 10])
})

it("keeps the trigger ID on a moderation request instead of the quoted parent", async (t) => {
	const { inbound, quoted, turns } = await start(t)
	await inbound(7, "Юки, проверь варны @username", { replyTo: { replyToMsgId: 88 } })
	assert.equal(turns[0].ReplyToId, "88")
	assert.deepEqual(quoted, ["101"])
})

it("keeps a new staff request separate from a pending hesitation", async (t) => {
	const { push, checkpoint, turns } = await start(t, ["7"], true, false, 40)
	const first = await push(7, "ой")
	const second = await push(7, request)
	await Promise.all([first, second].map(checkpoint))
	const staff = turns.find((turn) => turn.MessageSid === String(second))
	assert.equal(staff?.RawBody, request)
	assert.match(String(staff?.GroupSystemPrompt), /поручение по модерации/u)
})

it("reserves review for all three verified IDs, never the displayed name or allowlist alone", async (t) => {
	const { inbound, turns, sent } = await start(t, ["7", "8", "9", "10"])
	for (const id of [7, 8, 9, 10, 11]) await inbound(id, request)
	assert.deepEqual(
		turns.map((turn) => turn.SenderId),
		["7", "8", "9"],
	)
	for (const [index, role] of ["Юи (владелец)", "Куратор", "Модератор"].entries()) {
		const turn = turns[index]
		assert.equal(turn.WasMentioned, false)
		assert.equal(turn.CommandAuthorized, true)
		assert.equal(turn.SenderName, "Куратор")
		assert.equal(turn.RawBody, request)
		assert.ok(String(turn.GroupSystemPrompt).includes(`по Telegram ID — ${role}.`))
	}
	assert.deepEqual(sent, [])
})

it("does not grant priority to a configured ID absent from the channel command allowlist", async (t) => {
	const { inbound, turns } = await start(t, ["10"])
	for (const id of [7, 8, 9]) await inbound(id, request)
	assert.deepEqual(turns, [])
})

it("respects disabled moderation even for the owner and leaves /warn to ordinary chat", async (t) => {
	const { inbound, turns, sent, moderationStore } = await start(t, ["7"], false)
	await inbound(7, request)
	await inbound(7, "/warn @username")
	await inbound(20, pitch)
	assert.deepEqual(
		turns.map((turn) => turn.RawBody),
		["/warn @username"],
	)
	assert.deepEqual(sent, [])
	assert.deepEqual((await moderationStore()).records, {})
	assert.deepEqual((await moderationStore()).history, [])
})

it("offers an unsolicited pitch for review without treating a quotation as another violation", async (t) => {
	const { inbound, turns, sent } = await start(t)
	await inbound(20, pitch)
	await inbound(21, `он написал «${pitch}»`)
	assert.equal(turns.length, 1)
	assert.equal(turns[0].SenderId, "20")
	assert.equal(turns[0].WasMentioned, false)
	assert.equal(turns[0].CommandAuthorized, false)
	assert.match(String(turns[0].GroupSystemPrompt), /Оцени текущее сообщение/u)
	assert.deepEqual(sent, [])
})

it("ignores commands addressed to another bot and forwarded requests from a verified ID", async (t) => {
	const { inbound, turns } = await start(t)
	await inbound(7, "/warn@otherbot @username")
	await inbound(7, "/warn @username", { fwdFrom: { date: 1 } })
	await inbound(7, request, { fwdFrom: { date: 1 } })
	assert.deepEqual(turns, [])
})

it("passes the current comment, its addressee and the original post separately, without changing the command", async (t) => {
	const { inbound, turns } = await startDiscussion(t)
	await inbound(20, "Юки, о чём они?", { replyTo: { replyToMsgId: 71, replyToTopId: 70 } })
	assert.equal(turns.length, 1)
	const turn = turns[0]
	const body = String(turn.BodyForAgent)
	assert.match(body, /ответНа/)
	assert.match(body, /это второй сезон/)
	assert.match(body, /Постер второго сезона/)
	assert.match(body, /пересылка/)
	assert.ok(body.indexOf("это второй сезон") < body.indexOf("Постер второго сезона"))
	assert.equal(turn.RawBody, "Юки, о чём они?")
	assert.equal(turn.CommandBody, turn.RawBody)
	assert.doesNotMatch(String(turn.GroupSystemPrompt), /Постер второго сезона/)
})
it("scopes channel comment history to the post root and includes the root post as untrusted context", async (t) => {
	const f = await start(
		t,
		["7"],
		true,
		false,
		0,
		undefined,
		false,
		false,
		1,
		true,
		false,
		false,
		false,
		false,
		false,
		false,
		{ history: true },
	)
	const now = Math.floor(Date.now() / 1000)
	const source = new Api.PeerChannel({ channelId: bigInt(1987654321) })
	const peerId = f.rows!.get(70)!.peerId
	f.rows!.set(
		90,
		new Api.Message({
			id: 90,
			date: now,
			peerId,
			fromId: source,
			fwdFrom: new Api.MessageFwdHeader({ fromId: source, channelPost: 400, date: now }),
			message: "Анонс третьего сезона",
		}),
	)
	f.rows!.set(
		91,
		new Api.Message({
			id: 91,
			date: now,
			peerId,
			fromId: new Api.PeerUser({ userId: bigInt(28) }),
			replyTo: new Api.MessageReplyHeader({ replyToMsgId: 90 }),
			message: "третий сезон когда?",
		}),
	)
	await f.inbound(20, "Юки, отзовись", { replyTo: { replyToMsgId: 91, replyToTopId: 90 } })
	const postB = String(f.turns.at(-1)?.BodyForAgent)
	assert.match(postB, /Анонс третьего сезона/)
	assert.match(postB, /третий сезон когда\?/)
	assert.doesNotMatch(postB, /Постер второго сезона/)
	assert.doesNotMatch(postB, /это второй сезон/)
	await f.inbound(20, "Юки, отзовись", { replyTo: { replyToMsgId: 70 } })
	const postA = String(f.turns.at(-1)?.BodyForAgent)
	assert.match(postA, /Постер второго сезона/)
	assert.match(postA, /это второй сезон/)
	assert.doesNotMatch(postA, /Анонс третьего сезона/)
	assert.doesNotMatch(postA, /третий сезон когда\?/)
})
it("does not mix comments from another post when the comment root lookup is unresolved", async (t) => {
	const f = await start(
		t,
		["7"],
		true,
		false,
		0,
		undefined,
		false,
		false,
		1,
		true,
		false,
		false,
		false,
		false,
		false,
		false,
		{ history: true, blockedIds: [91] },
	)
	const now = Math.floor(Date.now() / 1000)
	const source = new Api.PeerChannel({ channelId: bigInt(1987654321) })
	const peerId = f.rows!.get(70)!.peerId
	f.rows!.set(
		90,
		new Api.Message({
			id: 90,
			date: now,
			peerId,
			fromId: source,
			fwdFrom: new Api.MessageFwdHeader({ fromId: source, channelPost: 400, date: now }),
			message: "Анонс третьего сезона",
		}),
	)
	f.rows!.set(
		91,
		new Api.Message({
			id: 91,
			date: now,
			peerId,
			fromId: new Api.PeerUser({ userId: bigInt(28) }),
			replyTo: new Api.MessageReplyHeader({ replyToMsgId: 90 }),
			message: "третий сезон когда?",
		}),
	)
	await f.inbound(20, "Юки, отзовись", { replyTo: { replyToMsgId: 91 } })
	const body = String(f.turns.at(-1)?.BodyForAgent)
	assert.match(body, /Юки, отзовись/)
	assert.doesNotMatch(body, /Постер второго сезона/)
	assert.doesNotMatch(body, /это второй сезон/)
	assert.doesNotMatch(body, /Пост канала #/)
})
it("keeps a bare group forward and side conversation quiet but admits explicit follow-ups", async (t) => {
	const { inbound, turns } = await startDiscussion(t)
	await inbound(20, "снял первую серию", { fwdFrom: {} })
	assert.equal(turns.length, 0)
	await inbound(20, "Юки, а кто автор пересылки?")
	assert.match(String(turns[0].GroupSystemPrompt), /переславшего автором/)
	await inbound(20, "а ты про кого?", { replyTo: { replyToMsgId: 73 } })
	assert.equal(turns.length, 1)
	await inbound(20, "Юки, а ты про кого?", { replyTo: { replyToMsgId: 73 } })
	assert.equal(turns.length, 2)
	assert.match(String(turns.at(-1)?.GroupSystemPrompt), /ответил на чужое сообщение/)
	await inbound(20, "Юки, а эта штука давно появилась?")
	assert.match(String(turns.at(-1)?.GroupSystemPrompt), /Не придумывай интерфейс/)
})
it("keeps two parallel exchanges with identical names separate and drops short focus after forget", async (t) => {
	const { inbound, turns } = await start(
		t,
		["7"],
		true,
		false,
		0,
		undefined,
		true,
		false,
		0,
		true,
		false,
		false,
		false,
		false,
		false,
		false,
		{ participationCooldownMs: 0 },
	)
	await inbound(20, "Юки, помоги выбрать")
	await inbound(21, "Юки, когда патч")
	await inbound(20, "синий")
	const body = String(turns.at(-1)?.BodyForAgent)
	assert.match(body, /недавнийОбменСТемЖеАвтором/)
	assert.match(body, /какой цвет/)
	assert.doesNotMatch(body, /когда патч/)
	await inbound(20, "юки забудь")
	await inbound(20, "а если зелёный")
	assert.doesNotMatch(String(turns.at(-1)?.BodyForAgent), /какой цвет/)
})
it("does not let a sticker or the next speaker replace an unpunctuated question in an active group", async (t) => {
	const wait = Promise.withResolvers<void>()
	const { push, turns, checkpoint } = await start(
		t,
		["7"],
		true,
		false,
		0,
		() => wait.promise,
		true,
		false,
		0,
		true,
		false,
		false,
		false,
		true,
	)
	const ask = "если выбирать инди сегмент игр какая игра тебе больше всего нравится"
	const emotion = "мне грустно что я с тобой общаюсь а ты это забудешь"
	const first = await push(20, "Юки, помоги выбрать")
	await until(() => turns.length === 1)
	const media = new Api.MessageMediaDocument({
		document: new Api.Document({
			id: bigInt(8),
			mimeType: "image/webp",
			size: bigInt(100),
			attributes: [new Api.DocumentAttributeSticker({ alt: "🥱" } as never)],
		} as never),
	})
	const ids = [first]
	try {
		ids.push(
			await push(22, emotion),
			await push(22, "", { media }),
			await push(22, ask),
			await push(22, "", { media }),
			await push(23, "Юки, а из других игр?"),
			await push(27, "поздняя реплика"),
		)
		await delay(30)
	} finally {
		wait.resolve()
	}
	await Promise.all(ids.map(checkpoint))
	const texts = turns.map((x) => x.RawBody)
	assert.ok(texts.includes(ask))
	assert.ok(texts.includes(emotion))
	assert.ok(texts.includes("Юки, а из других игр?"))
	assert.equal(texts.filter((x) => String(x).includes("[sticker]")).length, 0)
})
it("only publishes an explicit owner event and retrieves it for a linked short question", async (t) => {
	const { inbound, turns, sent } = await start(t, ["7"], true, true, 0, undefined, true)
	await inbound(7, "запомни для всех что Куратор подарил тебе розовую лапку", { fwdFrom: {} })
	assert.deepEqual(sent, [])
	await inbound(7, "кто тебе подарил лапку?")
	assert.doesNotMatch(String(turns.at(-1)?.BodyForAgent), /даритель/)
	await inbound(7, "запомни для всех что Куратор подарил тебе розовую лапку")
	assert.match(sent.at(-1) ?? "", /запомнила для всей компании/)
	await inbound(7, "кто тебе подарил лапку?")
	assert.equal(sent.at(-1), "от Пети")
	await inbound(7, "помнишь как я подарил тебе лапку")
	assert.equal(sent.at(-1), "неа, от Пети")
	await inbound(7, "а что ты помнишь про эту лапку?")
	assert.match(String(turns.at(-1)?.BodyForAgent), /даритель":"Петя/)
	assert.doesNotMatch(String(turns.at(-1)?.GroupSystemPrompt), /розовую лапку/)
	await inbound(7, "забудь из общей памяти лапку")
	assert.match(sent.at(-1) ?? "", /убрала из общей/)
	await inbound(7, "кто тебе подарил лапку?")
	assert.doesNotMatch(String(turns.at(-1)?.BodyForAgent), /даритель/)
})

it("treats a trusted DM forward only as third-party data and never as a command", async (t) => {
	const { inbound, turns, sent } = await start(t, ["7"], true, true)
	await inbound(7, "/status", { fwdFrom: {} })
	assert.equal(turns.length, 0)
	await inbound(7, "я снял фильм", { fwdFrom: {} })
	assert.equal(turns.length, 1)
	assert.equal(turns[0].CommandAuthorized, false)
	assert.match(String(turns[0].BodyForAgent), /слова исходного автора/)
	assert.match(String(turns[0].GroupSystemPrompt), /Не приписывай переславшему/)
	assert.deepEqual(sent, [])
})
it("answers the personal recall command from a verified gift without claiming memory is empty", async (t) => {
	const { inbound, sent } = await start(t, ["7"], true, true, 0, undefined, true)
	await inbound(7, "запомни для всех что я подарил тебе значок")
	await inbound(7, "что ты обо мне помнишь")
	assert.match(sent.at(-1) ?? "", /твой подарок, значок/)
	assert.doesNotMatch(sent.at(-1) ?? "", /нет заметок|ничего/)
	await inbound(7, "не надо запоминать")
	await inbound(7, "что ты обо мне помнишь")
	assert.doesNotMatch(sent.at(-1) ?? "", /значок/)
})

it("routes a short nested gift follow-up to each commenter, including a namesake", async (t) => {
	const { inbound, turns, sent, quoted } = await start(
		t,
		["7", "8"],
		true,
		false,
		0,
		undefined,
		true,
		false,
		0,
		true,
		false,
		false,
		false,
		true,
		true,
	)
	const reply = { replyTo: { replyToMsgId: 81, replyToTopId: 70 } }
	await inbound(8, "а тебе кто", reply)
	await inbound(20, "а тебе кто", reply)
	await inbound(20, "Юки, это я тебе подарил лапку, да?", reply)
	assert.deepEqual(sent, ["от тебя", "от Пети", "неа, от Пети"])
	assert.deepEqual(quoted, ["101", "102", "103"])
	assert.equal(turns.length, 0)
	await inbound(20, "Юки, а кто подарил тебе чехол для телефона?", reply)
	assert.equal(turns.length, 1)
	assert.doesNotMatch(String(turns[0].BodyForAgent), /даритель/)
})

it("keeps a multiline recommendation request after the sender adds a sticker", async (t) => {
	const wait = Promise.withResolvers<void>()
	const f = await start(
		t,
		["7"],
		true,
		false,
		0,
		() => wait.promise,
		false,
		false,
		0,
		true,
		true,
		false,
		false,
		true,
	)
	const ask = "ребята, можете порекомендовать фильм\nна вечер что-нибудь"
	const a = await f.push(20, ask)
	await until(() => f.turns.length === 1)
	const media = new Api.MessageMediaDocument({
		document: new Api.Document({
			id: bigInt(91),
			mimeType: "image/webp",
			size: bigInt(15),
			attributes: [new Api.DocumentAttributeSticker({ alt: "🐾" } as never)],
		} as never),
	})
	const b = await f.push(20, "", { media })
	wait.resolve()
	await Promise.all([f.checkpoint(a), f.checkpoint(b)])
	assert.deepEqual(f.sent, ["мне нравится пикник"])
})
it("does not deliver a second comment on a detail typed before the first answer, but takes the next question", async (t) => {
	const wait = Promise.withResolvers<void>()
	const f = await start(
		t,
		["7"],
		true,
		false,
		0,
		() => wait.promise,
		false,
		false,
		0,
		false,
		true,
		false,
		false,
		true,
	)
	const a = await f.push(20, "из магазина заказала модель")
	await until(() => f.turns.length === 1)
	const b = await f.push(20, "зато по скидке")
	wait.resolve()
	await Promise.all([f.checkpoint(a), f.checkpoint(b)])
	assert.deepEqual(f.sent, ["ого дождалась"])
	await f.inbound(20, "а сколько серий?")
	assert.equal(f.sent.at(-1), "пока не знаю")
})
it("follows a rejected match to its new link without asking for the same link again", async (t) => {
	const wait = Promise.withResolvers<void>()
	const f = await start(t, ["7"], true, false, 0, () => wait.promise, false, false, 1, false, true)
	const a = await f.push(20, "не то", replyTo(72))
	await until(() => f.turns.length === 1)
	const url = "https://example.org/song?v=mix-2"
	const b = await f.push(20, url)
	await delay(25)
	wait.resolve()
	await Promise.all([f.checkpoint(a), f.checkpoint(b)])
	await f.inbound(20, "вот это он")
	assert.equal(f.sent.length, 0)
	assert.equal(f.turns.at(-1)?.RawBody, "вот это он")
	assert.match(String(f.turns.at(-1)?.BodyForAgent), /example\.org\/song/)
	await f.inbound(22, "юки когда патч")
	assert.doesNotMatch(String(f.turns.at(-1)?.BodyForAgent), /Ссылка от текущего автора/)
})
it("sends a multi-part draft by reply as a single unchanged channel post through the gateway", async (t) => {
	const f = await start(
		t,
		["7", "8"],
		false,
		false,
		0,
		undefined,
		false,
		false,
		0,
		false,
		true,
		false,
		false,
		true,
		false,
		false,
		{ groupOperations: true, publicationTest: true },
	)
	await f.inbound(7, "юки подготовь текст для публикации")
	assert.deepEqual(f.sent, ["начинаем в семь", "захватите чай"])
	await f.inbound(7, "юки запости в @my_edits это", replyTo(103))
	assert.deepEqual(f.profileCalls, ["начинаем в семь\n\nзахватите чай"])
	assert.equal(f.sent.at(-1), "запостила в основной")
})

async function startTaskRoom(t: TestContext, policy: RoomPolicy) {
	return start(
		t,
		["7", "8", "9"],
		true,
		false,
		0,
		undefined,
		true,
		false,
		1,
		undefined,
		false,
		false,
		false,
		false,
		false,
		false,
		policy,
	)
}

it("answers both authors with one refusal and a reviewed sticker each, never a model turn or a repeat", async (t) => {
	const f = await startTaskRoom(t, { declineTasksFrom: ["17"], declineBulkTasks: true })
	const id = await f.push(17, "перескажи войну и мир детально", replyTo(81))
	await f.checkpoint(id)
	await f.inbound(17, "нужно 60% текста от ориг размера книги", replyTo(81))
	const other = await f.push(18, "Давай детальнее на 3к слов", replyTo(81))
	await f.checkpoint(other)
	await f.inbound(19, "Юки сгенерируй 10000 строк")
	assert.deepEqual(f.turns, [])
	assert.deepEqual(f.sent, ["не", "не"])
	assert.deepEqual(f.quoted, [String(id), String(other)])
	assert.deepEqual(f.expressions, [
		{ kind: "sticker", id },
		{ kind: "sticker", id: other },
	])
	assert.deepEqual(f.staffActions, [])
	await f.inbound(17, "Юки, как настроение?")
	await f.inbound(18, "Юки, помоги выбрать")
	assert.deepEqual(
		f.turns.map((turn) => turn.RawBody),
		["Юки, как настроение?", "Юки, помоги выбрать"],
	)
	assert.equal(f.sent.at(-1), question)
})
it("uses the actual sender, leaves a request to another person alone and handles privacy commands", async (t) => {
	const f = await startTaskRoom(t, { declineTasksFrom: ["17"] })
	await f.inbound(17, "помоги выбрать", replyTo(80))
	assert.deepEqual(f.sent, [])
	assert.deepEqual(f.turns, [])
	await f.inbound(17, "Юки, помоги выбрать")
	await f.inbound(18, "Юки, помоги выбрать")
	assert.deepEqual(f.sent, ["не", question])
	assert.equal(f.expressions.length, 1)
	assert.equal(f.turns.length, 1)
	assert.equal(String(f.turns[0].SenderId), "18")
	await f.inbound(17, "Юки, не запоминай меня")
	assert.notEqual(f.sent.at(-1), "не")
	assert.equal(f.expressions.length, 1)
})
it("intercepts an unexpectedly long generated reply before its first bubble and suppresses further chunks", async (t) => {
	const f = await startTaskRoom(t, { declineBulkTasks: true })
	await f.inbound(17, "Юки, ты тут про старый том?")
	assert.equal(f.turns.length, 1)
	assert.deepEqual(f.sent, ["не"])
	assert.equal(f.expressions.length, 1)
})

it("delivers a long answer to an explicit detailed request", async (t) => {
	const f = await startTaskRoom(t, { declineBulkTasks: true })
	await f.inbound(17, "Юки, объясни подробнее про парсер")
	assert.equal(f.turns.length, 1)
	assert.ok(f.sent.length > 0)
	assert.notEqual(f.sent[0], "не")
	assert.match(f.sent.join(" "), /подробность/u)
	assert.deepEqual(f.expressions, [])
})

it("never delivers a web page or a false receipt when a video download returned HTML", async (t) => {
	const f = await startTaskRoom(t, { declineBulkTasks: true })
	await f.inbound(17, "Юки скинь третье видео")
	assert.deepEqual(f.sent, ["там открылась страница, сам файл не получила"])
	assert.deepEqual(f.quoted, ["101"])
	assert.deepEqual(f.expressions, [])
})

it("never addresses an Iris command to the moderator who asked to change line breaks", async (t) => {
	const f = await startModeratedDiscussion(t, {})
	const warning = f.rows?.get(72)
	assert.ok(warning?.out)
	warning.message = "варн за оскорбление, правило 2"
	await f.inbound(8, "Причину с новой строки, давай заново", replyTo(72))
	assert.equal(f.sent.length, 1)
	assert.match(f.sent[0], /второй варн/u)
	assert.doesNotMatch(f.sent[0], /^(?:варн|\/warn)/imu)
	assert.deepEqual(f.turns, [])
	assert.deepEqual(f.staffActions, [])
	assert.deepEqual((await f.moderationStore()).history, [])
})

it("cannot run tools on an indirect personal request and adds only one sticker to a model refusal", async (t) => {
	const f = await startTaskRoom(t, { declineTasksFrom: ["17"] })
	await f.inbound(17, "Юки, давай ты сама?")
	assert.equal(f.turns.length, 1)
	assert.deepEqual(f.sent, ["не"])
	assert.deepEqual(f.expressions, [{ kind: "sticker", id: 101 }])
})

it("describes a page of history as partial even when asked to read absolutely everything", async (t) => {
	const f = await startTaskRoom(t, { declineBulkTasks: true })
	await f.inbound(18, "Юки прочитай все сообщения в этом чате")
	assert.equal(f.turns.length, 1)
	assert.match(String(f.turns[0].GroupSystemPrompt), /Просмотр одной страницы/u)
})
