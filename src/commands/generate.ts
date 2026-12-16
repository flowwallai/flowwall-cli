import fs from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import { CliError, assertPayloadOk } from "../core/errors.js";
import { EXIT_CODES } from "../core/exitCodes.js";
import { downloadFile, downloadMany, inferExtensionFromUrl } from "../core/downloader.js";
import { emitResult, logProgress } from "../core/output.js";
import { callMcpWithRateLimitRetry, pollGenerationUntilDone, pollRunUntilDone } from "../core/polling.js";
import { uploadLocalAssets } from "../core/uploader.js";
import {
  confirmPrompt,
  createMcpClient,
  createRestClient,
  getOutputContext,
  isRemoteUrl,
  readJsonInput,
  readJsonObjectInput,
} from "./context.js";

async function resolveMediaRefsToUrls(
  mcp: ReturnType<typeof createMcpClient>,
  refs: string[] | undefined,
  forModel?: string,
  onLog?: (msg: string) => void,
): Promise<string[] | undefined> {
  if (!refs || refs.length === 0) return undefined;
  const localPaths: string[] = [];
  const urlIndices = new Map<number, string>();

  refs.forEach((item, idx) => {
    if (isRemoteUrl(item)) {
      urlIndices.set(idx, item);
    } else {
      localPaths.push(item);
    }
  });

  if (localPaths.length === 0) return refs;

  const uploaded = await uploadLocalAssets(mcp, localPaths, {
    forModel,
    autoPrep: true,
    onProgress: onLog,
  });
  if (uploaded.failed.length > 0) {
    throw new CliError(`Failed to upload reference file: ${JSON.stringify(uploaded.failed[0])}`, {
      code: "reference_upload_failed",
      exitCode: EXIT_CODES.TASK_FAILED,
    });
  }

  let uploadCursor = 0;
  return refs.map((item, idx) => {
    if (urlIndices.has(idx)) return urlIndices.get(idx)!;
    const asset = uploaded.assets[uploadCursor++];
    if (!asset?.url) {
      throw new CliError(`Missing uploaded URL for ${item}`, {
        code: "reference_upload_failed",
        exitCode: EXIT_CODES.TASK_FAILED,
      });
    }
    return asset.url;
  });
}

async function resolveSingleMediaRef(
  mcp: ReturnType<typeof createMcpClient>,
  ref: string,
  forModel?: string,
  onLog?: (msg: string) => void,
): Promise<string> {
  const list = await resolveMediaRefsToUrls(mcp, [ref], forModel, onLog);
  return list![0]!;
}

async function saveOutputUrls(
  urls: string[],
  outTarget: string,
  prefix: string,
  defaultExt: string,
  overwrite = false,
): Promise<Array<{ url: string; path: string; bytes: number; skipped: boolean }>> {
  if (urls.length === 0) return [];
  const abs = path.resolve(outTarget);
  let treatAsDir = outTarget.endsWith("/") || outTarget.endsWith("\\") || urls.length > 1;
  if (!treatAsDir) {
    try {
      const st = await fs.stat(abs);
      if (st.isDirectory()) treatAsDir = true;
    } catch {
      // treat as file path if single item and has extension
      if (!path.extname(abs)) treatAsDir = true;
    }
  }

  if (!treatAsDir && urls.length === 1) {
    const res = await downloadFile(urls[0]!, abs, { overwrite });
    return [res];
  }

  const jobs = urls.map((u, idx) => {
    const ext = inferExtensionFromUrl(u, undefined, defaultExt);
    return {
      url: u,
      destPath: path.join(abs, `${prefix}_${idx + 1}${ext}`),
    };
  });
  return downloadMany(jobs, { concurrency: 4, overwrite });
}

function collectList(val: string, prev: string[] = []): string[] {
  return [...prev, val];
}

