import { createSimpleChannelSecretContract } from "openclaw/plugin-sdk/channel-secret-basic-runtime"

export const channelSecrets = createSimpleChannelSecretContract({
	channelKey: "telegram-userbot",
	label: "Telegram Userbot",
	accountFields: ["apiHash", "sessionString"],
	channelFields: ["apiHash", "sessionString"],
	mode: "account-inheritance",
})

export const { secretTargetRegistryEntries, collectRuntimeConfigAssignments } = channelSecrets
