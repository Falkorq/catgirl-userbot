import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

const execute = promisify(execFile)
export const videoByteLimit = 25 * 1024 * 1024
export const videoDurationLimitSec = 300
export const videoAudioByteLimit = 25 * 1024 * 1024
const frameMaxBuffer = 2 * 1024 * 1024
let active = 0
let activeAudio = 0

export type FfmpegRunner = (
	program: "ffprobe" | "ffmpeg",
	args: string[],
	timeout: number,
	maxBuffer?: number,
) => Promise<Buffer>

// Only locally chosen programs and options. A seekable file also handles MP4s
// whose movie index is at the end. Telegram filenames never reach the decoder.
const run: FfmpegRunner = async (program, args, timeout, maxBuffer) => {
	const { stdout } = await execute(
		process.platform === "linux" ? `/usr/bin/${program}` : program,
		args,
		{
			timeout,
			killSignal: "SIGKILL",
			windowsHide: true,
			encoding: "buffer",
			maxBuffer: maxBuffer ?? (program === "ffprobe" ? 8192 : frameMaxBuffer),
			env: {
				PATH: process.env.PATH,
				...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot }),
			},
		},
	)
	return stdout
}

type VideoContainer = "mov" | "matroska"

function videoContainer(data: Buffer): VideoContainer | undefined {
	if (!Buffer.isBuffer(data) || data.length < 24) return
	if (data.toString("latin1", 4, 8) === "ftyp") return "mov"
	if (data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3)
		return "matroska"
}

function inputArgs(container: VideoContainer): string[] {
	const common = [
		"-v",
		"error",
		"-max_alloc",
		"67108864",
		"-protocol_whitelist",
		"file",
		"-threads",
		"1",
		"-max_pixels",
		"8388608",
	]
	return container === "mov"
		? [...common, "-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0"]
		: [...common, "-f", "matroska"]
}

type ProbeResult = {
	streams?: Array<Record<string, unknown>>
	format?: Record<string, unknown>
}

function parseProbe(stdout: Buffer): ProbeResult {
	try {
		const parsed = JSON.parse(stdout.toString("utf8")) as unknown
		return parsed && typeof parsed === "object" ? (parsed as ProbeResult) : {}
	} catch {
		return {}
	}
}

function probeDuration(probe: ProbeResult): number {
	const streamDuration = Number(probe.streams?.[0]?.duration)
	if (Number.isFinite(streamDuration) && streamDuration > 0) return streamDuration
	const formatDuration = Number(probe.format?.duration)
	return Number.isFinite(formatDuration) ? formatDuration : 0
}

function inputFile(container: VideoContainer): string {
	return container === "mov" ? "clip.mp4" : "clip.webm"
}

export async function videoFrames(
	data: Buffer,
	options: { run?: FfmpegRunner } = {},
): Promise<Buffer | undefined> {
	const container = videoContainer(data)
	if (!container || data.length > videoByteLimit || active >= 2) return
	const executeFfmpeg = options.run ?? run
	active++
	let dir: string | undefined
	try {
		dir = await mkdtemp(join(tmpdir(), "yuki-frames-"))
		const file = join(dir, inputFile(container))
		await writeFile(file, data, { mode: 0o600, flag: "wx" })
		const input = inputArgs(container)
		const probe = await executeFfmpeg(
			"ffprobe",
			[
				...input,
				"-select_streams",
				"v:0",
				"-show_entries",
				"stream=codec_name,width,height,duration:format=duration",
				"-of",
				"json",
				file,
			],
			2500,
		)
		const parsed = parseProbe(probe)
		const stream = parsed.streams?.[0]
		const duration = probeDuration(parsed)
		const width = Number(stream?.width)
		const height = Number(stream?.height)
		const codec = String(stream?.codec_name ?? "")
		if (
			!(duration > 0 && duration <= videoDurationLimitSec) ||
			!["h264", "hevc", "vp9", "vp8", "av1", "mpeg4"].includes(codec) ||
			!(width > 0 && height > 0 && width * height <= 8388608)
		)
			return
		const filter = [
			"setpts=PTS-STARTPTS",
			`fps=9/${duration.toFixed(6)}:start_time=0:round=near:eof_action=pass`,
			"scale=448:448:force_original_aspect_ratio=decrease:force_divisible_by=2",
			"setsar=1",
			"tile=3x3:padding=3:color=0x303030",
		].join(",")
		const jpeg = await executeFfmpeg(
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

export type VideoAudioResult =
	| { status: "extracted"; data: Buffer; contentType: "audio/wav" }
	| { status: "no-audio" }
	| { status: "unsupported" }
	| { status: "too-large" }
	| { status: "too-long" }
	| { status: "failed" }

// Extracts the first audio track into a small mono 16 kHz WAV for speech
// transcription. The temp input uses a private directory, a fixed filename and
// a short ffmpeg deadline; the caller only ever sees the bounded PCM buffer.
export async function extractVideoAudio(
	data: Buffer,
	options: {
		run?: FfmpegRunner
		maxDurationSec?: number
		maxOutputBytes?: number
	} = {},
): Promise<VideoAudioResult> {
	if (!Buffer.isBuffer(data)) return { status: "failed" }
	if (data.length > videoByteLimit) return { status: "too-large" }
	const container = videoContainer(data)
	if (!container) return { status: "unsupported" }
	if (activeAudio >= 2) return { status: "failed" }
	const executeFfmpeg = options.run ?? run
	const maxDurationSec = Math.max(1, Math.floor(options.maxDurationSec ?? videoDurationLimitSec))
	const maxOutputBytes = Math.max(1024, Math.floor(options.maxOutputBytes ?? videoAudioByteLimit))
	activeAudio++
	let dir: string | undefined
	try {
		dir = await mkdtemp(join(tmpdir(), "yuki-audio-"))
		const file = join(dir, inputFile(container))
		await writeFile(file, data, { mode: 0o600, flag: "wx" })
		const input = inputArgs(container)
		const probe = await executeFfmpeg(
			"ffprobe",
			[
				...input,
				"-select_streams",
				"a:0",
				"-show_entries",
				"stream=codec_name,channels,sample_rate,duration:format=duration",
				"-of",
				"json",
				file,
			],
			2500,
		)
		const parsed = parseProbe(probe)
		if (!parsed.streams?.length) return { status: "no-audio" }
		if (probeDuration(parsed) > maxDurationSec) return { status: "too-long" }
		const output = join(dir, "audio.wav")
		await executeFfmpeg(
			"ffmpeg",
			[
				"-nostdin",
				"-filter_threads",
				"1",
				...input,
				"-i",
				file,
				"-map",
				"0:a:0",
				"-vn",
				"-sn",
				"-dn",
				"-t",
				String(maxDurationSec),
				"-ac",
				"1",
				"-ar",
				"16000",
				"-c:a",
				"pcm_s16le",
				"-f",
				"wav",
				output,
			],
			15000,
			maxOutputBytes + 65536,
		)
		const wav = await readFile(output)
		if (
			wav.length < 44 ||
			wav.length > maxOutputBytes ||
			wav.toString("latin1", 0, 4) !== "RIFF" ||
			wav.toString("latin1", 8, 12) !== "WAVE"
		)
			return { status: "failed" }
		return { status: "extracted", data: wav, contentType: "audio/wav" }
	} catch {
		return { status: "failed" }
	} finally {
		if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
		activeAudio--
	}
}
