import { randomUUID } from "node:crypto"
import { mkdir, rename, rm, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"])

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

function errorCode(error: unknown): string | undefined {
	if (!error || typeof error !== "object" || !("code" in error)) return undefined
	const code = (error as { code?: unknown }).code
	return typeof code === "string" ? code : undefined
}

export async function writeJsonAtomic(
	filePath: string,
	data: unknown,
	options: { dirMode?: number; spaces?: number; trailingNewline?: boolean } = {},
): Promise<void> {
	const dir = dirname(filePath)
	await mkdir(dir, { recursive: true, ...(options.dirMode ? { mode: options.dirMode } : {}) })
	const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
	const serialized =
		JSON.stringify(data, null, options.spaces ?? 2) + (options.trailingNewline ? "\n" : "")
	try {
		await writeFile(tmpPath, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" })
		for (let attempt = 0; ; attempt += 1) {
			try {
				await rename(tmpPath, filePath)
				return
			} catch (error) {
				const code = errorCode(error)
				if (attempt >= 4 || !code || !RETRYABLE_RENAME_CODES.has(code)) throw error
				await sleep(15 * (attempt + 1))
			}
		}
	} finally {
		await rm(tmpPath, { force: true }).catch(() => {})
	}
}
