import { type ChildProcess, spawn } from "node:child_process"

import { fileURLToPath } from "node:url"

const DEFAULT_SCRIPT = fileURLToPath(new URL("../scripts/avatar-marker.py", import.meta.url))
const DEFAULT_PYTHON = "python3"
const MAX_INPUT = 1024 * 1024
const MAX_OUTPUT = 64
const TIMEOUT_MS = 3000

export type AvatarMarkerResult = "marked" | "clear" | "unknown"

type Options = {
	pythonPath?: string
	scriptPath?: string
	timeoutMs?: number
}

/**
 * Run the local, offline avatar classifier. The image is sent through stdin
 * and is never written to disk or included in logs. Any missing runtime,
 * malformed output, timeout, or subprocess failure is treated as unknown.
 */
export function runAvatarMarker(data: Buffer, options: Options = {}): Promise<AvatarMarkerResult> {
	if (!Buffer.isBuffer(data) || !data.length || data.length > MAX_INPUT)
		return Promise.resolve("unknown")
	const script = options.scriptPath ?? process.env.YUKI_AVATAR_MARKER ?? DEFAULT_SCRIPT
	const python =
		options.pythonPath ??
		process.env.YUKI_AVATAR_PYTHON ??
		(process.platform === "linux" ? DEFAULT_PYTHON : "python")
	const timeoutMs =
		Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
			? Math.min(options.timeoutMs!, 10_000)
			: TIMEOUT_MS
	return new Promise((resolve) => {
		const ownGroup = process.platform !== "win32"
		let child: ChildProcess
		try {
			child = spawn(python, [script], {
				stdio: ["pipe", "pipe", "ignore"],
				windowsHide: true,
				detached: ownGroup,
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot }),
					OMP_NUM_THREADS: "1",
					OMP_THREAD_LIMIT: "1",
					OPENBLAS_NUM_THREADS: "1",
					PYTHONDONTWRITEBYTECODE: "1",
				},
			})
		} catch {
			resolve("unknown")
			return
		}
		let settled = false
		let output = ""
		const finish = (result: AvatarMarkerResult) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			resolve(result)
		}
		const fail = () => {
			if (settled) return
			finish("unknown")
			// On Linux the local OCR helper runs in the same private group.
			// A stuck helper must not survive a timeout in the Python worker.
			child.stdin?.destroy()
			child.stdout?.destroy()
			if (ownGroup && child.pid) {
				try {
					process.kill(-child.pid, "SIGKILL")
					return
				} catch {
					// The process group may have already exited.
				}
			}
			if (child.pid && child.exitCode == null && child.signalCode == null) child.kill("SIGKILL")
		}
		const timer = setTimeout(fail, timeoutMs)
		const stdout = child.stdout
		const stdin = child.stdin
		child.on("error", fail)
		if (!stdout || !stdin) return fail()
		stdout.on("error", fail)
		stdin.on("error", fail)
		stdout.on("data", (chunk: Buffer) => {
			if (chunk.length + output.length > MAX_OUTPUT) return fail()
			output += chunk.toString("latin1")
		})
		child.once("close", (code) => {
			if (code !== 0 || !stdin.writableFinished) return finish("unknown")
			const value = output.replace(/\r?\n$/u, "")
			finish(value === "marked" || value === "clear" ? value : "unknown")
		})
		try {
			stdin.end(data)
		} catch {
			fail()
		}
	})
}
