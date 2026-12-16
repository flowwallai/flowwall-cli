import { openAsBlob } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { CliError } from "./errors.js";
import { EXIT_CODES } from "./exitCodes.js";
import { CLI_VERSION, type FlowWallMcpClient } from "./mcpClient.js";
import {
  AUDIO_EXTS,
  IMAGE_EXTS,
  prepareMedia,
  probeMedia,
  RELAY_MAX_BYTES,
  VIDEO_EXTS,
} from "./mediaPrep.js";

const CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
};

const SUPPORTED_EXTS = new Set([...IMAGE_EXTS, ...VIDEO_EXTS, ...AUDIO_EXTS]);
const MAX_TICKET_BATCH = 10;

export function guessContentType(filePath: string, explicit?: string): string {
  if (explicit && explicit.trim()) {
    return explicit.split(";", 1)[0]!.trim();
  }
  const ext = path.extname(filePath).toLowerCase();
  return CONTENT_TYPES[ext] || "application/octet-stream";
}

export async function expandInputPaths(inputs: string[]): Promise<string[]> {
  const files: string[] = [];
  const seen = new Set<string>();

  for (const raw of inputs) {
    const abs = path.resolve(raw);
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch {
      throw new CliError(`Path not found: ${raw}`, {
        code: "file_not_found",
        exitCode: EXIT_CODES.USAGE,
      });
    }
    if (stat.isFile()) {
      if (!seen.has(abs)) {
        seen.add(abs);
        files.push(abs);
      }
    } else if (stat.isDirectory()) {
      const entries = await fs.readdir(abs, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile() || entry.name.startsWith(".")) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!SUPPORTED_EXTS.has(ext)) continue;
        const child = path.join(abs, entry.name);
        if (!seen.has(child)) {
          seen.add(child);
          files.push(child);
        }
      }
    }
  }

  if (files.length === 0) {
    throw new CliError("No supported media files found in the specified path(s).", {
      code: "no_media_files",
      exitCode: EXIT_CODES.USAGE,
    });
  }
  return files;
}

export interface RelayPostResult {
  ok: boolean;
  status: number;
  filename: string;
  size_bytes: number;
  content_type: string;
  staging_key?: string;
  response?: Record<string, unknown>;
  error?: string;
}

/**
 * POST a local file directly to a one-time FlowWall relay `upload_url` using
 * multipart/form-data field `file`, streaming from disk with strictly NO Authorization or Cookie headers.
 */