export function registerGenerateAndUtilityCommands(program: Command): void {
  const genCmd = program
    .command("gen")
    .description("Run one-shot image, video, DetailX 4K upscale, layer-split, speech, and music generations");

  genCmd
    .command("image <prompt>")
    .description("Generate one-shot images (supports local --ref files via auto-upload)")
    .option("--model <model>", "Image model id")
    .option("--aspect <ratio>", "Aspect ratio (e.g. 16:9, 9:16, 1:1)", "16:9")
    .option("--resolution <res>", "Resolution tier (e.g. 1K, 2K, 4K)")
    .option("--ref <url_or_path>", "Reference image URL or local path (repeatable)", collectList, [])
    .option("--quality <q>", "Quality tier")
    .option("--format <fmt>", "Output format: png | jpeg | webp | gif")
    .option("--transparent", "Transparent background (where supported)")
    .option("--count <n>", "Number of images", (v) => Number(v))
    .option("--no-wait", "Return immediately with generation_id")
    .option("--out <path_or_dir>", "Download generated image(s)")
    .option("--overwrite", "Overwrite existing files")
    .option("--poll-interval <sec>", "Polling interval in seconds", (v) => Number(v), 3)
    .option("--timeout <sec>", "Wait timeout in seconds", (v) => Number(v), 300)
    .action(async (prompt: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const refUrls = await resolveMediaRefsToUrls(mcp, opts.ref, opts.model, (m) => logProgress(ctx, m));

      const started = await callMcpWithRateLimitRetry(
        mcp,
        "generate_image",
        {
          prompt,
          aspect: opts.aspect,
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.resolution ? { resolution: opts.resolution } : {}),
          ...(refUrls ? { reference_image_urls: refUrls } : {}),
          ...(opts.quality ? { quality: opts.quality } : {}),
          ...(opts.format ? { output_format: opts.format } : {}),
          ...(opts.transparent ? { transparent_background: true } : {}),
          ...(Number.isFinite(opts.count) ? { count: opts.count } : {}),
        },
        { onRetry: (m) => logProgress(ctx, m) },
      );

      if (opts.wait === false) {
        emitResult(ctx, { ok: true, ...started });
        return;
      }

      const genId = String(started.generation_id || "");
      logProgress(ctx, `Waiting for image ${genId}...`);
      const done = await pollGenerationUntilDone(mcp, genId, {
        pollIntervalMs: Math.max(1, Number(opts.pollInterval || 3)) * 1000,
        timeoutMs: Math.max(10, Number(opts.timeout || 300)) * 1000,
      });

      const urls = Array.isArray(done.urls) ? (done.urls as string[]) : [];
      const downloaded = opts.out
        ? await saveOutputUrls(urls, opts.out, genId, ".png", Boolean(opts.overwrite))
        : undefined;
      emitResult(ctx, { ok: true, ...done, ...(downloaded ? { downloaded } : {}) }, (d) =>
        downloaded
          ? downloaded.map((x) => `Saved: ${x.path}`).join("\n")
          : urls.join("\n"),
      );
    });

  genCmd
    .command("video <prompt>")
    .description("Generate one-shot AI video (supports DetailX, Seedance 2.5 draft/4K, local --ref)")
    .option("--model <model>", "Video model id (e.g. seedance_2_5, kling_4_0)")
    .option("--aspect <ratio>", "Aspect ratio", "16:9")
    .option("--resolution <res>", "Resolution (e.g. 480P, 720P, 1080P, 1K, 4K)")
    .option("--duration <dur>", "Duration (e.g. 5s, 6s, 10s)")
    .option("--ref <url_or_path>", "Reference image URL or local path (repeatable)", collectList, [])
    .option("--audio", "Generate synchronized audio where supported")
    .option("--mode <feature_mode>", "Feature mode: references | frames | videoEdit | videoExtend | longVideo")
    .option("--detailx", "Enable DetailX enhancement")
    .option("--detailx-quality <q>", "DetailX quality tier")
    .option("--draft", "Generate fast Seedance 2.5 480P draft preview")
    .option("--finalize-draft <result_id>", "Finalize an existing Seedance 2.5 draft result_id to 1080P or 4K")
    .option("--no-wait", "Return immediately with generation_id")
    .option("--out <path_or_dir>", "Download generated video")
    .option("--overwrite", "Overwrite existing files")
    .option("--poll-interval <sec>", "Polling interval in seconds", (v) => Number(v), 5)
    .option("--timeout <sec>", "Wait timeout in seconds", (v) => Number(v), 600)
    .action(async (prompt: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const refUrls = await resolveMediaRefsToUrls(mcp, opts.ref, opts.model, (m) => logProgress(ctx, m));

      const started = await callMcpWithRateLimitRetry(
        mcp,
        "generate_video",
        {
          prompt,
          aspect: opts.aspect,
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.resolution ? { resolution: opts.resolution } : {}),
          ...(opts.duration ? { duration: opts.duration } : {}),
          ...(refUrls ? { reference_image_urls: refUrls } : {}),
          ...(opts.audio ? { generate_audio: true } : {}),
          ...(opts.mode ? { feature_mode: opts.mode } : {}),
          ...(opts.detailx ? { detailx_enabled: true } : {}),
          ...(opts.detailxQuality ? { detailx_quality: opts.detailxQuality } : {}),
          ...(opts.draft ? { seedance_draft: true } : {}),
          ...(opts.finalizeDraft ? { seedance_draft_source_result_id: opts.finalizeDraft } : {}),
        },
        { onRetry: (m) => logProgress(ctx, m) },
      );

      if (opts.wait === false) {
        emitResult(ctx, { ok: true, ...started });
        return;
      }

      const genId = String(started.generation_id || "");
      logProgress(ctx, `Waiting for video ${genId}...`);
      const done = await pollGenerationUntilDone(mcp, genId, {
        pollIntervalMs: Math.max(1, Number(opts.pollInterval || 5)) * 1000,
        timeoutMs: Math.max(10, Number(opts.timeout || 600)) * 1000,
      });

      const urls = Array.isArray(done.urls) ? (done.urls as string[]) : [];
      const downloaded = opts.out
        ? await saveOutputUrls(urls, opts.out, genId, ".mp4", Boolean(opts.overwrite))
        : undefined;
      emitResult(ctx, { ok: true, ...done, ...(downloaded ? { downloaded } : {}) }, (d) =>
        downloaded
          ? downloaded.map((x) => `Saved: ${x.path}`).join("\n")
          : urls.join("\n"),
      );
    });

  genCmd
    .command("upscale <video_url_or_path>")
    .description("DetailX 4K/60fps video upscaling (auto-uploads local videos; works with OAuth & API Key)")
    .option("--model <model>", "DetailX model (e.g. sr_frame_interpolation, detailx_plus, detailx_cinema, frame_interpolation)")
    .option("--resolution <res>", "Target resolution (e.g. 1K, 2K, 4K)", "4K")
    .option("--fps <fps>", "Target frame rate (e.g. 60, 60fps)")
    .option("--direct", "Use Public REST /api/v1/videos/upscale directly (requires fwk_ API key)")
    .option("--flow-id <id>", "Reuse an existing Flow canvas instead of creating a new one")
    .option("--dry-run", "Estimate DetailX credit cost without running (MCP canvas route)")
    .option("--max-credits <n>", "Abort if estimated credits exceed cap", (v) => Number(v))
    .option("--yes", "Confirm paid execution non-interactively")
    .option("--no-wait", "Return immediately without waiting")
    .option("--out <path_or_dir>", "Download upscaled video")
    .option("--overwrite", "Overwrite existing file")
    .option("--poll-interval <sec>", "Polling interval in seconds", (v) => Number(v), 5)
    .option("--timeout <sec>", "Timeout in seconds", (v) => Number(v), 900)
    .action(async (videoInput: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const rest = createRestClient(cmd);

      const videoUrl = await resolveSingleMediaRef(mcp, videoInput, opts.model || "sr_frame_interpolation", (m) =>
        logProgress(ctx, m),
      );

      if (opts.direct) {
        if (opts.dryRun || Number.isFinite(opts.maxCredits)) {
          throw new CliError(
            "Direct Public REST upscale (--direct) does not support --dry-run or --max-credits pre-flight estimation. Omit --direct to estimate cost via the Flow canvas route.",
            {
              code: "unsupported_option_combination",
              exitCode: EXIT_CODES.USAGE,
            },
          );
        }
        if (!opts.yes) {
          const ok = await confirmPrompt(
            `Submit DetailX upscale via Public REST API (/api/v1/videos/upscale, resolution: ${opts.resolution || "4K"})?`,
            ctx,
          );
          if (!ok) {
            throw new CliError("Direct upscale cancelled. Pass --yes to confirm non-interactive execution.", {
              code: "confirmation_required",
              exitCode: EXIT_CODES.USAGE,
            });
          }
        }
        const payload: Record<string, unknown> = {
          video_url: videoUrl,
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.resolution ? { resolution: opts.resolution } : {}),
          ...(opts.fps ? { frame_rate: String(opts.fps).endsWith("fps") ? String(opts.fps) : `${opts.fps}fps` } : {}),
        };
        const submitted = assertPayloadOk(await rest.upscaleVideo(payload));
        if (opts.wait === false) {
          emitResult(ctx, { ok: true, ...submitted });
          return;
        }
        const genId = String(submitted.id || submitted.generation_id || "");
        const done = await pollGenerationUntilDone(mcp, genId, {
          restClient: rest,
          preferRest: true,
          pollIntervalMs: Math.max(1, Number(opts.pollInterval || 5)) * 1000,
          timeoutMs: Math.max(10, Number(opts.timeout || 900)) * 1000,
        });
        const urls = Array.isArray(done.urls)
          ? (done.urls as string[])
          : typeof done.video_url === "string"
            ? [done.video_url]
            : [];
        const downloaded = opts.out
          ? await saveOutputUrls(urls, opts.out, genId, ".mp4", Boolean(opts.overwrite))
          : undefined;
        emitResult(ctx, { ok: true, ...done, ...(downloaded ? { downloaded } : {}) });
        return;
      }

      // Unified MCP Canvas route (works seamlessly under both OAuth + free trials and fwk_ keys)
      let flowId = opts.flowId as string | undefined;
      if (!flowId) {
        const created = await mcp.callTool("create_flow", { name: "DetailX CLI Upscale" });
        flowId = String(created.flow_id);
      }

      const controls: Record<string, string> = {};
      if (opts.resolution) controls.resolution = String(opts.resolution);
      if (opts.fps) {
        const fpsStr = String(opts.fps);
        controls.frameRate = fpsStr.endsWith("fps") ? fpsStr : `${fpsStr}fps`;
      }

      const added = await mcp.callTool("add_nodes", {
        flow_id: flowId,
        nodes: [
          { kind: "video", asset_url: videoUrl, title: "source-video" },
          {
            kind: "video_upscale",
            ...(opts.model ? { model: opts.model } : {}),
            title: "detailx-upscale",
            controls,
          },
        ],
        edges: [{ source: "#0", target: "#1" }],
      });
      const createdNodes = (added.nodes || []) as Array<Record<string, unknown>>;
      const upscaleNodeId = String(createdNodes[1]?.id || createdNodes[1]?.node_id || "");

      if (opts.dryRun || Number.isFinite(opts.maxCredits) || !opts.yes) {
        const est = await mcp.callTool("estimate_run_cost", {
          flow_id: flowId,
          node_id: upscaleNodeId,
          scope: "current",
        });
        const estCredits = Number(est.estimated_credits ?? 0);
        const balance = Number(est.balance ?? 0);
        if (opts.dryRun) {
          emitResult(ctx, { ok: true, dry_run: true, flow_id: flowId, node_id: upscaleNodeId, ...est });
          return;
        }
        if (Number.isFinite(opts.maxCredits) && estCredits > Number(opts.maxCredits)) {
          throw new CliError(`Estimated credits (${estCredits}) exceed --max-credits (${opts.maxCredits}).`, {
            code: "max_credits_exceeded",
            exitCode: EXIT_CODES.CREDITS_OR_PLAN,
          });
        }
        if (estCredits > 0 && !opts.yes) {
          const ok = await confirmPrompt(`Run DetailX upscale for ~${estCredits} credits (balance: ${balance})?`, ctx);
          if (!ok) {
            throw new CliError(`Estimated cost is ${estCredits} credits. Pass --yes to confirm.`, {
              code: "confirmation_required",
              exitCode: EXIT_CODES.USAGE,
            });
          }
        }
      }

      const started = await callMcpWithRateLimitRetry(mcp, "run_nodes", {
        flow_id: flowId,
        node_id: upscaleNodeId,
        scope: "current",
      });

      if (opts.wait === false) {
        emitResult(ctx, { ok: true, ...started });
        return;
      }

      const runId = String(started.run_id || "");
      logProgress(ctx, `Running DetailX upscale (flow: ${flowId}, run: ${runId})...`);
      const done = await pollRunUntilDone(mcp, flowId, runId, {
        pollIntervalMs: Math.max(1, Number(opts.pollInterval || 5)) * 1000,
        timeoutMs: Math.max(10, Number(opts.timeout || 900)) * 1000,
      });

      const steps = Array.isArray(done.steps) ? (done.steps as Array<Record<string, unknown>>) : [];
      const urls = steps
        .map((s) => (typeof s.output_url === "string" ? s.output_url : ""))
        .filter(Boolean);
      const downloaded = opts.out
        ? await saveOutputUrls(urls, opts.out, runId, ".mp4", Boolean(opts.overwrite))
        : undefined;
      emitResult(ctx, { ok: true, ...done, ...(downloaded ? { downloaded } : {}) }, (d) =>
        downloaded
          ? downloaded.map((x) => `Saved: ${x.path}`).join("\n")
          : urls.join("\n"),
      );
    });

  genCmd
    .command("layer-split <image_url_or_path>")
    .description("Split an image into transparent layers (requires fwk_ --direct or MCP canvas layer_split)")
    .option("--model <model>", "Layer-split model (e.g. nano_banana_3, seedream_5_0_pro)")
    .option("--resolution <res>", "Resolution: 1K | 2K | 4K", "2K")
    .option("--direct", "Call Public REST /api/v1/images/layer-split directly (requires fwk_ key)")
    .option("--no-wait", "Return immediately without waiting")
    .option("--out <dir>", "Download split layers into directory")
    .option("--overwrite", "Overwrite existing files")
    .action(async (imgInput: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const rest = createRestClient(cmd);
      const imageUrl = await resolveSingleMediaRef(mcp, imgInput, opts.model, (m) => logProgress(ctx, m));

      if (opts.direct || (await rest.isApiKeyAvailable())) {
        const submitted = assertPayloadOk(
          await rest.layerSplit({
            image_url: imageUrl,
            ...(opts.model ? { model: opts.model } : {}),
            ...(opts.resolution ? { resolution: opts.resolution } : {}),
          }),
        );
        if (opts.wait === false) {
          emitResult(ctx, { ok: true, ...submitted });
          return;
        }
        const genId = String(submitted.id || submitted.generation_id || "");
        const done = await pollGenerationUntilDone(mcp, genId, { restClient: rest, preferRest: true });
        const layerUrls = Array.isArray(done.urls)
          ? (done.urls as string[]).filter((u) => typeof u === "string" && u.length > 0)
          : Array.isArray(done.data)
            ? (done.data as Array<Record<string, unknown>>)
                .map((item) => (typeof item.url === "string" ? item.url : ""))
                .filter(Boolean)
            : [];
        const downloaded =
          opts.out && layerUrls.length > 0
            ? await saveOutputUrls(layerUrls, opts.out, genId, ".png", Boolean(opts.overwrite))
            : undefined;
        emitResult(ctx, { ok: true, ...done, ...(downloaded ? { downloaded } : {}) });
        return;
      }

      const created = await mcp.callTool("create_flow", { name: "Layer Split CLI" });
      const flowId = String(created.flow_id);
      const added = await mcp.callTool("add_nodes", {
        flow_id: flowId,
        nodes: [
          { kind: "image", asset_url: imageUrl, title: "source-img" },
          {
            kind: "layer_split",
            ...(opts.model ? { model: opts.model } : {}),
            title: "split-layers",
            controls: opts.resolution ? { resolution: opts.resolution } : {},
          },
        ],
        edges: [{ source: "#0", target: "#1" }],
      });
      const nodes = (added.nodes || []) as Array<Record<string, unknown>>;
      const splitNodeId = String(nodes[1]?.id || nodes[1]?.node_id || "");
      const started = await callMcpWithRateLimitRetry(mcp, "run_nodes", {
        flow_id: flowId,
        node_id: splitNodeId,
        scope: "current",
      });
      if (opts.wait === false) {
        emitResult(ctx, { ok: true, ...started });
        return;
      }
      const done = await pollRunUntilDone(mcp, flowId, String(started.run_id));
      const steps = (done.steps || []) as Array<Record<string, unknown>>;
      const layerUrls = steps.flatMap((s) =>
        Array.isArray(s.layers) ? (s.layers as Array<Record<string, unknown>>).map((l) => String(l.url || "")).filter(Boolean) : [],
      );
      const downloaded =
        opts.out && layerUrls.length > 0
          ? await saveOutputUrls(layerUrls, opts.out, String(started.run_id), ".png", Boolean(opts.overwrite))
          : undefined;
      emitResult(ctx, { ok: true, ...done, ...(downloaded ? { downloaded } : {}) });
    });

  genCmd
    .command("speech <text>")
    .description("Generate TTS speech or cloned voice audio (one-shot)")
    .option("--model <model>", "TTS model (e.g. eleven_v4, eleven_v4_turbo)", "eleven_v4")
    .option("--voice <voice_id>", "Voice ID from 'voices list' or 'voices mine'")
    .option("--format <fmt>", "Output audio format")
    .option("--no-wait", "Return immediately without waiting if async")
    .option("--out <path_or_dir>", "Download generated audio")
    .option("--overwrite", "Overwrite existing files")
    .action(async (text: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const started = await callMcpWithRateLimitRetry(mcp, "generate_speech", {
        text,
        model: opts.model,
        ...(opts.voice ? { voice: opts.voice } : {}),
        ...(opts.format ? { output_format: opts.format } : {}),
      });

      const status = String(started.status || "").toLowerCase();
      let finalRes = started;
      if (status !== "completed" && opts.wait !== false && started.generation_id) {
        finalRes = await pollGenerationUntilDone(mcp, String(started.generation_id));
      }
      const urls = Array.isArray(finalRes.urls) ? (finalRes.urls as string[]) : [];
      const downloaded = opts.out
        ? await saveOutputUrls(urls, opts.out, String(finalRes.generation_id || "speech"), ".mp3", Boolean(opts.overwrite))
        : undefined;
      emitResult(ctx, { ok: true, ...finalRes, ...(downloaded ? { downloaded } : {}) });
    });

  genCmd
    .command("music <prompt>")
    .description("Generate one-shot AI music")
    .option("--model <model>", "Music model", "elevenlabs_music_v2_5")
    .option("--lyrics <text>", "Optional lyrics")
    .option("--duration <seconds>", "Duration in seconds", (v) => Number(v), 30)
    .option("--instrumental", "Generate instrumental track without vocals")
    .option("--no-wait", "Return immediately with generation_id")
    .option("--out <path_or_dir>", "Download generated track")
    .option("--overwrite", "Overwrite existing files")
    .action(async (prompt: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const started = await callMcpWithRateLimitRetry(mcp, "generate_music", {
        prompt,
        model: opts.model,
        duration_seconds: opts.duration,
        is_instrumental: Boolean(opts.instrumental),
        ...(opts.lyrics ? { lyrics: opts.lyrics } : {}),
      });
      if (opts.wait === false) {
        emitResult(ctx, { ok: true, ...started });
        return;
      }
      const genId = String(started.generation_id || "");
      const done = await pollGenerationUntilDone(mcp, genId);
      const urls = Array.isArray(done.urls) ? (done.urls as string[]) : [];
      const downloaded = opts.out
        ? await saveOutputUrls(urls, opts.out, genId, ".mp3", Boolean(opts.overwrite))
        : undefined;
      emitResult(ctx, { ok: true, ...done, ...(downloaded ? { downloaded } : {}) });
    });

  genCmd
    .command("status <generation_id>")
    .description("Check or poll a one-shot generation")
    .option("--wait", "Wait until terminal completion")
    .option("--direct", "Poll via /api/v1/generations/{id} (requires fwk_ key)")
    .option("--out <path_or_dir>", "Download output media")
    .option("--overwrite", "Overwrite existing files")
    .action(async (generationId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const rest = createRestClient(cmd);
      const res = opts.wait
        ? await pollGenerationUntilDone(mcp, generationId, { restClient: rest, preferRest: Boolean(opts.direct) })
        : opts.direct
          ? assertPayloadOk(await rest.getGeneration(generationId))
          : await mcp.callTool("get_generation_status", { generation_id: generationId });

      const urls = Array.isArray(res.urls) ? (res.urls as string[]) : [];
      const downloaded = opts.out
        ? await saveOutputUrls(urls, opts.out, generationId, ".bin", Boolean(opts.overwrite))
        : undefined;
      emitResult(ctx, { ok: true, ...res, ...(downloaded ? { downloaded } : {}) });
    });

  // LLM Chat (REST streaming for fwk_ or MCP fallback)
  program
    .command("chat [prompt]")
    .description("Run a quick multimodal LLM chat (supports SSE --stream with fwk_ API key)")
    .option("--model <model>", "LLM model id")
    .option("--system <text>", "System prompt")
    .option("--messages <json_or_file>", "OpenAI messages JSON array, @file.json, or '-'")
    .option("--image <url_or_path>", "Attach image URL or local path", collectList, [])
    .option("--video <url_or_path>", "Attach video URL or local path", collectList, [])
    .option("--audio <url_or_path>", "Attach audio URL or local path", collectList, [])
    .option("--stream", "Stream tokens live via /api/v1/chat/completions (requires fwk_ API key)")
    .option("--temperature <t>", "Sampling temperature", (v) => Number(v))
    .option("--max-tokens <n>", "Max completion tokens", (v) => Number(v))
    .option("--reasoning <effort>", "Reasoning effort (low|medium|high)")
    .option("--include-reasoning", "Include reasoning text in output")
    .action(async (prompt: string | undefined, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const rest = createRestClient(cmd);

      const imageUrls = await resolveMediaRefsToUrls(mcp, opts.image, opts.model);
      const videoUrls = await resolveMediaRefsToUrls(mcp, opts.video, opts.model);
      const audioUrls = await resolveMediaRefsToUrls(mcp, opts.audio, opts.model);
      const messages = opts.messages ? await readJsonInput(opts.messages) : undefined;

      if (!messages && !prompt && !imageUrls?.length && !videoUrls?.length && !audioUrls?.length) {
        throw new CliError("Provide a prompt, --messages, or media attachment.", {
          code: "missing_prompt",
          exitCode: EXIT_CODES.USAGE,
        });
      }

      const canUseRest = await rest.isApiKeyAvailable();
      if (opts.stream && canUseRest) {
        let restMessages: Array<Record<string, unknown>>;
        if (Array.isArray(messages)) {
          restMessages = messages as Array<Record<string, unknown>>;
        } else {
          restMessages = [];
          if (opts.system) restMessages.push({ role: "system", content: opts.system });
          const parts: Array<Record<string, unknown>> = [];
          if (prompt) parts.push({ type: "text", text: prompt });
          for (const u of imageUrls || []) parts.push({ type: "image_url", image_url: { url: u } });
          for (const u of videoUrls || []) parts.push({ type: "video_url", video_url: { url: u } });
          for (const u of audioUrls || []) parts.push({ type: "audio_url", audio_url: { url: u } });
          restMessages.push({ role: "user", content: parts.length === 1 && prompt ? prompt : parts });
        }

        const res = await rest.chatCompletions(
          {
            model: opts.model || "claude-opus-5.5",
            messages: restMessages,
            stream: true,
            ...(Number.isFinite(opts.temperature) ? { temperature: opts.temperature } : {}),
            ...(Number.isFinite(opts.maxTokens) ? { max_tokens: opts.maxTokens } : {}),
            ...(opts.reasoning ? { reasoning_effort: opts.reasoning } : {}),
            ...(opts.includeReasoning ? { reasoning: { exclude: false } } : {}),
          },
          (textDelta) => {
            if (!ctx.json && textDelta) {
              process.stdout.write(textDelta);
            }
          },
        );
        if (ctx.json) {
          emitResult(ctx, { ok: true, ...res });
        } else {
          process.stdout.write("\n");
        }
        return;
      }

      if (opts.stream && !canUseRest) {
        logProgress(ctx, "Note: --stream requires an fwk_ API key; falling back to MCP chat_llm.");
      }

      const res = await mcp.callTool("chat_llm", {
        ...(prompt ? { prompt } : {}),
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.system ? { system_prompt: opts.system } : {}),
        ...(Array.isArray(messages) ? { messages } : {}),
        ...(imageUrls ? { image_urls: imageUrls } : {}),
        ...(videoUrls ? { video_urls: videoUrls } : {}),
        ...(audioUrls ? { audio_urls: audioUrls } : {}),
        ...(Number.isFinite(opts.temperature) ? { temperature: opts.temperature } : {}),
        ...(Number.isFinite(opts.maxTokens) ? { max_tokens: opts.maxTokens } : {}),
        ...(opts.reasoning ? { reasoning_effort: opts.reasoning } : {}),
        ...(opts.includeReasoning ? { include_reasoning: true } : {}),
      });
      emitResult(ctx, { ok: true, ...res }, (d) => String(d.content || ""));
    });

  // Voices
  const voicesCmd = program.command("voices").description("Browse TTS voices, design voices, and manage saved clones");

  voicesCmd
    .command("list")
    .description("List built-in TTS library voices")
    .option("--query <text>", "Filter by voice name or tag")
    .option("--language <lang>", "Filter by language")
    .option("--limit <n>", "Max items", (v) => Number(v), 30)
    .action(async (opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("list_tts_voices", {
        limit: opts.limit,
        ...(opts.query ? { query: opts.query } : {}),
        ...(opts.language ? { language: opts.language } : {}),
      });
      emitResult(ctx, { ok: true, ...res });
    });

  voicesCmd
    .command("mine")
    .description("List your saved/designed/cloned voices")
    .action(async (_opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("list_my_voices", {});
      emitResult(ctx, { ok: true, ...res });
    });

  voicesCmd
    .command("design")
    .description("Design a custom voice via description and preview text (returns design_id to poll & save)")
    .requiredOption("--prompt <description>", "Voice characteristics description (20-1000 chars)")
    .option("--preview-text <sample>", "Sample text to synthesize for preview (100-1000 chars, required)")
    .option("--text <sample>", "Alias for --preview-text")
    .action(async (opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const previewText = String(opts.previewText || opts.text || "").trim();
      if (!previewText) {
        throw new CliError(
          "Voice design requires --preview-text <sample> (100-1000 characters, alias: --text).",
          {
            code: "missing_preview_text",
            exitCode: EXIT_CODES.USAGE,
          },
        );
      }
      const res = await mcp.callTool("design_elevenlabs_voice", {
        voice_description: opts.prompt,
        preview_text: previewText,
      });
      emitResult(ctx, { ok: true, ...res });
    });

  voicesCmd
    .command("design-status <design_id>")
    .description("Poll preview status and audio URLs for a custom voice design")
    .action(async (designId: string, _opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("get_voice_design_status", { design_id: designId });
      emitResult(ctx, { ok: true, ...res });
    });

  voicesCmd
    .command("save <design_id>")
    .description("Save a previewed custom voice design into your account voice slots")
    .requiredOption("--name <name>", "Display name for the saved voice")
    .option("--description <text>", "Optional voice notes")
    .option("--language <lang>", "Optional language code")
    .option("--gender <gender>", "Optional gender tag")
    .option("--replace-slot <n>", "Slot index to replace when voice slots are full", (v) => Number(v))
    .action(async (designId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("save_designed_voice", {
        design_id: designId,
        name: opts.name,
        ...(opts.description ? { description: opts.description } : {}),
        ...(opts.language ? { language: opts.language } : {}),
        ...(opts.gender ? { gender: opts.gender } : {}),
        ...(Number.isFinite(opts.replaceSlot) ? { replace_slot: opts.replaceSlot } : {}),
      });
      emitResult(ctx, { ok: true, ...res });
    });

  voicesCmd
    .command("clone <name> <audio_path_url_or_asset_id>")
    .description("Clone a voice from a local audio file, public HTTPS URL, or uploaded asset_id (requires --consent)")
    .option("--consent", "Confirm you hold rights/consent from the speaker")
    .option("--description <text>", "Optional voice description")
    .option("--language <lang>", "Optional language code")
    .option("--gender <gender>", "Optional gender tag")
    .option("--remove-background-noise", "Apply background noise removal before cloning")
    .option("--replace-slot <n>", "Slot index to overwrite when voice slots are full", (v) => Number(v))
    .action(async (name: string, audioInput: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      if (!opts.consent) {
        throw new CliError("Voice cloning requires explicit --consent confirmation.", {
          code: "consent_required",
          exitCode: EXIT_CODES.USAGE,
        });
      }

      let assetId: string;
      if (isRemoteUrl(audioInput)) {
        logProgress(ctx, `Importing remote audio URL for voice clone...`);
        const imported = await mcp.callTool("import_asset", { url: audioInput });
        assetId = String(imported.asset_id || "");
      } else {
        const abs = path.resolve(audioInput);
        let isLocalFile = false;
        try {
          isLocalFile = (await fs.stat(abs)).isFile();
        } catch {
          isLocalFile = false;
        }
        if (isLocalFile) {
          const uploaded = await uploadLocalAssets(mcp, [abs], {
            autoPrep: true,
            onProgress: (m) => logProgress(ctx, m),
          });
          if (uploaded.failed.length > 0 || !uploaded.assets[0]?.asset_id) {
            throw new CliError(
              `Failed to upload audio file for cloning: ${JSON.stringify(uploaded.failed[0] || {})}`,
              {
                code: "reference_upload_failed",
                exitCode: EXIT_CODES.TASK_FAILED,
              },
            );
          }
          assetId = uploaded.assets[0].asset_id;
        } else if (/[\\/]/.test(audioInput) || /\.(mp3|wav|m4a|ogg|flac|aac|mp4|mov)$/i.test(audioInput)) {
          throw new CliError(`Local audio file not found: ${audioInput}`, {
            code: "file_not_found",
            exitCode: EXIT_CODES.USAGE,
          });
        } else {
          assetId = audioInput.trim();
        }
      }

      if (!assetId) {
        throw new CliError("Could not resolve an uploaded asset_id for voice cloning.", {
          code: "missing_asset_id",
          exitCode: EXIT_CODES.TASK_FAILED,
        });
      }

      const res = await mcp.callTool("clone_elevenlabs_voice", {
        name,
        asset_id: assetId,
        consent: true,
        ...(opts.description ? { description: opts.description } : {}),
        ...(opts.language ? { language: opts.language } : {}),
        ...(opts.gender ? { gender: opts.gender } : {}),
        ...(opts.removeBackgroundNoise ? { remove_background_noise: true } : {}),
        ...(Number.isFinite(opts.replaceSlot) ? { replace_slot: opts.replaceSlot } : {}),
      });
      emitResult(ctx, { ok: true, ...res });
    });

  voicesCmd
    .command("delete <voice_id>")
    .description("Delete one of your saved voices")
    .action(async (voiceId: string, _opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("delete_my_voice", { voice_id: voiceId });
      emitResult(ctx, { ok: true, ...res });
    });

  // Generic MCP escape hatch
  const mcpCmd = program
    .command("mcp")
    .description("Direct escape hatch to inspect or invoke any live FlowWall MCP tool");

  mcpCmd
    .command("tools")
    .description("List all live tools exposed by FlowWall Remote MCP")
    .action(async (_opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const tools = await mcp.listTools();
      emitResult(ctx, { ok: true, count: tools.length, tools }, (d) =>
        d.tools.map((t: any) => `${t.name}  —  ${String(t.description || "").split("\n")[0]}`).join("\n"),
      );
    });

  mcpCmd
    .command("call <tool_name>")
    .description("Call any FlowWall MCP tool directly with JSON arguments")
    .option("--args <json_or_file>", "JSON object, @file.json, or '-' for stdin", "{}")
    .action(async (toolName: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const args = await readJsonObjectInput(opts.args);
      const res = await mcp.callTool(toolName, args);
      emitResult(ctx, { ok: true, tool: toolName, result: res });
    });
}
