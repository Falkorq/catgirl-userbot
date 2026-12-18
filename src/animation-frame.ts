import { execFile } from "node:child_process"

// Use stdin/stdout only. The demuxer and decoder are selected locally and the
// child cannot open network URLs or files referenced by the input container.
export const maxAnimationBytes = 5 * 1024 * 1024
let active = 0
export async function animationFrame(data: Buffer): Promise<Buffer | undefined> {
	if (!Buffer.isBuffer(data) || data.length > maxAnimationBytes || data.length < 16 || active >= 2)
		return
	const gif = /^GIF8[79]a$/u.test(data.toString("latin1", 0, 6))
	if (!gif && data.toString("latin1", 4, 8) !== "ftyp") return
	active++
	try {
		return await new Promise<Buffer | undefined>((resolve) => {
			const child = execFile(
				process.platform === "linux" ? "/usr/bin/ffmpeg" : "ffmpeg",
				[
					"-hide_banner",
					"-nostdin",
					"-loglevel",
					"error",
					"-max_alloc",
					"33554432",
					"-protocol_whitelist",
					"pipe",
					"-threads",
					"1",
					"-max_pixels",
					"4194304",
					"-f",
					gif ? "gif" : "mov",
					"-c:v",
					gif ? "gif" : "h264",
					"-i",
					"pipe:0",
					"-map",
					"0:v:0",
					"-an",
					"-sn",
					"-dn",
					"-frames:v",
					"1",
					"-threads",
					"1",
					"-vf",
					"scale=640:640:force_original_aspect_ratio=decrease",
					"-c:v",
					"mjpeg",
					"-f",
					"image2pipe",
					"pipe:1",
				],
				{
					timeout: 3000,
					killSignal: "SIGKILL",
					windowsHide: true,
					encoding: "buffer",
					maxBuffer: 1024 * 1024,
					env: {
						PATH: process.env.PATH,
						...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot }),
					},
				},
				(error, output) => resolve(!error && output.length ? output : undefined),
			)
			child.stdin?.on("error", () => {
				/* The decoder may close stdin after the first frame. */
			})
			child.stdin?.end(data)
		})
	} catch {
		return
	} finally {
		active--
	}
}
