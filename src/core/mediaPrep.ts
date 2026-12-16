import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { CliError } from "./errors.js";
import { EXIT_CODES } from "./exitCodes.js";

const execFileAsync = promisify(execFile);

export const RELAY_MAX_BYTES = 200 * 1024 * 1024;

export const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v"]);
export const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".heic", ".heif", ".tiff"]);
export const AUDIO_EXTS = new Set([".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg", ".opus"]);

export type MediaKind = "auto" | "video" | "image" | "audio";

export interface MediaProbeInfo {
  path: string;
  filename: string;
  kind: "video" | "image" | "audio" | "unknown";
  extension: string;
  size_bytes: number;
  size_mb: number;
  exceeds_relay_200mb: boolean;
  ffprobe_available: boolean;
  ffmpeg_available: boolean;
  duration_seconds?: number;
  container?: string;
  width?: number;
  height?: number;
  video_codec?: string;
  fps?: number;
  pixel_format?: string;
  may_have_alpha?: boolean;
  audio_codec?: string;
  sample_rate?: number;
  channels?: number;
}

export interface MediaPrepOptions {
  kind?: MediaKind;
  maxMb?: number;
  maxWidth?: number;
  maxHeight?: number;
  maxFps?: number;
  maxDuration?: number;
  startSeconds?: number;
  targetFormat?: string;
  flattenAlphaBg?: string;
  outDir?: string;
  apply?: boolean;
}

export interface MediaPrepPlan {
  ok?: boolean;
  needs_prep: boolean;
  issues: string[];
  source: MediaProbeInfo;
  output_path: string;
  ffmpeg_command: string[];
  prepared?: MediaProbeInfo;
  error?: string;
}

export function findExecutable(name: string): string | null {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, name.endsWith(ext) ? name : `${name}${ext}`);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

export function inferMediaKind(filePath: string, explicit?: MediaKind): "video" | "image" | "audio" | "unknown" {
  if (explicit && explicit !== "auto") return explicit;
  const ext = path.extname(filePath).toLowerCase();
  if (VIDEO_EXTS.has(ext)) return "video";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (AUDIO_EXTS.has(ext)) return "audio";
  return "unknown";
}

function parseRate(rateStr?: string): number | undefined {
  if (!rateStr) return undefined;
  if (!rateStr.includes("/")) {
    const val = Number(rateStr);
    return Number.isFinite(val) && val > 0 ? Math.round(val * 1000) / 1000 : undefined;
  }
  const [numS, denS] = rateStr.split("/", 2);
  const num = Number(numS);
  const den = Number(denS);
  if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
    return Math.round((num / den) * 1000) / 1000;
  }
  return undefined;
}