export async function postRelayFile(
  uploadUrl: string,
  filePath: string,
  options: { contentType?: string; stagingKey?: string; timeoutMs?: number } = {},
): Promise<RelayPostResult> {
  const absPath = path.resolve(filePath);
  const stat = await fs.stat(absPath);
  if (!stat.isFile()) {
    throw new CliError(`Local file does not exist: ${filePath}`, {
      code: "file_not_found",
      exitCode: EXIT_CODES.USAGE,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(uploadUrl);
  } catch {
    throw new CliError("Invalid relay upload URL.", {
      code: "invalid_upload_url",
      exitCode: EXIT_CODES.USAGE,
    });
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new CliError("Upload URL must use http or https.", {
      code: "invalid_upload_url",
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const contentType = guessContentType(absPath, options.contentType);
  const blob = await openAsBlob(absPath, { type: contentType });
  const form = new FormData();
  const safeName = path.basename(absPath).replace(/"/g, "_");
  form.append("file", blob, safeName);

  const resp = await fetch(uploadUrl, {
    method: "POST",
    body: form,
    credentials: "omit",
    headers: {
      "User-Agent": `flowwall-cli/${CLI_VERSION}`,
    },
    signal: AbortSignal.timeout(options.timeoutMs ?? 300_000),
  });

  const rawText = await resp.text();
  let parsedBody: Record<string, unknown>;
  try {
    parsedBody = rawText.trim() ? (JSON.parse(rawText) as Record<string, unknown>) : {};
  } catch {
    parsedBody = { raw: rawText.slice(0, 400) };
  }

  return {
    ok: resp.ok,
    status: resp.status,
    filename: path.basename(absPath),
    size_bytes: stat.size,
    content_type: contentType,
    ...(options.stagingKey ? { staging_key: options.stagingKey } : {}),
    response: parsedBody,
    ...(!resp.ok ? { error: String(parsedBody.error || `HTTP ${resp.status}`) } : {}),
  };
}

export async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const capped = Math.max(1, Math.min(limit, items.length || 1));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runner(): Promise<void> {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length) return;
      results[current] = await worker(items[current]!, current);
    }
  }

  await Promise.all(Array.from({ length: capped }, () => runner()));
  return results;
}

export interface UploadedAssetResult {
  original_path: string;
  prepared_path?: string;
  asset_id: string;
  url: string;
  type: string;
  filename: string | null;
  thumbnail_url?: string | null;
  width?: number | null;
  height?: number | null;
  duration?: number | null;
  fits_model?: string | boolean;
  problem?: string;
  model_limits?: Record<string, unknown>;
}

async function prepIfNeededFromLimits(
  filePath: string,
  limits: Record<string, unknown> | undefined,
): Promise<string | null> {
  const maxMb = typeof limits?.max_size_mb === "number" ? Math.min(180, limits.max_size_mb * 0.95) : 180;
  const maxWidth = typeof limits?.max_width === "number" ? limits.max_width : undefined;
  const maxHeight = typeof limits?.max_height === "number" ? limits.max_height : undefined;
  const maxDuration = typeof limits?.max_duration_seconds === "number" ? limits.max_duration_seconds : undefined;
  const maxFps = typeof limits?.max_fps === "number" ? limits.max_fps : undefined;
  const plan = await prepareMedia(filePath, {
    maxMb,
    maxWidth,
    maxHeight,
    maxDuration,
    maxFps,
    apply: true,
  });
  return plan.output_path;
}

export async function uploadLocalAssets(
  mcp: FlowWallMcpClient,
  inputPaths: string[],
  options: {
    forModel?: string;
    autoPrep?: boolean;
    concurrency?: number;
    timeoutMs?: number;
    onProgress?: (msg: string) => void;
  } = {},
): Promise<{ assets: UploadedAssetResult[]; failed: Array<Record<string, unknown>> }> {
  const expanded = await expandInputPaths(inputPaths);
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 3, 6));

  // Optional proactive prep for files > 200MB relay ceiling or bad containers
  const sourceEntries: Array<{ original: string; actual: string; prepared?: string }> = [];
  for (const filePath of expanded) {
    const meta = await probeMedia(filePath);
    if (meta.size_bytes > RELAY_MAX_BYTES) {
      if (!options.autoPrep) {
        throw new CliError(
          `File '${path.basename(filePath)}' is ${meta.size_mb} MB (exceeds 200 MB relay limit). Re-run with --auto-prep or run 'flowwall media prep'.`,
          { code: "file_too_large", exitCode: EXIT_CODES.USAGE },
        );
      }
      options.onProgress?.(`Preparing oversized file ${path.basename(filePath)} (${meta.size_mb} MB)...`);
      const prep = await prepareMedia(filePath, { maxMb: 180, apply: true });
      sourceEntries.push({ original: filePath, actual: prep.output_path, prepared: prep.output_path });
    } else {
      sourceEntries.push({ original: filePath, actual: filePath });
    }
  }

  const uploadedAssets: UploadedAssetResult[] = [];
  const allFailed: Array<Record<string, unknown>> = [];

  for (let start = 0; start < sourceEntries.length; start += MAX_TICKET_BATCH) {
    const chunk = sourceEntries.slice(start, start + MAX_TICKET_BATCH);
    const reqFiles = chunk.map((entry) => ({
      filename: path.basename(entry.actual),
      content_type: guessContentType(entry.actual),
    }));

    const ticketResp = await mcp.callTool("request_asset_upload", { files: reqFiles });
    const uploads = Array.isArray(ticketResp.uploads)
      ? (ticketResp.uploads as Array<{ filename: string; staging_key: string; upload_url: string }>)
      : [];

    if (uploads.length !== chunk.length) {
      throw new CliError("Unexpected number of relay tickets returned by server.", {
        code: "upload_ticket_mismatch",
        exitCode: EXIT_CODES.GENERAL,
      });
    }

    const postResults = await runWithConcurrency(chunk, concurrency, async (entry, idx) => {
      const ticket = uploads[idx]!;
      options.onProgress?.(`Uploading ${path.basename(entry.actual)}...`);
      let res = await postRelayFile(ticket.upload_url, entry.actual, {
        stagingKey: ticket.staging_key,
        timeoutMs: options.timeoutMs,
      });
      // Consumed tickets cannot be reused; request one fresh ticket on transient upload failure.
      if (!res.ok) {
        options.onProgress?.(`Retrying upload for ${path.basename(entry.actual)} with fresh ticket...`);
        const retryTicketResp = await mcp.callTool("request_asset_upload", {
          files: [{ filename: path.basename(entry.actual), content_type: guessContentType(entry.actual) }],
        });
        const retryUploads = Array.isArray(retryTicketResp.uploads)
          ? (retryTicketResp.uploads as Array<{ staging_key: string; upload_url: string }>)
          : [];
        if (retryUploads[0]) {
          res = await postRelayFile(retryUploads[0].upload_url, entry.actual, {
            stagingKey: retryUploads[0].staging_key,
            timeoutMs: options.timeoutMs,
          });
        }
      }
      return { entry, res };
    });

    const confirmItems: Array<{ staging_key: string; filename: string }> = [];
    const entryByKey = new Map<string, { original: string; actual: string; prepared?: string }>();
    for (const item of postResults) {
      if (item.res.ok && item.res.staging_key) {
        confirmItems.push({
          staging_key: item.res.staging_key,
          filename: path.basename(item.entry.actual),
        });
        entryByKey.set(item.res.staging_key, item.entry);
      } else {
        allFailed.push({
          file: item.entry.original,
          reason: item.res.error || `HTTP ${item.res.status}`,
        });
      }
    }

    if (confirmItems.length === 0) continue;

    const confirmArgs: Record<string, unknown> = { items: confirmItems };
    if (options.forModel) confirmArgs.for_model = options.forModel;
    const confirmedResp = await mcp.callTool("confirm_asset_upload", confirmArgs);

    const confirmedList = Array.isArray(confirmedResp.assets)
      ? (confirmedResp.assets as Array<Record<string, unknown>>)
      : [];
    const confirmedFailed = Array.isArray(confirmedResp.failed)
      ? (confirmedResp.failed as Array<Record<string, unknown>>)
      : [];
    if (confirmedFailed.length > 0) {
      allFailed.push(...confirmedFailed);
    }

    const remainingEntries = new Set(entryByKey.values());
    for (let i = 0; i < confirmedList.length; i++) {
      const asset = confirmedList[i]!;
      let matchEntry =
        typeof asset.staging_key === "string" ? entryByKey.get(asset.staging_key) : undefined;
      if (!matchEntry && typeof asset.filename === "string") {
        for (const candidate of remainingEntries) {
          if (path.basename(candidate.actual) === asset.filename) {
            matchEntry = candidate;
            break;
          }
        }
      }
      if (!matchEntry && confirmedFailed.length === 0 && confirmItems[i]) {
        matchEntry = entryByKey.get(confirmItems[i]!.staging_key);
      }
      if (matchEntry) {
        remainingEntries.delete(matchEntry);
      }
      // Self-heal once if --auto-prep is enabled and server says fits_model === false
      if (options.autoPrep && options.forModel && asset.fits_model === false && matchEntry) {
        options.onProgress?.(`Auto-preparing ${path.basename(matchEntry.original)} for ${options.forModel}...`);
        const preparedPath = await prepIfNeededFromLimits(
          matchEntry.original,
          asset.model_limits as Record<string, unknown> | undefined,
        );
        if (preparedPath) {
          const singleTicket = await mcp.callTool("request_asset_upload", {
            files: [{ filename: path.basename(preparedPath), content_type: guessContentType(preparedPath) }],
          });
          const u0 = (singleTicket.uploads as Array<{ staging_key: string; upload_url: string }>)[0];
          if (u0) {
            const pRes = await postRelayFile(u0.upload_url, preparedPath, {
              stagingKey: u0.staging_key,
              timeoutMs: options.timeoutMs,
            });
            if (pRes.ok) {
              const reConfirm = await mcp.callTool("confirm_asset_upload", {
                items: [{ staging_key: u0.staging_key, filename: path.basename(preparedPath) }],
                for_model: options.forModel,
              });
              const reAssets = reConfirm.assets as Array<Record<string, unknown>> | undefined;
              if (reAssets?.[0]) {
                uploadedAssets.push({
                  original_path: matchEntry.original,
                  prepared_path: preparedPath,
                  ...(reAssets[0] as Omit<UploadedAssetResult, "original_path">),
                });
                continue;
              }
            }
          }
        }
      }

      uploadedAssets.push({
        original_path: matchEntry?.original || String(asset.filename || ""),
        ...(matchEntry?.prepared ? { prepared_path: matchEntry.prepared } : {}),
        ...(asset as Omit<UploadedAssetResult, "original_path">),
      });
    }
  }

  return { assets: uploadedAssets, failed: allFailed };
}
