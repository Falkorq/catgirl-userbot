import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
	decryptSession,
	encryptSession,
	isEncryptedSession,
	resolveSessionString,
} from "../crypto.js"

describe("crypto", () => {
	it("encrypts and decrypts a session", async () => {
		const original = "1BQANOTREALSESSIONxyz123456789"
		const encrypted = await encryptSession(original)

		assert.notEqual(encrypted, original)
		assert.equal(isEncryptedSession(encrypted), true)
		assert.equal(await decryptSession(encrypted), original)
		assert.equal(await resolveSessionString(encrypted), original)
	})

	it("detects non-encrypted sessions", () => {
		assert.equal(isEncryptedSession("1BQANOTREALSESSIONxyz"), false)
		assert.equal(isEncryptedSession("not-base64!!!"), false)
	})

	it("falls back to a raw base64-looking session string", async () => {
		const raw = Buffer.from("raw-gramjs-session-value").toString("base64")
		assert.equal(isEncryptedSession(raw), true)
		assert.equal(await resolveSessionString(raw), raw)
	})

	it("fails decryption with tampered data", async () => {
		const encrypted = await encryptSession("test-session")
		const tampered = `${encrypted.slice(0, -4)}XXXX`
		await assert.rejects(decryptSession(tampered))
	})
})
