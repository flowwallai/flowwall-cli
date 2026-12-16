import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { CliError } from "./errors.js";
import { EXIT_CODES } from "./exitCodes.js";
import { runWithConcurrency } from "./uploader.js";

export interface DownloadResult {
  url: string;
  path: string;
  bytes: number;
  skipped: boolean;
}

export function inferExtensionFromUrl(urlStr: string, contentType?: string | null, fallback = ".bin"): string {
  const ct = (contentType || "").split(";", 1)[0]!.trim().toLowerCase();
  const byMime: Record<string, string> = {
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/quicktime": ".mov",
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "audio/mpeg": ".mp3",
    "audio/wav": ".wav",
    "audio/mp4": ".m4a",
  };
  if (ct && byMime[ct]) return byMime[ct]!;
  try {
    const ext = path.extname(new URL(urlStr).pathname);
    if (ext && ext.length <= 8) return ext;
  } catch {
    // ignore
  }
  return fallback;
}

export async function downloadFile(
  url: string,
  destPath: string,
  options: { overwrite?: boolean; timeoutMs?: number } = {},
): Promise<DownloadResult> {
  const absDest = path.resolve(destPath);
  if (!options.overwrite) {
    try {
      const st = await fs.stat(absDest);
      if (st.isFile() && st.size > 0) {
        return { url, path: absDest, bytes: st.size, skipped: true };
      }
    } catch {
      // does not exist yet
    }
  }

  await fs.mkdir(path.dirname(absDest), { recursive: true });
  const resp = await fetch(url, {
    signal: AbortSignal.timeout(options.timeoutMs ?? 300_000),
  });
  if (!resp.ok || !resp.body) {
    throw new CliError(`Failed to download ${url} (HTTP ${resp.status})`, {
      code: "download_failed",
      exitCode: EXIT_CODES.GENERAL,
    });
  }

  const partPath = `${absDest}.part-${process.pid}-${Date.now()}`;
  try {
    const nodeStream = Readable.fromWeb(resp.body as unknown as WebReadableStream<Uint8Array>);
    await pipeline(nodeStream, createWriteStream(partPath));
    await fs.rename(partPath, absDest);
    const st = await fs.stat(absDest);
    return { url, path: absDest, bytes: st.size, skipped: false };
  } catch (err) {
    await fs.unlink(partPath).catch(() => undefined);
    throw err;
  }
}

export async function downloadMany(
  jobs: Array<{ url: string; destPath: string }>,
  options: { concurrency?: number; overwrite?: boolean; timeoutMs?: number } = {},
): Promise<DownloadResult[]> {
  return runWithConcurrency(jobs, options.concurrency ?? 4, (job) =>
    downloadFile(job.url, job.destPath, {
      overwrite: options.overwrite,
      timeoutMs: options.timeoutMs,
    }),
  );
}
