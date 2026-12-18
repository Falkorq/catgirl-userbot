import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

const execute = promisify(execFile)
export const videoByteLimit = 25 * 1024 * 1024
let active = 0

// Only locally chosen programs and options. A seekable file also handles MP4s
// whose movie index is at the end. Telegram filenames never reach the decoder.
async function run(program: "ffprobe" | "ffmpeg", args: string[], timeout: number) {
	const { stdout } = await execute(
		process.platform === "linux" ? `/usr/bin/${program}` : program,
		args,
		{
			timeout,
			killSignal: "SIGKILL",
			windowsHide: true,
			encoding: "buffer",
			maxBuffer: program === "ffprobe" ? 8192 : 2 * 1024 * 1024,
			env: {
				PATH: process.env.PATH,
				...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot }),
			},
		},
	)
	return stdout
}

export async function videoFrames(data: Buffer): Promise<Buffer | undefined> {
	if (
		!Buffer.isBuffer(data) ||
		data.length > videoByteLimit ||
		data.length < 24 ||
		data.toString("latin1", 4, 8) !== "ftyp" ||
		active >= 2
	)
		return
	active++
	let dir: string | undefined
	try {
		dir = await mkdtemp(join(tmpdir(), "yuki-frames-"))
		const file = join(dir, "clip.mp4")
		await writeFile(file, data, { mode: 0o600, flag: "wx" })
		const input = [
			"-v",
			"error",
			"-max_alloc",
			"67108864",
			"-protocol_whitelist",
			"file",
			"-f",
			"mov",
			"-enable_drefs",
			"0",
			"-use_absolute_path",
			"0",
			"-threads",
			"1",
			"-max_pixels",
			"8388608",
		]
		const probe = await run(
			"ffprobe",
			[
				...input,
				"-select_streams",
				"v:0",
				"-show_entries",
				"stream=codec_name,width,height,duration",
				"-of",
				"json",
				file,
			],
			2500,
		)
		const stream = JSON.parse(probe.toString("utf8")).streams?.[0]
		const duration = Number(stream?.duration)
		if (
			!(duration > 0 && duration <= 300) ||
			!["h264", "hevc", "vp9", "av1", "mpeg4"].includes(stream.codec_name) ||
			!(stream.width > 0 && stream.height > 0 && stream.width * stream.height <= 8388608)
		)
			return
		const filter = [
			"setpts=PTS-STARTPTS",
			`fps=9/${duration.toFixed(6)}:start_time=0:round=near:eof_action=pass`,
			"scale=448:448:force_original_aspect_ratio=decrease:force_divisible_by=2",
			"setsar=1",
			"tile=3x3:padding=3:color=0x303030",
		].join(",")
		const jpeg = await run(
			"ffmpeg",
			[
				"-nostdin",
				"-filter_threads",
				"1",
				...input,
				"-i",
				file,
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
				filter,
				"-c:v",
				"mjpeg",
				"-q:v",
				"4",
				"-f",
				"image2pipe",
				"pipe:1",
			],
			10000,
		)
		if (
			jpeg.length > 128 &&
			jpeg.readUInt16BE(0) === 0xffd8 &&
			jpeg.readUInt16BE(jpeg.length - 2) === 0xffd9
		)
			return jpeg
	} catch {
		// A missing decoder, unsupported track or deadline falls back to Telegram's preview.
		return
	} finally {
		if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
		active--
	}
}
