import type { Command } from "commander";
import {
  downloadBatchOutputs,
  executeOrResumeBatch,
  initManifestFromCsv,
  readManifest,
  validateManifestFile,
  type BatchMode,
  type LaneTemplateSpec,
} from "../core/batchEngine.js";
import { CliError } from "../core/errors.js";
import { EXIT_CODES } from "../core/exitCodes.js";
import { runLocalFinish } from "../core/finisher.js";
import { emitResult, logProgress } from "../core/output.js";
import { confirmPrompt, createMcpClient, getOutputContext, readJsonObjectInput } from "./context.js";

export function registerBatchAndFinishCommands(program: Command): void {
  const batchCmd = program
    .command("batch")
    .description("Batch production pipelines with CSV manifests, pilot gates, chunking, and crash recovery");

  batchCmd
    .command("init <csv>")
    .description("Initialize a batch-manifest.json ledger from a CSV file (schema_version 1.0)")
    .requiredOption("--out <manifest>", "Output path for batch-manifest.json")
    .option("--id-col <column>", "CSV column used as unique row_id", "sku_id")
    .option("--mode <mode>", "Batch mode: template | lanes", "template")
    .option("--campaign <name>", "Campaign label")
    .option("--template-id <id>", "Template ID when mode=template")
    .option("--flow-id <id>", "Existing Flow canvas ID to reuse")
    .action(async (csv: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mode = opts.mode as BatchMode;
      if (mode !== "template" && mode !== "lanes") {
        throw new CliError("--mode must be 'template' or 'lanes'.", {
          code: "invalid_mode",
          exitCode: EXIT_CODES.USAGE,
        });
      }
      const manifest = await initManifestFromCsv({
        csvPath: csv,
        outPath: opts.out,
        idCol: opts.idCol,
        mode,
        campaign: opts.campaign,
        templateId: opts.templateId,
        flowId: opts.flowId,
      });
      emitResult(
        ctx,
        {
          ok: true,
          created: opts.out,
          mode: manifest.mode,
          campaign: manifest.campaign,
          total_rows: manifest.rows.length,
        },
        (d) => `Initialized ${d.created} (${d.mode} mode, ${d.total_rows} rows).`,
      );
    });

  batchCmd
    .command("validate <manifest>")
    .description("Validate a batch-manifest.json ledger and list active runs to resume")
    .action(async (manifestPath: string, _opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const report = await validateManifestFile(manifestPath);
      emitResult(ctx, report);
      if (!report.ok) {
        process.exitCode = EXIT_CODES.USAGE;
      }
    });

  batchCmd
    .command("estimate <manifest>")
    .description("Upload/place pending rows and estimate full batch credit cost without running")
    .option("--template-id <id>", "Override template_id")
    .option("--flow-id <id>", "Override flow_id")
    .option("--lane-spec <json_or_file>", "Custom JSON {nodes, edges} template for mode=lanes")
    .option("--model <model>", "Default model when auto-building lanes")
    .option("--kind <kind>", "Default generator kind when auto-building lanes (image|video|tts|music)", "image")
    .option("--pilot <n>", "Estimate only the first N pending rows", (v) => Number(v))
    .option("--auto-prep", "Automatically transcode/resize oversized inputs into .flowwall-tmp/")
    .action(async (manifestPath: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const laneSpec = opts.laneSpec ? ((await readJsonObjectInput(opts.laneSpec)) as unknown as LaneTemplateSpec) : undefined;
      const res = await executeOrResumeBatch(mcp, {
        manifestPath,
        templateId: opts.templateId,
        flowId: opts.flowId,
        laneSpec,
        defaultModel: opts.model,
        defaultKind: opts.kind,
        pilot: opts.pilot,
        autoPrep: Boolean(opts.autoPrep),
        dryRun: true,
        onLog: (m) => logProgress(ctx, m),
      });
      emitResult(ctx, res);
    });

  batchCmd
    .command("run <manifest>")
    .description("Execute batch rows safely in chunks with Write-Ahead manifest persistence")
    .option("--template-id <id>", "Override template_id")
    .option("--flow-id <id>", "Override flow_id")
    .option("--lane-spec <json_or_file>", "Custom JSON {nodes, edges} template for mode=lanes")
    .option("--model <model>", "Default model when auto-building lanes")
    .option("--kind <kind>", "Default generator kind when auto-building lanes (image|video|tts|music)", "image")
    .option("--chunk-size <n>", "Lanes per run_nodes dispatch (1-8)", (v) => Number(v), 5)
    .option("--pilot <n>", "Run only the first N pending rows (pilot gate)", (v) => Number(v))
    .option("--max-credits <n>", "Abort before dispatch if estimated credits exceed this cap", (v) => Number(v))
    .option("--yes", "Confirm paid batch dispatch non-interactively")
    .option("--dry-run", "Estimate cost and stop without dispatching")
    .option("--auto-prep", "Automatically prepare oversized media files into .flowwall-tmp/")
    .option("--retry-failed", "Include failed rows in this run")
    .option("--out <dir>", "Automatically download completed deliverables into this directory")
    .option("--poll-interval <sec>", "Polling interval in seconds", (v) => Number(v), 8)
    .option("--chunk-delay <ms>", "Inter-chunk pacing pause in milliseconds", (v) => Number(v), 1800)
    .option("--timeout <sec>", "Per-chunk timeout in seconds", (v) => Number(v), 900)
    .action(async (manifestPath: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const laneSpec = opts.laneSpec ? ((await readJsonObjectInput(opts.laneSpec)) as unknown as LaneTemplateSpec) : undefined;
      const res = await executeOrResumeBatch(mcp, {
        manifestPath,
        templateId: opts.templateId,
        flowId: opts.flowId,
        laneSpec,
        defaultModel: opts.model,
        defaultKind: opts.kind,
        chunkSize: opts.chunkSize,
        pilot: opts.pilot,
        maxCredits: opts.maxCredits,
        yes: Boolean(opts.yes),
        dryRun: Boolean(opts.dryRun),
        autoPrep: Boolean(opts.autoPrep),
        retryFailed: Boolean(opts.retryFailed),
        downloadDir: opts.out,
        pollIntervalMs: Math.max(1, Number(opts.pollInterval || 8)) * 1000,
        chunkDelayMs: Math.max(0, Number(opts.chunkDelay ?? 1800)),
        timeoutMs: Math.max(10, Number(opts.timeout || 900)) * 1000,
        onLog: (m) => logProgress(ctx, m),
        confirmPaidRun: async (est, bal, count) =>
          confirmPrompt(`Dispatch ${count} batch row(s) for ~${est} credits (balance: ${bal})?`, ctx),
      });
      emitResult(ctx, res);
    });

  batchCmd
    .command("resume <manifest>")
    .description("Poll existing in-flight run_ids in batch-manifest.json without re-submitting")
    .option("--out <dir>", "Download finished deliverables into directory")
    .option("--poll-interval <sec>", "Polling interval in seconds", (v) => Number(v), 5)
    .option("--timeout <sec>", "Wait timeout in seconds", (v) => Number(v), 900)
    .action(async (manifestPath: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await executeOrResumeBatch(mcp, {
        manifestPath,
        resumeOnly: true,
        downloadDir: opts.out,
        pollIntervalMs: Math.max(1, Number(opts.pollInterval || 8)) * 1000,
        chunkDelayMs: Math.max(0, Number(opts.chunkDelay ?? 1800)),
        timeoutMs: Math.max(10, Number(opts.timeout || 900)) * 1000,
        onLog: (m) => logProgress(ctx, m),
      });
      emitResult(ctx, res);
    });

  batchCmd
    .command("download <manifest>")
    .description("Download completed output URLs recorded in batch-manifest.json")
    .requiredOption("--out <dir>", "Output directory")
    .option("--overwrite", "Overwrite existing local files")
    .action(async (manifestPath: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const manifest = await readManifest(manifestPath);
      const downloaded = await downloadBatchOutputs(manifestPath, manifest, opts.out, Boolean(opts.overwrite));
      emitResult(ctx, { ok: true, count: downloaded.length, downloaded }, (d) =>
        d.downloaded.length === 0
          ? "No completed output URLs to download."
          : d.downloaded.map((x: any) => `${x.row_id}: ${x.path}`).join("\n"),
      );
    });

  // Track A local FFmpeg assembly
  program
    .command("finish")
    .description("Track A unattended local FFmpeg finishing: concat clips, burn subtitles, mix BGM")
    .option("--manifest <manifest>", "Read local_deliverable clips from batch-manifest.json")
    .option("--inputs <files>", "Comma-separated local video files")
    .requiredOption("--out <output_file>", "Output MP4 file path")
    .option("--bgm <audio_file>", "Optional background music audio file")
    .option("--bgm-volume <ratio>", "BGM volume multiplier (default 0.18)", (v) => Number(v), 0.18)
    .option("--subtitle <srt_file>", "Optional SRT/ASS subtitle file to burn in")
    .option("--width <px>", "Output width", (v) => Number(v), 1080)
    .option("--height <px>", "Output height", (v) => Number(v), 1920)
    .option("--fps <fps>", "Output FPS", (v) => Number(v), 30)
    .option("--dry-run", "Print generated FFmpeg command without executing")
    .action(async (opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      let inputFiles: string[] = [];
      if (opts.inputs) {
        inputFiles = String(opts.inputs)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      } else if (opts.manifest) {
        const manifest = await readManifest(opts.manifest);
        inputFiles = manifest.rows
          .map((r) => r.local_deliverable)
          .filter((p): p is string => Boolean(p));
      }
      if (inputFiles.length === 0) {
        throw new CliError("Provide --inputs <a.mp4,b.mp4> or --manifest with local_deliverable files.", {
          code: "missing_inputs",
          exitCode: EXIT_CODES.USAGE,
        });
      }

      const res = await runLocalFinish({
        inputs: inputFiles,
        outputPath: opts.out,
        bgmPath: opts.bgm,
        bgmVolume: opts.bgmVolume,
        subtitlePath: opts.subtitle,
        width: opts.width,
        height: opts.height,
        fps: opts.fps,
        dryRun: Boolean(opts.dryRun),
      });
      emitResult(ctx, res, (d) =>
        d.dry_run ? `FFmpeg command:\n${d.ffmpeg_command.join(" ")}` : `Assembled video: ${d.output_path}`,
      );
    });
}