async function readHeadBytes(filePath: string, maxBytes = 65536): Promise<Buffer> {
  const fh = await fs.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export async function nativeImageProbe(filePath: string): Promise<{ width?: number; height?: number }> {
  const data = await readHeadBytes(filePath, 65536);
  // PNG IHDR
  if (
    data.length >= 24 &&
    data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) &&
    data.subarray(12, 16).toString("ascii") === "IHDR"
  ) {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  // GIF
  if (data.length >= 10) {
    const sig = data.subarray(0, 6).toString("ascii");
    if (sig === "GIF87a" || sig === "GIF89a") {
      return { width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
    }
  }
  // JPEG SOF markers
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
    let i = 2;
    const sof = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
    while (i + 9 < data.length) {
      if (data[i] !== 0xff) break;
      const marker = data[i + 1]!;
      if (sof.has(marker)) {
        return { height: data.readUInt16BE(i + 5), width: data.readUInt16BE(i + 7) };
      }
      if (i + 4 > data.length) break;
      const segLen = data.readUInt16BE(i + 2);
      if (segLen < 2) break;
      i += 2 + segLen;
    }
  }
  return {};
}

export async function nativeWavProbe(
  filePath: string,
): Promise<{ channels?: number; sample_rate?: number; duration_seconds?: number }> {
  const data = await readHeadBytes(filePath, 4096);
  if (
    data.length < 44 ||
    data.subarray(0, 4).toString("ascii") !== "RIFF" ||
    data.subarray(8, 12).toString("ascii") !== "WAVE"
  ) {
    return {};
  }
  let offset = 12;
  let channels: number | undefined;
  let sampleRate: number | undefined;
  let byteRate: number | undefined;
  let dataSize: number | undefined;

  while (offset + 8 <= data.length) {
    const chunkId = data.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = data.readUInt32LE(offset + 4);
    if (chunkId === "fmt " && offset + 24 <= data.length) {
      channels = data.readUInt16LE(offset + 10);
      sampleRate = data.readUInt32LE(offset + 12);
      byteRate = data.readUInt32LE(offset + 16);
    } else if (chunkId === "data") {
      dataSize = chunkSize;
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  const durationSeconds =
    byteRate && byteRate > 0 && dataSize !== undefined
      ? Math.round((dataSize / byteRate) * 100) / 100
      : undefined;

  return { channels, sample_rate: sampleRate, duration_seconds: durationSeconds };
}

export async function probeMedia(filePath: string, kind: MediaKind = "auto"): Promise<MediaProbeInfo> {
  const absPath = path.resolve(filePath);
  let stat;
  try {
    stat = await fs.stat(absPath);
  } catch {
    throw new CliError(`File not found: ${filePath}`, {
      code: "file_not_found",
      exitCode: EXIT_CODES.USAGE,
    });
  }
  if (!stat.isFile()) {
    throw new CliError(`Not a file: ${filePath}`, {
      code: "not_a_file",
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const inferred = inferMediaKind(absPath, kind);
  const ffprobeBin = findExecutable("ffprobe");
  const ffmpegBin = findExecutable("ffmpeg");

  const info: MediaProbeInfo = {
    path: absPath,
    filename: path.basename(absPath),
    kind: inferred,
    extension: path.extname(absPath).toLowerCase(),
    size_bytes: stat.size,
    size_mb: Math.round((stat.size / (1024 * 1024)) * 100) / 100,
    exceeds_relay_200mb: stat.size > RELAY_MAX_BYTES,
    ffprobe_available: Boolean(ffprobeBin),
    ffmpeg_available: Boolean(ffmpegBin),
  };

  if (ffprobeBin) {
    try {
      const { stdout } = await execFileAsync(
        ffprobeBin,
        ["-v", "error", "-show_format", "-show_streams", "-of", "json", absPath],
        { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 },
      );
      if (stdout.trim()) {
        const parsed = JSON.parse(stdout) as {
          format?: { duration?: string; format_name?: string };
          streams?: Array<Record<string, unknown>>;
        };
        const fmt = parsed.format || {};
        const streams = parsed.streams || [];
        const vStream = streams.find((s) => s.codec_type === "video");
        const aStream = streams.find((s) => s.codec_type === "audio");
        if (fmt.duration) {
          const d = Number(fmt.duration);
          if (Number.isFinite(d)) info.duration_seconds = Math.round(d * 100) / 100;
        }
        if (fmt.format_name) info.container = fmt.format_name;
        if (vStream) {
          if (typeof vStream.width === "number") info.width = vStream.width;
          if (typeof vStream.height === "number") info.height = vStream.height;
          if (typeof vStream.codec_name === "string") info.video_codec = vStream.codec_name;
          const fps = parseRate(String(vStream.avg_frame_rate || vStream.r_frame_rate || ""));
          if (fps !== undefined) info.fps = fps;
          const pixFmt = String(vStream.pix_fmt || "");
          if (pixFmt) {
            info.pixel_format = pixFmt;
            if (pixFmt.includes("a") && inferred === "image") {
              info.may_have_alpha = true;
            }
          }
        }
        if (aStream) {
          if (typeof aStream.codec_name === "string") info.audio_codec = aStream.codec_name;
          if (aStream.sample_rate) info.sample_rate = Number(aStream.sample_rate);
          if (typeof aStream.channels === "number") info.channels = aStream.channels;
        }
        return info;
      }
    } catch {
      // Fallback to native probe below
    }
  }

  if (inferred === "image") {
    const dims = await nativeImageProbe(absPath);
    if (dims.width && dims.height) {
      info.width = dims.width;
      info.height = dims.height;
    }
  } else if (inferred === "audio" && info.extension === ".wav") {
    const wav = await nativeWavProbe(absPath);
    if (wav.channels) info.channels = wav.channels;
    if (wav.sample_rate) info.sample_rate = wav.sample_rate;
    if (wav.duration_seconds !== undefined) info.duration_seconds = wav.duration_seconds;
  }
  return info;
}

export function evaluateAndBuildCommand(
  meta: MediaProbeInfo,
  options: MediaPrepOptions = {},
): MediaPrepPlan {
  const maxMb = options.maxMb ?? 180;
  const startSeconds = options.startSeconds ?? 0;
  const outDir = path.resolve(options.outDir || ".flowwall-tmp");
  const issues: string[] = [];

  if (meta.size_mb > maxMb) {
    issues.push(`size ${meta.size_mb} MB exceeds ${maxMb} MB target`);
  }
  if (options.maxWidth && meta.width && meta.width > options.maxWidth) {
    issues.push(`width ${meta.width}px exceeds ${options.maxWidth}px`);
  }
  if (options.maxHeight && meta.height && meta.height > options.maxHeight) {
    issues.push(`height ${meta.height}px exceeds ${options.maxHeight}px`);
  }
  if (options.maxFps && meta.fps && meta.fps > options.maxFps) {
    issues.push(`fps ${meta.fps} exceeds ${options.maxFps}`);
  }
  if (options.maxDuration && meta.duration_seconds && meta.duration_seconds > options.maxDuration) {
    issues.push(`duration ${meta.duration_seconds}s exceeds ${options.maxDuration}s`);
  }
  if (options.flattenAlphaBg && meta.may_have_alpha) {
    issues.push("image may include alpha transparency while opaque background was requested");
  }

  const defaultExt =
    meta.kind === "video"
      ? "mp4"
      : meta.kind === "image"
        ? options.flattenAlphaBg
          ? "jpg"
          : "png"
        : meta.kind === "audio"
          ? "mp3"
          : meta.extension.replace(/^\./, "") || "bin";
  const outExt = (options.targetFormat || defaultExt).replace(/^\./, "").toLowerCase();

  if (meta.kind === "video" && ![".mp4", ".mov"].includes(meta.extension) && !options.targetFormat) {
    issues.push(`video container ${meta.extension} should be normalized to .${outExt}`);
  }
  if (meta.kind === "audio" && ![".wav", ".mp3"].includes(meta.extension) && !options.targetFormat) {
    issues.push(`audio container ${meta.extension} should be normalized to .${outExt}`);
  }

  const stem = path.basename(meta.path, path.extname(meta.path));
  const outPath = path.join(outDir, `${stem}_prepared.${outExt}`);
  let cmd: string[] = ["ffmpeg", "-y"];

  if (meta.kind === "video") {
    if (startSeconds > 0) cmd.push("-ss", String(startSeconds));
    cmd.push("-i", meta.path);
    if (options.maxDuration) cmd.push("-t", String(options.maxDuration));
    const vfParts: string[] = [];
    if (options.maxWidth || options.maxHeight) {
      const mw = options.maxWidth || 1920;
      const mh = options.maxHeight || 1920;
      vfParts.push(`scale='min(${mw},iw)':'min(${mh},ih)':force_original_aspect_ratio=decrease`);
    }
    vfParts.push("pad=ceil(iw/2)*2:ceil(ih/2)*2");
    cmd.push("-vf", vfParts.join(","));
    if (options.maxFps) {
      cmd.push("-r", String(Number.isInteger(options.maxFps) ? options.maxFps : options.maxFps));
    }
    cmd.push("-c:v", "libx264", "-preset", "medium", "-pix_fmt", "yuv420p");
    const durationEst = options.maxDuration || meta.duration_seconds;
    if (meta.size_mb > maxMb && durationEst && durationEst > 0) {
      const targetKbps = Math.max(400, Math.floor((maxMb * 8192 * 0.85) / durationEst) - 128);
      cmd.push(
        "-b:v",
        `${targetKbps}k`,
        "-maxrate",
        `${Math.floor(targetKbps * 1.25)}k`,
        "-bufsize",
        `${targetKbps * 2}k`,
      );
    } else {
      cmd.push("-crf", "22");
    }
    cmd.push("-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", outPath);
  } else if (meta.kind === "image") {
    cmd.push("-i", meta.path);
    const vfParts: string[] = [];
    if (options.maxWidth || options.maxHeight) {
      const mw = options.maxWidth || 2048;
      const mh = options.maxHeight || 2048;
      vfParts.push(`scale='min(${mw},iw)':'min(${mh},ih)':force_original_aspect_ratio=decrease`);
    }
    if (options.flattenAlphaBg) {
      const bg = options.flattenAlphaBg;
      const fc =
        `color=c=${bg}:s=16x16[bg];` +
        (vfParts.length > 0 ? `[0:v]${vfParts.join(",")}[fg];` : "[0:v]null[fg];") +
        "[bg][fg]scale2ref[bg2][fg2];[bg2][fg2]overlay=shortest=1:format=auto";
      cmd.push("-filter_complex", fc);
    } else if (vfParts.length > 0) {
      cmd.push("-vf", vfParts.join(","));
    }
    cmd.push("-frames:v", "1", outPath);
  } else if (meta.kind === "audio") {
    if (startSeconds > 0) cmd.push("-ss", String(startSeconds));
    cmd.push("-i", meta.path);
    if (options.maxDuration) cmd.push("-t", String(options.maxDuration));
    cmd.push("-vn", "-ar", "44100", "-ac", "1");
    if (outExt === "wav") {
      cmd.push("-c:a", "pcm_s16le");
    } else {
      cmd.push("-c:a", "libmp3lame", "-b:a", "192k");
    }
    cmd.push(outPath);
  } else {
    cmd = [];
  }

  return {
    needs_prep: issues.length > 0 || startSeconds > 0 || Boolean(options.targetFormat),
    issues,
    source: meta,
    output_path: outPath,
    ffmpeg_command: cmd,
  };
}

export async function prepareMedia(filePath: string, options: MediaPrepOptions = {}): Promise<MediaPrepPlan> {
  const meta = await probeMedia(filePath, options.kind || "auto");
  const plan = evaluateAndBuildCommand(meta, options);

  if (!options.apply) {
    return plan;
  }

  if (plan.ffmpeg_command.length === 0) {
    throw new CliError(`Unsupported media kind '${meta.kind}' for automatic ffmpeg preparation.`, {
      code: "unsupported_media_kind",
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const ffmpegBin = findExecutable("ffmpeg");
  if (!ffmpegBin) {
    throw new CliError("ffmpeg is not installed on PATH. Install ffmpeg or transcode externally before re-running.", {
      code: "ffmpeg_not_found",
      exitCode: EXIT_CODES.USAGE,
    });
  }

  await fs.mkdir(path.dirname(plan.output_path), { recursive: true });
  try {
    await execFileAsync(ffmpegBin, plan.ffmpeg_command.slice(1), {
      timeout: 300_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (err: unknown) {
    const execErr = err as { stderr?: string; message?: string };
    throw new CliError(`ffmpeg failed: ${(execErr.stderr || execErr.message || "").slice(-500)}`, {
      code: "ffmpeg_failed",
      exitCode: EXIT_CODES.GENERAL,
    });
  }

  const preparedKind: MediaKind = meta.kind === "unknown" ? "auto" : meta.kind;
  const prepared = await probeMedia(plan.output_path, preparedKind);
  return {
    ...plan,
    ok: true,
    prepared,
  };
}
