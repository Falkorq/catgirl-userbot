<div align="center">

<p><b>English</b> · <a href="README.ru.md">Русский</a></p>

<h1>Yuki · Catgirl Userbot</h1>

**A self-hosted AI catgirl for your Telegram group**

Yuki can remember who promised to finish a show, ask about it later, or let a single sticker do the talking.

[![TypeScript](https://img.shields.io/badge/TypeScript-6-3178C6?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)
[![OpenClaw](https://img.shields.io/badge/OpenClaw-2026.12.10-7059d4?style=flat-square)](openclaw.plugin.json)
[![Telegram](https://img.shields.io/badge/Telegram-MTProto-26A5E4?style=flat-square&logo=telegram&logoColor=white)](https://core.telegram.org/api)
[![Tests](https://img.shields.io/badge/tests-1013_passed-238636?style=flat-square)](#verification)
[![Stickers](https://img.shields.io/badge/stickers-43-cc5993?style=flat-square)](src/sticker-drawings.ts)
[![License](https://img.shields.io/badge/license-MIT-238636?style=flat-square)](LICENSE)

<img src="docs/preview/yuki-vanilla.png" alt="Yuki · Catgirl Userbot. A paper plane flies toward Vanilla from NEKOPARA against a pale blue sky." width="820" />

<sub>Russian-first dialogue · Direct messages · Groups and channel discussions</sub>

</div>

> [!IMPORTANT]
> Yuki is an [OpenClaw](https://github.com/openclaw/openclaw) channel plugin. It signs in to a regular Telegram account through GramJS and MTProto. Anyone with the session string can act as that account. Use a dedicated test account and a private workspace for your first run.

## Contents

[In conversation](#in-conversation) · [Quick start](#quick-start) · [Access](#access) · [Memory](#memory) · [Autonomy](#autonomy) · [Moderation](#moderation) · [Architecture](#architecture) · [Verification](#verification) · [Credits](#credits)

## In conversation

Imagine two friends talking at once. One asks Yuki for three names for a photo. The other starts planning a trip. A minute later the first person replies **«ок»**. Whose conversation should continue?

Yuki tracks the speaker, the thread and the offer she actually sent. She can pick up that offer without treating someone else's reply as consent. See the [offer rules](src/reply-offers.ts) and [gateway tests](src/__tests__/social-gateway.test.ts).

| When this happens | What Yuki does |
|---|---|
| A friend types a thought in four messages | Groups close messages, tracks typing and can suppress an unsent reply after a withdrawal. |
| Two people chat under a channel post | Follows the reply chain and, when configured, replies to the exact comment. |
| Someone shares a photo or an album | Passes the caption and supported media to OpenClaw. Media interpretation depends on the configured models. |
| A friend asks about a video | Can inspect a [3×3 sheet of frames](docs/configuration.md#video-previews) and follow a reply back to the clip. If only the thumbnail is available, Yuki says so. |
| A smile says enough | Can react, stay quiet or [add a sticker after a short reply](docs/configuration.md#stickers-after-a-reply). The [catalogue](src/sticker-drawings.ts) describes **43 drawings from 6 packs across 15 moods**. The artwork stays on Telegram. |
| A game of «Крокодил» starts | Tracks the host, clues, guesses and end of the round. The optional leader button is restricted to the configured game bot. |
| An admin asks for help | Checks the room, target and permissions before acting. A forwarded name grants no authority. |

## Quick start

Use **Node.js 24.16+ within 24.x or Node.js 26.1+**, npm and a working OpenClaw installation. The tested host and development dependency are **OpenClaw 2026.12.10**. Configure your model provider in OpenClaw first. The example uses `opencode-go/deepseek-v4.1-flash`. Some optional background features check this exact route.

1. Clone the repository and build the plugin on the gateway machine.

   ```bash
   git clone https://github.com/Falkorq/catgirl-userbot.git
   cd catgirl-userbot
   npm ci
   npm run build
   ```

2. Create your own Telegram application in [API development tools](https://my.telegram.org). Run `npm run auth` in a private terminal. Enter your API ID, API hash, phone, login code and 2FA password if requested. The helper prints a session and offers machine-bound encryption. Keep the output private.
3. **Merge** [the example](examples/openclaw.example.json) into your local `~/.openclaw/openclaw.json`. Preserve existing agents, bindings and plugins. Replace the sample path with the absolute checkout directory, provide the three login values and add one trusted person's numeric Telegram ID to `allowFrom`. Leave commands, groups and autonomy off. If the host has a plugin allowlist, include `telegram-userbot`.
4. Run `openclaw config validate` and `openclaw plugins inspect telegram-userbot`. The sample intentionally reports a disabled channel. Set `channels.telegram-userbot.enabled` to `true` locally, validate again and restart the gateway at a suitable time.

   ```bash
   openclaw config validate
   openclaw gateway restart
   openclaw channels status
   ```

5. From the allowed account, send a short DM. Check that a second, unlisted account gets no reply. Run only one gateway per Telegram session.

> [!TIP]
> The example loads the built checkout directly through `plugins.load.paths`. Keep the directory in place. After an update, rebuild and reload the gateway. The package is called `catgirl-userbot` and the OpenClaw channel ID is `telegram-userbot`.

## Access

Start with an empty allowlist. Add capabilities one at a time. Review the [configuration guide](docs/configuration.md) before enabling groups, commands or background work.

| Setting | Scope |
|---|---|
| `allowFrom` and `denyFrom` | Numeric DM senders and exclusions. Denials win. |
| `groupPolicy`, `groups`, `groups.<id>.allowFrom` | Which rooms and which speakers in those rooms may reach Yuki. |
| `commands.allowFrom["telegram-userbot"]` | Privileged command access. An authorized private session can expose account operations if the host enables the optional `telegram_userbot` tool. Keep this list small. |
| `groupOperations` and `publications` | [Group requests and channel editing](docs/configuration.md#channel-posts). Automatic posts are opt-in per channel. |
| `declineTasksFrom` and `groups.<id>.declineBulkTasks` | [Task refusals](docs/configuration.md#task-refusals) for specific users or oversized group requests. Both are opt-in. |
| `prioritySenders` | Labels for verified `owner`, `reviewer` and `moderator` IDs. A label alone grants no permission. |
| `replyPacing` | Budget for the typing delay. Time spent generating the first message counts toward the delay. |

## When several people write at once

Yuki can drop a stale aside and take a correction into account while typing. A sticker leaves the sender’s question in the queue. Cancelled drafts have a separate delivery status so Yuki can tell what the group actually saw. Links, code and timestamps use native Telegram formatting.

[Turn handling](src/turn-freshness.ts) · [Delivery records](src/reply-evidence.ts) · [Formatting](src/telegram-format.ts)

## Memory

A dedicated `userbot` agent, the binding's `per-channel-peer` scope and disabled cross-conversation recall separate DM histories. Workspace files can still be shared. Keep private details out of shared prompts and files.

With `socialMemory.enabled` on, Yuki can remember short facts, plans and corrections for up to 180 days. Personal notes are scoped by account, chat, thread and sender. Shared events start empty. They have their own audience rules, and only selected topic labels can be learned from group discussion.

| Try this in a DM | Effect |
|---|---|
| «что ты обо мне помнишь» | Review personal notes for this conversation. |
| «забудь» | Clear the applicable notes. Telegram and OpenClaw transcripts remain. |
| «не запоминай» / «можешь запоминать» | Pause or resume collection. |
| «не пиши мне первой» / «можешь снова писать первой» | Pause or resume eligible conversation starters. |

## Autonomy

Every five minutes the scheduler checks for an eligible event. A small, isolated model request can choose text, a sticker or silence. The delivery path rechecks permissions, the recipient and recent activity. It reserves a send before dispatch and does not retry an uncertain delivery.

- **10:00–23:00 Moscow time.** Up to four starts per account per day, two for the owner and one per other DM or group. A first introduction needs explicit opt-in and a reply before another approach.
- **Background search.** Up to four searches per day across the account. [The news module](src/yuki-news.ts) uses fixed public topics and checks the publisher, date and substance. It skips unverified items.
- **Channel posts.** A separate opt-in can reply once to a new post or album in a verified discussion group. These replies have their own deduplication ledger and are outside the starter quota.
- **Exact reminders.** Authorized account tools can schedule Telegram messages. The five-minute loop is for optional conversations.

## Channel editing

Send a post link and ask Yuki to shorten the caption, remove links or replace the photo. She reads the original and edits it in place. Reply to her confirmation within ten minutes to continue working on that post. For a virtual selfie, she uses her current Telegram profile picture.

Reply to an approved draft with a request to publish it. Yuki checks the text and link targets against Telegram. If she sent the draft as several messages in one turn, she combines them into one post. Asking why a previous attempt failed opens a discussion of that attempt.

[Channel setup](docs/configuration.md#channel-posts) · [Editor](src/channel-edit.ts) · [How Yuki identifies the post](src/channel-context.ts)

## Moderation

The [12 command forms](src/group-commands.ts) cover warnings, restrictions, deletion and history. Use a direct reply to identify the target. For example, `/warn flood` records a warning, `/mute 2h flood` requests a timed restriction and `/history` shows the target's record. Three active warnings in seven days trigger a seven-day restriction when permitted.

Moderation and group history searches stay in the current room. Owners, trusted command IDs, the account itself and Telegram admins are protected. The optional admin-bot deletion exception is limited to an explicitly requested message. Spam cleanup after a confirmed ban and profile checks require separate room settings. [Read the operational limits](docs/configuration.md#moderation) before enabling either.

## Architecture

```text
Telegram / GramJS
  └─ admission → album & typing buffer → speaker + thread
       ├─ local controls · moderation · live game
       └─ scoped memory → OpenClaw agent → text / sticker / silence
                                                ↓
local scheduler → eligibility → model choice → delivery checks → Telegram
```

| Area | Entry points |
|---|---|
| Channel and transport | [Gateway](src/index.ts) · [Client](src/client.ts) · [Media](src/media.ts) · [Queue](src/chat-queue.ts) |
| Conversation | [Focus](src/dialogue-focus.ts) · [Continuity](src/continuity.ts) · [Pacing](src/reply-pacing.ts) · [Style](src/chat-style.ts) |
| Memory and character | [Personal](src/social-memory.ts) · [Shared](src/company-memory.ts) · [Character](src/character.ts) · [Reflection](src/reflection.ts) |
| Background work | [Scheduler](src/initiative.ts) · [Delivery](src/autonomous-delivery.ts) · [Post ledger](src/post-comment-store.ts) |
| Permissions | [Room tools](src/room-tools.ts) · [Moderation](src/moderation.ts) · [MCP adapter](src/mcp-tools.ts) |

## Verification

```bash
npm run typecheck
npm run lint
npm run build
npm test
npm run stats
```

The public build passed **1,013 tests** across **92 test files** using Node's test runner. The suite uses test doubles for Telegram. The [statistics script](scripts/stats.mjs) counts TypeScript lines under `src/` and separates runtime code from tests and helpers.

| TypeScript | Files | Physical lines | Code lines |
|---|---:|---:|---:|
| Runtime | 100 | 34,470 | 32,381 |
| Tests and helpers | 93 | 26,496 | 25,493 |
| **Total** | **193** | **60,966** | **57,874** |

## Credits

Yuki is a derivative of [overpod's Telegram userbot channel](https://github.com/overpod/openclaw-channel-telegram-userbot) for OpenClaw. It uses [GramJS](https://github.com/gram-js/gramjs) and [@overpod/mcp-telegram](https://www.npmjs.com/package/@overpod/mcp-telegram). Code is released under the [MIT license](LICENSE).

The banner was adapted with ImageGen from an illustration of [Vanilla](https://nekopara.com/en/character/vanilla.html) from NEKOPARA by NEKO WORKs. The character, original artwork and Telegram stickers belong to their respective rights holders.
