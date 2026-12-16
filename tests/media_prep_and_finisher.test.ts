import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildFinishFfmpegArgs } from "../src/core/finisher.js";
import { evaluateAndBuildCommand, probeMedia } from "../src/core/mediaPrep.js";

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fw-cli-media-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("mediaPrep & finisher", () => {
  it("probes PNG and WAV binary headers without requiring ffprobe", async () => {
    const dir = await makeTempDir();
    // Minimal PNG signature + IHDR (320x180)
    const png = Buffer.alloc(32);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(13, 8);
    png.write("IHDR", 12, "ascii");
    png.writeUInt32BE(320, 16);
    png.writeUInt32BE(180, 20);
    const pngPath = path.join(dir, "sample.png");
    await fs.writeFile(pngPath, png);

    const pngInfo = await probeMedia(pngPath);
    expect(pngInfo.kind).toBe("image");
    expect(pngInfo.filename).toBe("sample.png");
    if (!pngInfo.ffprobe_available) {
      expect(pngInfo.width).toBe(320);
      expect(pngInfo.height).toBe(180);
    }

    // Minimal valid PCM WAV (44100Hz mono, 1 second = 88200 bytes data)
    const wav = Buffer.alloc(44 + 88200);
    wav.write("RIFF", 0, "ascii");
    wav.writeUInt32LE(36 + 88200, 4);
    wav.write("WAVE", 8, "ascii");
    wav.write("fmt ", 12, "ascii");
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); // PCM
    wav.writeUInt16LE(1, 22); // mono
    wav.writeUInt32LE(44100, 24);
    wav.writeUInt32LE(88200, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36, "ascii");
    wav.writeUInt32LE(88200, 40);
    const wavPath = path.join(dir, "voice.wav");
    await fs.writeFile(wavPath, wav);

    const wavInfo = await probeMedia(wavPath);
    expect(wavInfo.kind).toBe("audio");
    expect(wavInfo.channels).toBe(1);
    expect(wavInfo.sample_rate).toBe(44100);
    expect(wavInfo.duration_seconds).toBe(1);
  });

  it("plans non-destructive video compression & image alpha flattening into .flowwall-tmp/", () => {
    const plan = evaluateAndBuildCommand(
      {
        path: "/work/raw.mov",
        filename: "raw.mov",
        kind: "video",
        extension: ".mov",
        size_bytes: 210 * 1024 * 1024,
        size_mb: 210,
        exceeds_relay_200mb: true,
        ffprobe_available: true,
        ffmpeg_available: true,
        width: 3840,
        height: 2160,
        fps: 60,
        duration_seconds: 20,
      },
      {
        maxMb: 180,
        maxWidth: 1920,
        maxFps: 30,
        maxDuration: 15,
        outDir: ".flowwall-tmp",
      },
    );

    expect(plan.needs_prep).toBe(true);
    expect(plan.issues.length).toBeGreaterThanOrEqual(4);
    expect(plan.output_path).toContain(".flowwall-tmp");
    expect(plan.output_path.endsWith("raw_prepared.mp4")).toBe(true);
    expect(plan.ffmpeg_command).toContain("-b:v");
    expect(plan.ffmpeg_command).toContain("-t");

    const imgPlan = evaluateAndBuildCommand(
      {
        path: "/work/sticker.png",
        filename: "sticker.png",
        kind: "image",
        extension: ".png",
        size_bytes: 1024,
        size_mb: 0.01,
        exceeds_relay_200mb: false,
        ffprobe_available: true,
        ffmpeg_available: true,
        width: 2048,
        height: 2048,
        may_have_alpha: true,
      },
      { flattenAlphaBg: "#FFFFFF", outDir: ".flowwall-tmp" },
    );
    expect(imgPlan.needs_prep).toBe(true);
    expect(imgPlan.output_path.endsWith("sticker_prepared.jpg")).toBe(true);
    expect(imgPlan.ffmpeg_command).toContain("-filter_complex");
  });

  it("builds FFmpeg concat + subtitle + BGM assembly command cleanly", () => {
    const args = buildFinishFfmpegArgs({
      inputs: ["a.mp4", "b.mp4"],
      bgmPath: "bgm.mp3",
      bgmVolume: 0.2,
      subtitlePath: "subs.srt",
      width: 1080,
      height: 1920,
      fps: 30,
      outputPath: "final.mp4",
    });

    const joined = args.join(" ");
    expect(joined).toContain("concat=n=2:v=1:a=0[vcat]");
    expect(joined).toContain("subtitles=");
    expect(joined).toContain("volume=0.2");
    expect(joined).toContain("-stream_loop -1");
  });
});
