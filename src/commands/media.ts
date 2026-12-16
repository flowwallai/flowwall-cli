import type { Command } from "commander";
import { CliError } from "../core/errors.js";
import { EXIT_CODES } from "../core/exitCodes.js";
import { prepareMedia, probeMedia, type MediaKind } from "../core/mediaPrep.js";
import { emitResult, logProgress } from "../core/output.js";
import { postRelayFile, runWithConcurrency, uploadLocalAssets } from "../core/uploader.js";
import { createMcpClient, getOutputContext, readJsonInput } from "./context.js";

export function registerMediaCommands(program: Command): void {
  const mediaCmd = program.command("media").description("Inspect and non-destructively prepare local media for upload");

  mediaCmd
    .command("probe <file>")
    .description("Inspect local media dimensions, duration, codecs, and relay compatibility")
    .option("--kind <kind>", "Media kind: auto | video | image | audio", "auto")
    .action(async (file: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const meta = await probeMedia(file, opts.kind as MediaKind);
      emitResult(ctx, { ok: true, ...meta }, (d) =>
        [
          `File: ${d.filename} (${d.kind}, ${d.size_mb} MB)`,
          d.width && d.height ? `Dimensions: ${d.width}x${d.height}` : null,
          d.duration_seconds !== undefined ? `Duration: ${d.duration_seconds}s` : null,
          d.fps !== undefined ? `FPS: ${d.fps}` : null,
          `Exceeds 200MB relay limit: ${d.exceeds_relay_200mb ? "YES" : "no"}`,
        ]
          .filter(Boolean)
          .join("\n"),
      );
    });

  mediaCmd
    .command("prep <file>")
    .description("Plan or execute non-destructive ffmpeg preparation into .flowwall-tmp/")
    .option("--kind <kind>", "Media kind: auto | video | image | audio", "auto")
    .option("--max-mb <mb>", "Target max size in MB", (v) => Number(v), 180)
    .option("--max-width <px>", "Max pixel width", (v) => Number(v))
    .option("--max-height <px>", "Max pixel height", (v) => Number(v))
    .option("--max-fps <fps>", "Max frame rate", (v) => Number(v))
    .option("--max-duration <sec>", "Max duration in seconds", (v) => Number(v))
    .option("--start <sec>", "Trim start offset in seconds", (v) => Number(v), 0)
    .option("--format <ext>", "Target container extension (mp4, jpg, png, wav, mp3)")
    .option("--flatten-alpha-bg <color>", "Flatten alpha channel onto color (e.g. #FFFFFF)")
    .option("--out-dir <dir>", "Output directory for prepared copy", ".flowwall-tmp")
    .option("--apply", "Execute ffmpeg to create the prepared copy")
    .action(async (file: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const res = await prepareMedia(file, {
        kind: opts.kind as MediaKind,
        maxMb: opts.maxMb,
        maxWidth: opts.maxWidth,
        maxHeight: opts.maxHeight,
        maxFps: opts.maxFps,
        maxDuration: opts.maxDuration,
        startSeconds: opts.start,
        targetFormat: opts.format,
        flattenAlphaBg: opts.flattenAlphaBg,
        outDir: opts.outDir,
        apply: Boolean(opts.apply),
      });
      emitResult(ctx, { ok: res.ok ?? true, ...res }, (d) =>
        [
          `Needs prep: ${d.needs_prep ? "yes" : "no"}${d.issues?.length ? ` (${d.issues.join("; ")})` : ""}`,
          `Output path: ${d.output_path}`,
          d.prepared ? `Prepared: ${d.prepared.size_mb} MB` : `Command: ${d.ffmpeg_command.join(" ")}`,
        ].join("\n"),
      );
    });

  const uploadCmd = program
    .command("upload [paths...]")
    .description("Upload local files/directories (10-file auto-batching) or import HTTPS media URLs (0 credits)")
    .option("--for-model <model>", "Validate asset limits against target model during upload")
    .option("--auto-prep", "Automatically compress/prepare oversized or incompatible files into .flowwall-tmp/")
    .option("--concurrency <n>", "Concurrent file transfers (1-6)", (v) => Number(v), 3)
    .option("--timeout <sec>", "Per-file HTTP upload timeout in seconds", (v) => Number(v), 300)
    .action(async (paths: string[], opts, cmd: Command) => {
      if (!paths || paths.length === 0) {
        cmd.help();
        return;
      }
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await uploadLocalAssets(mcp, paths, {
        forModel: opts.forModel,
        autoPrep: Boolean(opts.autoPrep),
        concurrency: opts.concurrency,
        timeoutMs: Math.max(10, Number(opts.timeout || 300)) * 1000,
        onProgress: (msg) => logProgress(ctx, msg),
      });

      const ok = res.failed.length === 0;
      emitResult(
        ctx,
        {
          ok,
          uploaded_count: res.assets.length,
          failed_count: res.failed.length,
          assets: res.assets,
          ...(res.failed.length > 0 ? { failed: res.failed } : {}),
        },
        (d) =>
          [
            `Uploaded ${d.uploaded_count} asset(s) (failed: ${d.failed_count}):`,
            ...d.assets.map((a: any) => `- ${a.filename || a.original_path} -> ${a.url}`),
          ].join("\n"),
      );
      if (!ok) {
        process.exitCode = EXIT_CODES.TASK_FAILED;
      }
    });

  uploadCmd
    .command("url <https_url>")
    .description("Import a publicly reachable HTTPS media URL into your FlowWall Assets library (0 credits)")
    .option("--filename <name>", "Optional filename override")
    .option("--for-model <model>", "Check compatibility against target model")
    .action(async (httpsUrl: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("import_asset", {
        url: httpsUrl,
        ...(opts.filename ? { filename: opts.filename } : {}),
        ...(opts.forModel ? { for_model: opts.forModel } : {}),
      });
      emitResult(ctx, { ok: true, ...res }, (d) => `Imported: ${d.url} (asset_id: ${d.asset_id})`);
    });

  uploadCmd
    .command("relay")
    .description("Low-level ticket uploader compatible with flowwall-mcp relay_upload.py jobs")
    .option("--url <upload_url>", "One-time upload_url from request_asset_upload")
    .option("--file <path>", "Local file path")
    .option("--staging-key <key>", "Optional staging_key to include in output")
    .option("--content-type <mime>", "Explicit MIME type override")
    .option("--batch-json <path_or_stdin>", "JSON list or {uploads:[...]} file (or '-' for stdin)")
    .option("--timeout <sec>", "HTTP timeout in seconds", (v) => Number(v), 300)
    .action(async (opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const timeoutMs = Math.max(10, Number(opts.timeout || 300)) * 1000;
      let jobs: Array<{ upload_url: string; file: string; staging_key?: string; content_type?: string }> = [];

      if (opts.batchJson) {
        const parsed = await readJsonInput(opts.batchJson);
        const arr = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === "object" && Array.isArray((parsed as any).uploads)
            ? (parsed as any).uploads
            : null;
        if (!arr) {
          throw new CliError("Batch JSON must be an array or an object with 'uploads' array.", {
            code: "invalid_batch_json",
            exitCode: EXIT_CODES.USAGE,
          });
        }
        jobs = arr.map((item: any) => ({
          upload_url: String(item.upload_url || ""),
          file: String(item.file_path || item.path || item.filename || ""),
          staging_key: item.staging_key ? String(item.staging_key) : undefined,
          content_type: item.content_type ? String(item.content_type) : undefined,
        }));
      } else if (opts.url && opts.file) {
        jobs = [
          {
            upload_url: opts.url,
            file: opts.file,
            staging_key: opts.stagingKey,
            content_type: opts.contentType,
          },
        ];
      } else {
        throw new CliError("Provide either (--url and --file) or --batch-json.", {
          code: "missing_arguments",
          exitCode: EXIT_CODES.USAGE,
        });
      }

      const results = await runWithConcurrency(jobs, 3, (job) =>
        postRelayFile(job.upload_url, job.file, {
          contentType: job.content_type,
          stagingKey: job.staging_key,
          timeoutMs,
        }),
      );
      const confirmItems = results
        .filter((r) => r.ok && r.staging_key)
        .map((r) => ({ staging_key: r.staging_key!, filename: r.filename }));
      const allOk = results.every((r) => r.ok);

      emitResult(ctx, {
        ok: allOk,
        uploaded_count: results.filter((r) => r.ok).length,
        failed_count: results.filter((r) => !r.ok).length,
        confirm_items: confirmItems,
        results,
      });
      if (!allOk) process.exitCode = EXIT_CODES.TASK_FAILED;
    });
}
