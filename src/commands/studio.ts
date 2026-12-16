import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import { CliError } from "../core/errors.js";
import { EXIT_CODES } from "../core/exitCodes.js";
import { downloadFile, inferExtensionFromUrl, type DownloadResult } from "../core/downloader.js";
import { openBrowserUrl } from "../core/oauth.js";
import { emitResult, logInfo, logProgress } from "../core/output.js";
import { pollExportUntilDone } from "../core/polling.js";
import { createMcpClient, getOutputContext, readJsonInput, readJsonObjectInput } from "./context.js";

export function registerStudioCommands(program: Command): void {
  // Code animation (0 credits)
  const animCmd = program
    .command("anim")
    .description("0-credit programmable code animation (pull, author locally, frame-trial validate, patch)");

  animCmd
    .command("guide")
    .description("Fetch the live Code Animation v2 manual and style guide (0 credits)")
    .option("--style <style>", "Style preset: ui | vlog | cinematic | kinetic | papercut | doodle | cartoon | infographic | hud | free")
    .action(async (opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("get_code_animation_guide", opts.style ? { style: opts.style } : {});
      emitResult(ctx, { ok: true, ...res }, (d) =>
        typeof d.guide === "string" ? d.guide : JSON.stringify(d, null, 2),
      );
    });

  animCmd
    .command("pull <flow_id> <node_id>")
    .description("Read complete node text/code or animation_plan without truncation (0 credits)")
    .option("--section <section>", "text | animation_plan", "text")
    .option("--out <file>", "Write fetched content to a local file")
    .action(async (flowId: string, nodeId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);

      let offset = 0;
      let expectedVersion: string | undefined;
      let revision: unknown;
      let downstream: unknown;
      let animationMeta: unknown;
      const textChunks: string[] = [];
      const planRows: unknown[] = [];

      while (true) {
        const page = await mcp.callTool("read_node_output", {
          flow_id: flowId,
          node_id: nodeId,
          offset,
          section: opts.section,
          ...(expectedVersion ? { expected_version: expectedVersion } : {}),
        });
        if (!expectedVersion && typeof page.version === "string") {
          expectedVersion = page.version;
        }
        revision = page.revision;
        downstream = page.downstream_node_ids;
        if (page.animation !== undefined) animationMeta = page.animation;

        if (opts.section === "animation_plan") {
          if (Array.isArray(page.content)) planRows.push(...page.content);
        } else {
          textChunks.push(String(page.content ?? ""));
        }

        if (page.complete === true || page.next_offset === null || page.next_offset === undefined) {
          break;
        }
        offset = Number(page.next_offset);
      }

      const content = opts.section === "animation_plan" ? planRows : textChunks.join("");
      if (opts.out) {
        const absOut = path.resolve(opts.out);
        await fs.mkdir(path.dirname(absOut), { recursive: true });
        await fs.writeFile(
          absOut,
          typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`,
          "utf8",
        );
      }

      const payload = {
        ok: true,
        flow_id: flowId,
        node_id: nodeId,
        version: expectedVersion,
        revision,
        section: opts.section,
        downstream_node_ids: downstream,
        ...(animationMeta ? { animation: animationMeta } : {}),
        ...(opts.out ? { saved_to: path.resolve(opts.out) } : {}),
        content,
      };
      emitResult(ctx, payload, (d) =>
        opts.out
          ? `Saved ${opts.section} (version: ${d.version}) to ${d.saved_to}`
          : typeof d.content === "string"
            ? d.content
            : JSON.stringify(d.content, null, 2),
      );
    });

  animCmd
    .command("push <flow_id> <node_id> <file>")
    .description("Validate frame-by-frame in V8 and write code animation to canvas (0 credits)")
    .option("--note <note>", "Short version note")
    .option("--instruction <brief>", "Complete animation brief for this version")
    .option("--expected-version <ver>", "Optimistic version check from 'anim pull'")
    .action(async (flowId: string, nodeId: string, file: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const code = await fs.readFile(path.resolve(file), "utf8");
      const res = await mcp.callTool("write_animation_code", {
        flow_id: flowId,
        node_id: nodeId,
        code,
        ...(opts.note ? { note: opts.note } : {}),
        ...(opts.instruction ? { instruction: opts.instruction } : {}),
        ...(opts.expectedVersion ? { expected_version: opts.expectedVersion } : {}),
      });
      emitResult(ctx, { ok: true, ...res }, (d) =>
        `Written code animation (version: ${d.version}, revision: ${d.revision}, validation: ${d.validation}).`,
      );
    });

  animCmd
    .command("patch <flow_id> <node_id>")
    .description("Apply small exact replacements to a code animation node (0 credits)")
    .requiredOption("--expected-version <ver>", "Current version hash from 'anim pull'")
    .requiredOption("--edits <json_or_file>", "JSON array of [{before, after}], @file.json, or '-'")
    .option("--note <note>", "Optional version note")
    .action(async (flowId: string, nodeId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const edits = await readJsonInput(opts.edits);
      if (!Array.isArray(edits)) {
        throw new CliError("--edits must be a JSON array of {before, after} objects.", {
          code: "invalid_edits",
          exitCode: EXIT_CODES.USAGE,
        });
      }
      const res = await mcp.callTool("patch_animation_code", {
        flow_id: flowId,
        node_id: nodeId,
        expected_version: opts.expectedVersion,
        edits,
        ...(opts.note ? { note: opts.note } : {}),
      });
      emitResult(ctx, { ok: true, ...res });
    });

  // Multi-track composition editing
  const editCmd = program.command("edit").description("Inspect and atomically edit multi-track compositions & previews");

  editCmd
    .command("show <flow_id>")
    .description("Inspect editable works, shots, layers, clip IDs, and revision")
    .option("--work-id <id>", "Specific composition or svg_animation work_id")
    .action(async (flowId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("get_edit_project", {
        flow_id: flowId,
        ...(opts.workId ? { work_id: opts.workId } : {}),
      });
      emitResult(ctx, { ok: true, ...res });
    });

  editCmd
    .command("apply <flow_id> <work_id>")
    .description("Apply an idempotent CompositionPatch edit with expected_revision")
    .requiredOption("--expected-revision <rev>", "Revision from 'edit show'", (v) => Number(v))
    .requiredOption("--edit <json_or_file>", "CompositionPatch JSON object, @file.json, or '-'")
    .option("--request-id <id>", "Idempotency request ID (auto-generated if omitted)")
    .action(async (flowId: string, workId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const edit = await readJsonObjectInput(opts.edit);
      const requestId = opts.requestId || `cli_${crypto.randomUUID()}`;
      const res = await mcp.callTool("apply_video_edit", {
        flow_id: flowId,
        work_id: workId,
        expected_revision: opts.expectedRevision,
        request_id: requestId,
        edit,
      });
      emitResult(ctx, { ok: true, ...res });
    });

  editCmd
    .command("overlay <flow_id> <composition_id>")
    .description("Configure overlay layers (logos, watermarks, transparent animations, PiP) on a composition")
    .requiredOption("--spec <json_or_file>", "JSON args for set_composition_overlay, @file.json, or '-'")
    .action(async (flowId: string, compositionId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const spec = await readJsonObjectInput(opts.spec);
      const res = await mcp.callTool("set_composition_overlay", {
        flow_id: flowId,
        composition_id: compositionId,
        ...spec,
      });
      emitResult(ctx, { ok: true, ...res });
    });

  editCmd
    .command("preview <flow_id> <node_id>")
    .description("Generate a temporary private preview playback link (0 credits)")
    .requiredOption("--expected-revision <rev>", "Revision from 'edit show'", (v) => Number(v))
    .option("--times <secs>", "Comma-separated seek timestamps (max 4)")
    .option("--start <sec>", "Preview start seconds", (v) => Number(v), 0)
    .option("--end <sec>", "Preview end seconds", (v) => Number(v))
    .option("--open", "Open the preview URL in your browser")
    .action(async (flowId: string, nodeId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const times = opts.times
        ? String(opts.times)
            .split(",")
            .map((v) => Number(v.trim()))
            .filter((n) => Number.isFinite(n))
        : undefined;
      const res = await mcp.callTool("preview_video_edit", {
        flow_id: flowId,
        node_id: nodeId,
        expected_revision: opts.expectedRevision,
        start_seconds: opts.start,
        ...(times ? { times } : {}),
        ...(Number.isFinite(opts.end) ? { end_seconds: opts.end } : {}),
      });
      if (opts.open && typeof res.preview_url === "string") {
        await openBrowserUrl(res.preview_url);
      }
      emitResult(ctx, { ok: true, ...res }, (d) => `Preview URL: ${d.preview_url || d.video_url || ""}`);
    });

  // Subtitles
  const subCmd = program.command("subtitle").description("Browse and apply saved subtitle styles");

  subCmd
    .command("styles")
    .description("List saved subtitle presets and custom styles")
    .action(async (_opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("list_subtitle_styles", {});
      emitResult(ctx, { ok: true, ...res });
    });

  subCmd
    .command("save-style")
    .description("Save or apply a subtitle style preset from JSON")
    .requiredOption("--spec <json_or_file>", "JSON object for save_subtitle_style, @file.json, or '-'")
    .action(async (opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const spec = await readJsonObjectInput(opts.spec);
      const res = await mcp.callTool("save_subtitle_style", spec);
      emitResult(ctx, { ok: true, ...res });
    });

  // Track B browser-assisted video export
  program
    .command("export <flow_id> <node_id>")
    .description("Export a composition, video_clip, or svg_animation (0-credit browser render + download)")
    .option("--open", "Automatically open local_export_url in your browser to execute the 0-credit render")
    .option("--no-wait", "Return immediately with local_export_url and run_id")
    .option("--out <file>", "Download finished video to this local path")
    .option("--overwrite", "Overwrite existing output file")
    .option("--poll-interval <sec>", "Polling interval in seconds", (v) => Number(v), 4)
    .option("--timeout <sec>", "Timeout in seconds", (v) => Number(v), 600)
    .action(async (flowId: string, nodeId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const started = await mcp.callTool("export_video", { flow_id: flowId, node_id: nodeId });

      if (started.status === "completed" && typeof started.video_url === "string") {
        let dl: DownloadResult | undefined;
        if (opts.out) {
          dl = await downloadFile(started.video_url, opts.out, { overwrite: Boolean(opts.overwrite) });
        }
        emitResult(ctx, { ok: true, ...started, ...(dl ? { downloaded: dl } : {}) }, (d) =>
          dl ? `Already up-to-date. Downloaded to ${dl.path}` : `Export ready: ${d.video_url}`,
        );
        return;
      }

      const exportUrl = typeof started.local_export_url === "string" ? started.local_export_url : undefined;
      if (exportUrl) {
        if (opts.open) {
          const opened = await openBrowserUrl(exportUrl);
          logInfo(
            ctx,
            opened
              ? `Opened browser export page: ${exportUrl}`
              : `Open this URL in your browser to run the 0-credit local export:\n${exportUrl}`,
          );
        } else {
          logInfo(ctx, `Browser export URL (0 credits):\n${exportUrl}`);
        }
      }

      if (opts.wait === false) {
        emitResult(ctx, { ok: true, ...started });
        return;
      }

      const runId = started.run_id ? String(started.run_id) : undefined;
      logProgress(ctx, `Waiting for export completion (run_id: ${runId || "n/a"})...`);
      const done = await pollExportUntilDone(
        mcp,
        flowId,
        nodeId,
        { ...(runId ? { run_id: runId } : {}) },
        {
          pollIntervalMs: Math.max(1, Number(opts.pollInterval || 4)) * 1000,
          timeoutMs: Math.max(10, Number(opts.timeout || 600)) * 1000,
        },
      );

      let dl: DownloadResult | undefined;
      if (opts.out && typeof done.video_url === "string") {
        const target = opts.out.endsWith("/") || opts.out.endsWith("\\")
          ? path.join(opts.out, `${nodeId}${inferExtensionFromUrl(done.video_url, undefined, ".mp4")}`)
          : opts.out;
        dl = await downloadFile(done.video_url, target, { overwrite: Boolean(opts.overwrite) });
      }
      emitResult(ctx, { ok: true, ...done, ...(dl ? { downloaded: dl } : {}) }, (d) =>
        dl ? `Exported & saved: ${dl.path}` : `Exported: ${d.video_url}`,
      );
    });
}
