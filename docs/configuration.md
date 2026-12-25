# Configuration guide · Настройка Юки

[English README](../README.md) · [Русское описание](../README.ru.md) · [Starter configuration](../examples/openclaw.example.json)

The examples below are **fragments**. Merge them into a local configuration. All IDs are illustrative. Start with one private test account. The installed plugin runs code on the gateway machine, so review the checkout before trusting its path.

Все примеры ниже показывают **отдельные поля**. Впиши свои ID только в локальный конфиг и сохрани настройки других агентов. Плагин выполняется на машине шлюза. Перед подключением локального пути проверь исходники.

## First connection

| English | Русский |
|---|---|
| Use [your Telegram API credentials](https://core.telegram.org/api/obtaining_api_id). Use `npm run auth` on the target machine and keep its terminal private. | Получи [ключи приложения Telegram](https://core.telegram.org/api/obtaining_api_id). При запуске `npm run auth` на машине шлюза скрой экран и историю терминала от посторонних. |
| Put the checkout path in `plugins.load.paths`. Backslashes in JSON strings must be doubled on Windows. The plugin ID is `telegram-userbot`. | Укажи путь к корню проекта в `plugins.load.paths`. В JSON под Windows удвой обратные слеши. ID плагина остаётся `telegram-userbot`. |
| A local source may produce a provenance warning. Verify the absolute path and source before adding an allowlist entry. | Для локального кода OpenClaw может показать предупреждение об источнике. Проверь путь и содержимое перед добавлением в список разрешённых плагинов. |
| Set `allowFrom` to the numeric sender ID of the person testing the DM. Use a second account to test denial. | В `allowFrom` впиши числовой ID того, кто будет писать Юки. С другого аккаунта проверь, что запрет работает. |
| Keep the dedicated `userbot` agent, the channel binding and its `session.dmScope` together. Check the model and credentials on that agent. | Сохрани отдельного агента `userbot`, привязку канала и её `session.dmScope`. Проверь модель и доступ к ней именно у этого агента. |

## One test group

Merge these keys under `channels.telegram-userbot`. The sample lets one person address Yuki in one room by mention or reply. It explicitly disables moderation.

Добавь поля в `channels.telegram-userbot`. В примере один человек может обратиться к Юки в одной группе по упоминанию или ответом. Модерация явно выключена.

```json
{
  "groupPolicy": "allowlist",
  "groups": {
    "-1001234567890": {
      "enabled": true,
      "allowFrom": ["123456789"],
      "requireMention": true,
      "participation": "mention",
      "replyToChannelComments": true,
      "moderation": false
    }
  }
}
```

| Mode | English | Русский |
|---|---|---|
| `mention` | Wait for a direct address or a reply. | Дождаться обращения или ответа на сообщение Юки. |
| `smart` | Set `requireMention` to `false`. Score the message in context and respect a cooldown. A topic hit or a question alone can qualify. `participationChance` (default `0.3`) is the probability of speaking when the score passes `participationThreshold` (default `0.55`); set it to `0.5` to join half of qualifying turns. | Поставить `requireMention: false`. Учитывать контекст и паузу после предыдущего вмешательства. Подходит тема или вопрос по отдельности. `participationChance` (по умолчанию `0.3`) — вероятность ответить, когда оценка прошла `participationThreshold` (по умолчанию `0.55`); поставь `0.5`, чтобы отвечать на половину подходящих реплик. |
| `always` | Consider every admitted message. The agent can still choose silence. | Рассматривать все разрешённые сообщения. Юки всё ещё может промолчать. |

## Task refusals

The two settings are independent. Both default to off under `channels.telegram-userbot`.

| Setting | English | Русский |
|---|---|---|
| `declineTasksFrom` | Use an array of quoted numeric Telegram user IDs. Yuki can still chat with these senders. An ordinary conversation with them cannot invoke tools. | Укажи числовые ID строками в массиве. Юки продолжит разговаривать с этими людьми. В обычной беседе их поручения не запускают инструменты. |
| `groups.<id>.declineBulkTasks` | Set to `true` for one exact group. Yuki declines recognized floods, oversized assignments and genuine bulk continuations. A follow-up to Yuki's normal long answer is not bulk. | Включи для конкретной группы. Просьбы заспамить чат, прислать огромный текст или продолжить настоящий объёмный пересказ получат короткий отказ. Уточнение к обычному длинному ответу Юки не считается объёмным заданием. |

A request addressed to Yuki gets one «не» and a reviewed sticker as a reply to the source message. The channel waits for a text receipt and checks permissions again before sending the sticker. If Telegram cannot confirm delivery, the channel skips a retry. Within 30 seconds it can send one refusal per person and up to two per room and topic. The cooldown lives in memory and resets on restart.

A follow-up to Yuki's normal long answer is not a bulk task. The delivery guard for members without command access still blocks oversized output for floods, quantity and project requests, while explicit requests to explain in detail, show example code or continue are delivered. Staff with command access and full-access accounts are not blocked by that guard.

В обычном разговоре Юки отвечает сама. Решение о поручении опирается на автора сообщения, текст и ответ в той же ветке. Имя в цитате не меняет права. В группе с включённым правилом для длинных заданий есть запасная проверка ответа перед разбивкой. Для участников без командного доступа она срабатывает на 500 словах или после 3 500 знаков, кроме ответов на явные просьбы объяснить подробно, показать пример кода или продолжить. У коротких вопросов, запросов на забывание и действующих команд модерации свои обработчики.

## Channel posts

Set `groupOperations` under `channels.telegram-userbot` to let trusted people make requests from a group. This also enables profile changes, media delivery and scheduled messages. The sender needs an explicit numeric command grant, admission to DMs and access to that group. A wildcard or role label alone grants no account access.

Включи `groupOperations` в разделе `channels.telegram-userbot`, если доверенные участники будут давать поручения из группы. Кроме работы с каналами, эта настройка разрешает менять профиль Юки, отправлять вложения и ставить отложенные сообщения. Участнику нужен явный доступ к командам по числовому ID, допуск к личке и доступ к этой группе.

```json
{
  "groupOperations": true,
  "publications": [
    { "id": "-1001234500011", "handle": "example_studio", "style": "main", "automatic": false },
    { "id": "-1001234500022", "handle": "example_outtakes", "style": "casual", "automatic": false }
  ]
}
```

Replace the example IDs and handles together. Telegram must confirm the same broadcast channel and the required rights. Keep the discussion group in `groups`, with its own ID. Use one channel per style. To allow occasional original posts, set `automatic` on that channel and enable `autonomy` separately. Requested posts work with `automatic` turned off.

Замени и ID, и юзернейм каждого канала. Юки сверит их с Telegram и проверит права. У группы обсуждений свой ID в `groups`. Для каждого стиля можно подключить один канал. Чтобы Юки иногда сама публиковала посты, включи `automatic` у нужного канала и отдельно `autonomy`. В примере выше доступны публикации по просьбе.

| Request | What happens · Результат |
|---|---|
| «юки, как тебе концовка?» + ссылка на пост | Yuki reads the post and discusses it in the group. Юки читает пост и отвечает в группе. |
| «убери ссылку и добавь своё селфи» + ссылка на пост | One edit keeps the original post ID. Юки прикрепляет текущую аватарку и убирает ссылки одной правкой. |
| «сократи последнюю строку» в ответ на подтверждение | The same operator can refer to the post by replying in the same thread for ten minutes. Привязка действует десять минут в той же ветке для автора запроса. |

Yuki checks the post again before editing and after the write. If another editor changed it, read the current version before trying again. Albums are outside the single-post editor. A fresh channel request can use an attached image or Yuki’s current avatar.

Перед сохранением Юки сверяет версию поста, а после правки проверяет результат. Если другой редактор успел что-то изменить, сначала нужно прочитать обновлённый пост. Редактор работает с одиночными постами. К новой публикации можно приложить присланное фото или текущую аватарку Юки.

### Drafts and replies

Reply to the draft in the same group and topic. For ten minutes the plugin can associate the parts of a single draft with the requesting operator. It checks each part in Telegram before publishing. If a part has changed or disappeared, ask Yuki to prepare a fresh version. A restart clears the in-memory association.

Ответь на черновик в том же чате и теме. В течение десяти минут Юки может собрать несколько частей одного ответа для автора запроса. Перед публикацией она сверяет каждую часть с Telegram. Если часть исчезла или изменилась, попроси подготовить новую версию. При перезапуске связь между частями сбрасывается.

| Action | Scope · Область действия |
|---|---|
| `read-channel` | Read recent posts from one configured channel. Последние посты одного подключённого канала. |
| `read-post-replies` | Scan the latest 40 channel posts for direct replies. Read comments through the channel post and verify their [discussion thread](https://core.telegram.org/api/discussion). Юки ищет прямые ответы среди последних 40 постов канала, комментарии читает через сам пост и сверяет ветку обсуждения. |
| `publish` with `replyTo` | Reply to a channel post read during the current turn. Юки отвечает на прочитанный в этом ходе пост канала. У комментариев в группе свои номера. |

## Stickers after a reply

To let Yuki add a sticker after a short reply in a regular group, merge these fields into that group's numeric entry. Keep the existing sender list and moderation setting. This option is off by default and does not let Yuki start a conversation.

Чтобы Юки иногда добавляла стикер после короткого ответа, добавь эти поля в настройки конкретной группы по её числовому ID. Сохрани список разрешённых участников и настройку модерации. По умолчанию эта функция выключена. Она не даёт Юки права начинать разговор.

```json
{
  "requireMention": false,
  "participation": "always",
  "replyToChannelComments": false,
  "expressiveStickers": true
}
```

Yuki waits for Telegram to confirm the text, then pauses. A new message in the thread cancels the follow-up. Local counters distinguish requested stickers from automatic follow-ups and keep ambiguous requests separate.

Юки ждёт подтверждения доставки текста и делает паузу. Новое сообщение в ветке отменяет стикер. В статистике отдельно учитываются стикеры по просьбе, автоматические дополнения к ответу и неоднозначные случаи.

The last checked drawing per mood is remembered for up to a day so a restart does not force the same pick. If only one drawing fits, it can return after the usual pause.

Юки помнит до суток, какой проверенный стикер последним выбрала для каждой эмоции. Если подходит только один рисунок, он может повториться после обычной паузы.

After someone mentions fear or distress, Yuki pauses automatic stickers and reactions for that speaker in that conversation for up to three minutes. Hyperbole, a sports match worry or physical pain does not trigger the pause; laughter or an obvious topic change clears it earlier. A direct sticker request still goes to the agent. The temporary flag contains a message ID and timestamp. It is cleared on restart.

Если собеседник говорит, что ему страшно или тяжело, Юки делает паузу в автоматических стикерах и реакциях для этого человека в этой беседе. Пауза длится до трёх минут. Гипербола, переживание за матч или физическая боль паузу не включают; смех или явная смена темы снимают её раньше. Явную просьбу о стикере по-прежнему получает модель. В оперативной памяти остаются только номер сообщения и время.

## Video previews

For a 3×3 contact sheet, install FFmpeg with `ffprobe` on the gateway host. On Linux the plugin calls `/usr/bin/ffmpeg` and `/usr/bin/ffprobe`. On other platforms it uses `PATH`. The plugin samples supported MP4, MOV, M4V, WebM and MKV clips up to five minutes long and up to 25 MiB, subject to `maxInboundMediaBytes`. A vision model receives the sheet or, if decoding fails, an available Telegram thumbnail. When an audio-capable media model is configured, the plugin also extracts the audio track and transcribes it; if the track cannot be extracted or transcribed, the model is told explicitly that the audio is unavailable. For clips over the limit, only the Telegram thumbnail (if any) is available and the reason is included in the hint. Inbound video originals are not kept in the media store unless `keepVideoOriginals` is enabled; generated collages and thumbnails follow `mediaRetentionDays`.

Для коллажа 3×3 установи FFmpeg с `ffprobe` на машине шлюза. В Linux плагин ищет обе программы в `/usr/bin`, на других системах использует `PATH`. Плагин строит коллаж для MP4, MOV, M4V, WebM и MKV длительностью до пяти минут и размером до 25 МиБ с учётом `maxInboundMediaBytes`. Если настроена аудио-модель, плагин также извлекает звуковую дорожку и расшифровывает её; если звук извлечь или расшифровать не удалось, модель получает явную пометку, что звук недоступен. Для роликов сверх лимита остаётся только обложка из Telegram (если она есть), а причина пишется в подсказке. Оригиналы входящих видео не сохраняются в медиахранилище, если не включён `keepVideoOriginals`; коллажи и обложки живут по `mediaRetentionDays`.

For a follow-up, reply directly to the video or to Yuki’s answer. A short-lived receipt lets the original requester return to that clip in the same thread for ten minutes. The plugin checks the source message and document ID again. Short questions without a question mark also work. A follow-up can go through Yuki’s reply to the same person’s original question about the video.

Для уточнения ответь на само видео или на реплику Юки. Даже если Юки ответила без цитаты, автор запроса может вернуться к ролику в той же ветке в течение десяти минут. Плагин повторно сверяет сообщение и ID видео. Можно спросить «юки кто это» без вопросительного знака, а потом уточнить вопрос реплаем на ответ Юки.

A downloaded web page cannot stand in for a video, even if the server advertises MP4. Outgoing clips pass a container header check. This does not guarantee every frame decodes.

При отправке Юки проверяет заголовок видеофайла. Если сайт вместо ролика вернул страницу входа или ошибку в HTML, она не попадёт в чат под видом видео.

## Delivery diagnostics

With social memory enabled, the plugin writes aggregate counters under `.yuki/metrics/`. The `first-100-delivery-v2-*` report is generated once after 100 addressed turns. Earlier reports remain intact. The separate `.yuki/telegram/undelivered-*` file holds at most 192 hashed entries and checks their age for 24 hours. It never schedules a resend.

При включённой социальной памяти сводные счётчики находятся в `.yuki/metrics/`. После ста адресованных Юки обращений появится отчёт `first-100-delivery-v2-*`. Старые отчёты сохранятся. Для проверки недоставленных ответов Юки учитывает до 192 записей за последние сутки. В файле `.yuki/telegram/undelivered-*` хранятся хеши, время и статус. Повторной отправки из него нет.

## Memory and initiative

Place the following under `channels.telegram-userbot` **after** testing a DM, replacing both IDs. Only opt in people who expect Yuki to contact them. A new contact needs a separate `introductions` entry to receive an initial greeting. Leave this list empty if you only want existing conversations.

После проверки лички замени оба ID и добавь фрагмент в `channels.telegram-userbot`. Включай инициативу только для тех, кто ждёт сообщений Юки. Для знакомства с новым человеком нужен отдельный список `introductions`. Оставь его пустым, если нужны только текущие диалоги.

```json
{
  "allowFrom": ["123456789"],
  "socialMemory": { "enabled": true, "retentionDays": 90 },
  "autonomy": {
    "enabled": true,
    "chats": ["123456789"],
    "introductions": [],
    "disabledChats": [],
    "disabledUsers": [],
    "subjects": ["игры", "книги", "музыка"]
  },
  "backgroundSearch": { "enabled": false, "dailyLimit": 2 }
}
```

For the isolated model calls, the host must authorize the `userbot` agent and the expected direct provider. Merge the following fields under `plugins.entries.telegram-userbot`. This affects model access. The account tool has its own authorization.

Для фоновых решений шлюз должен разрешать вызов модели от агента `userbot`. Добавь этот фрагмент в `plugins.entries.telegram-userbot`. Доступ к инструменту управления аккаунтом проверяется отдельно.

```json
{
  "enabled": true,
  "llm": {
    "allowAgentIdOverride": true,
    "allowedCompletionModels": ["opencode-go/deepseek-v4.1-flash"]
  }
}
```

- **Interests.** `autonomy.subjects` is an optional list of own-topic subjects for autonomous openers. There are no built-in tastes or sticker preferences in the prompt: with no learned interest and an empty list, Yuki skips the "own" opener. **Интересы.** `autonomy.subjects` — необязательный список тем для собственных инициатив. Встроенных вкусов и любимых стикеров в промпте нет: если интерес не выучен и список пуст, инициатива «своя тема» пропускается.
- **Timing.** The account waits at least 90 minutes between starts, five hours in the same room and an hour after chat activity. A quiet day is valid. **Интервалы.** Между инициативами проходит минимум 90 минут на аккаунт и пять часов в том же чате. После активности в чате Юки ждёт хотя бы час.
- **Model.** The [initiative](../src/initiative-model.ts), [game](../src/crocodile-game.ts), [post](../src/post-comment-model.ts) and [sticker](../src/sticker-tone.ts) modules check the direct provider and model ID. **Модель.** Замена провайдера может отключить эти функции даже при исправной обычной переписке.
- **News.** To enable news, configure Brave in OpenClaw and opt in with `backgroundSearch.enabled`. Search topics are restricted to the [source catalogue](../src/yuki-news.ts). **Новости.** Подключи Brave в OpenClaw и включи `backgroundSearch.enabled`. Поиск работает только с темами из каталога.
- **Storage.** Keep `.yuki/`, agent databases, downloads and transcripts private. Model providers can receive the context of a request. **Данные.** Файлы `.yuki/`, базы агента, загрузки и историю держи вне Git. При использовании внешней модели контекст запроса передаётся её провайдеру.

## Moderation

**Set `moderation: false` explicitly on any group that should only chat.** In an admitted room, omitting this field can allow moderation. Check the account's Telegram rights and audit both `commands.allowFrom["telegram-userbot"]` and matching entries in `commands.ownerAllowFrom`. Never grant command access with a wildcard.

**Явно укажи `moderation: false` в каждой группе, где Юки должна только общаться.** Если пропустить это поле, в разрешённой группе может работать модерация. Проверь права самого аккаунта и оба списка команд. Не выдавай доступ к командам через `*`.

| Reply command | Action | Действие |
|---|---|---|
| `/warn` · `/unwarn` | Record or remove a warning | Выдать или убрать предупреждение |
| `/mute 2h` · `/unmute` | Restrict or restore posting | Ограничить или вернуть возможность писать |
| `/ban` · `/unban` | Ban or lift a ban | Забанить или снять бан |
| `/d` | Delete the replied-to message | Удалить сообщение по реплаю |
| `/dwarn` · `/dmute 2h` · `/dban` | Combine deletion with the chosen action | Удалить сообщение и применить выбранную меру |
| `/who` · `/history` | Inspect the target or its moderation history | Узнать участника или посмотреть историю мер |

**Changing the duration of a current ban**

With `moderation: true`, a configured priority sender with command access can reply to Yuki’s ban confirmation within ten minutes or directly address Yuki in a reply to the banned member. The plugin checks the current ban and rights, changes the expiration once, then reads it back. The confirmation link is held in memory and expires on restart. If Telegram cannot confirm the result, check the member’s status before taking further action. A change of term never unbans the member or repeats message cleanup.

**Как изменить срок действующего бана**

При `moderation: true` участник из `prioritySenders` с доступом к командам может ответить на подтверждение Юки в течение десяти минут. Например, «измени срок бана на 7 дней». После перезапуска можно обратиться к Юки реплаем на сообщение самого участника. Плагин проверяет действующий бан и права, один раз меняет срок и сверяет дату окончания в Telegram. Если подтверждения нет, сначала проверь статус участника. При смене срока Юки не снимает бан и не запускает повторное удаление сообщений.

**Optional policies for an exact group**

- `deleteAdminBotByReply` allows a narrow exception for an authorized direct reply to an admin bot's message. It does not authorize a ban. / Разрешает удалить конкретное сообщение бота-админа по прямому реплаю доверенного участника.
- `cleanSpamAfterBan` cleans up verified spam after a confirmed ban. / Убирает подтверждённый спам после состоявшегося бана.
- `banMarkedPersonalChannel` can ban an otherwise ordinary commenter for an explicit adult marker in their linked channel title, bio or avatar. It requires `replyToChannelComments`, cleanup and explicit moderation. False positives are possible. Test in isolation. / Может привести к бану даже за обычный комментарий из-за явной отметки 18+ в названии привязанного канала, описании или на аватаре. Требует режима ответов на комментарии, включённой модерации и очистки. Возможны ложные срабатывания.
- The optional [avatar worker](../scripts/avatar-marker.py) expects Python 3, Pillow, NumPy, OpenCV and Tesseract with English data on PATH. Set `YUKI_AVATAR_PYTHON` to the interpreter and `YUKI_AVATAR_MARKER` to the script if needed. Keep `badge-ref.png` beside the script. / Для локальной проверки аватара нужны Python 3, Pillow, NumPy, OpenCV и Tesseract с английским словарём в PATH. При ошибке проверки результат считается неизвестным.

## Channel discussions

To reply to people, enable `replyToChannelComments` for the discussion group. To comment on new posts as well, enable memory and autonomy, add the **group** to `autonomy.chats` and set `autoCommentChannelId` to the linked broadcast ID and `autoCommentFrom` to the activation time in Unix seconds. Verify the link with Telegram first. Posts by any channel administrator can qualify. Albums receive at most one automatic reply.

Для ответа участникам включи `replyToChannelComments` в настройках группы обсуждений. Для самостоятельных комментариев под постами включи память и инициативу. Добавь **группу** в `autonomy.chats`, в её настройках укажи ID канала в `autoCommentChannelId` и время активации в секундах Unix в `autoCommentFrom`. Плагин сверяет привязку через Telegram. Учитываются публикации любого администратора канала. На альбом приходится максимум один автоматический комментарий.

## Troubleshooting

| Symptom · Проблема | Check · Что проверить |
|---|---|
| Missing plugin · Плагин не найден | `npm run build` → `plugins.load.paths` → `openclaw plugins inspect telegram-userbot` |
| No reply · Нет ответа | `enabled` → `allowFrom` / `denyFrom` → `bindings` → model access / доступ к модели |
| No initiative · Не пишет первой | `socialMemory` → `autonomy.chats` → exact model / точная модель → time and cooldown / время и паузы |
| Missing tools · Нет инструментов | Agent tool policy / политика агента → `telegram_userbot` → authorized DM / права в личке |

To stop the channel, set `channels.telegram-userbot.enabled` to `false` and restart the gateway. If a session is exposed, terminate it in Telegram's device settings and create a fresh session.

Чтобы остановить канал, поставь `channels.telegram-userbot.enabled` в `false` и перезапусти шлюз. При утечке заверши сессию в настройках устройств Telegram и создай новую.
