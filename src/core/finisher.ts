import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { CliError } from "./errors.js";
import { EXIT_CODES } from "./exitCodes.js";
import { findExecutable } from "./mediaPrep.js";

const execFileAsync = promisify(execFile);

export interface FinishOptions {
  inputs: string[];
  outputPath: string;
  bgmPath?: string;
  bgmVolume?: number;
  subtitlePath?: string;
  width?: number;
  height?: number;
  fps?: number;
  dryRun?: boolean;
}

export function buildFinishFfmpegArgs(options: FinishOptions): string[] {
  if (options.inputs.length === 0) {
    throw new CliError("At least one input video clip is required.", {
      code: "missing_inputs",
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const width = options.width ?? 1080;
  const height = options.height ?? 1920;
  const fps = options.fps ?? 30;
  const bgmVolume = options.bgmVolume ?? 0.18;

  const args: string[] = ["-y"];
  for (const inp of options.inputs) {
    args.push("-i", path.resolve(inp));
  }

  const hasBgm = Boolean(options.bgmPath);
  if (options.bgmPath) {
    args.push("-stream_loop", "-1", "-i", path.resolve(options.bgmPath));
  }

  const filterParts: string[] = [];
  const concatInputs: string[] = [];

  options.inputs.forEach((_inp, idx) => {
    filterParts.push(
      `[${idx}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps}[v${idx}]`,
    );
    concatInputs.push(`[v${idx}]`);
  });

  filterParts.push(`${concatInputs.join("")}concat=n=${options.inputs.length}:v=1:a=0[vcat]`);

  let finalVideoLabel = "[vcat]";
  if (options.subtitlePath) {
    const escapedSub = path
      .resolve(options.subtitlePath)
      .replace(/\\/g, "/")
      .replace(/:/g, "\\:")
      .replace(/'/g, "\\'");
    filterParts.push(`[vcat]subtitles='${escapedSub}'[vsub]`);
    finalVideoLabel = "[vsub]";
  }

  args.push("-filter_complex", filterParts.join(";"));
  args.push("-map", finalVideoLabel);

  if (hasBgm) {
    const bgmInputIdx = options.inputs.length;
    args.push(
      "-map",
      `${bgmInputIdx}:a`,
      "-filter:a",
      `volume=${bgmVolume}`,
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-shortest",
    );
  } else {
    args.push("-an");
  }

  args.push(
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    path.resolve(options.outputPath),
  );

  return args;
}

export async function runLocalFinish(options: FinishOptions): Promise<{
  ok: boolean;
  dry_run?: boolean;
  output_path: string;
  ffmpeg_command: string[];
}> {
  const args = buildFinishFfmpegArgs(options);
  const fullCmd = ["ffmpeg", ...args];

  if (options.dryRun) {
    return {
      ok: true,
      dry_run: true,
      output_path: path.resolve(options.outputPath),
      ffmpeg_command: fullCmd,
    };
  }

  const ffmpegBin = findExecutable("ffmpeg");
  if (!ffmpegBin) {
    throw new CliError("ffmpeg is not installed on PATH. Cannot assemble local video.", {
      code: "ffmpeg_not_found",
      exitCode: EXIT_CODES.USAGE,
    });
  }

  await fs.mkdir(path.dirname(path.resolve(options.outputPath)), { recursive: true });
  try {
    await execFileAsync(ffmpegBin, args, {
      timeout: 600_000,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (err: unknown) {
    const execErr = err as { stderr?: string; message?: string };
    throw new CliError(`ffmpeg assembly failed: ${(execErr.stderr || execErr.message || "").slice(-500)}`, {
      code: "ffmpeg_failed",
      exitCode: EXIT_CODES.GENERAL,
    });
  }

  return {
    ok: true,
    output_path: path.resolve(options.outputPath),
    ffmpeg_command: fullCmd,
  };
}
