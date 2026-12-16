import path from "node:path";
import type { Command } from "commander";
import { CliError } from "../core/errors.js";
import { EXIT_CODES } from "../core/exitCodes.js";
import { downloadMany, inferExtensionFromUrl } from "../core/downloader.js";
import { emitResult, logProgress } from "../core/output.js";
import { callMcpWithRateLimitRetry, pollRunUntilDone } from "../core/polling.js";
import { confirmPrompt, createMcpClient, getOutputContext, readJsonInput, readJsonObjectInput } from "./context.js";

function collectOutputUrlsFromRun(runStatus: Record<string, unknown>): Array<{ nodeId: string; kind: string; url: string }> {
  const steps = Array.isArray(runStatus.steps) ? (runStatus.steps as Array<Record<string, unknown>>) : [];
  const items: Array<{ nodeId: string; kind: string; url: string }> = [];
  for (const step of steps) {
    const nodeId = String(step.node_id || "node");
    const kind = String(step.kind || "output");
    if (typeof step.output_url === "string" && step.output_url) {
      items.push({ nodeId, kind, url: step.output_url });
    }
    if (Array.isArray(step.outputs)) {
      (step.outputs as Array<Record<string, unknown>>).forEach((o, idx) => {
        if (typeof o.url === "string" && o.url) {
          items.push({ nodeId: `${nodeId}_${idx}`, kind, url: o.url });
        }
      });
    }
  }
  return items;
}

async function downloadRunOutputs(
  runStatus: Record<string, unknown>,
  outDir: string,
  overwrite = false,
): Promise<Array<{ node_id: string; kind: string; url: string; path: string; bytes: number; skipped: boolean }>> {
  const outputs = collectOutputUrlsFromRun(runStatus);
  if (outputs.length === 0) return [];
  const absDir = path.resolve(outDir);
  const jobs = outputs.map((o, idx) => {
    const ext = inferExtensionFromUrl(o.url, undefined, o.kind === "image" ? ".png" : o.kind === "audio" || o.kind === "tts" || o.kind === "music" ? ".mp3" : ".mp4");
    const safeName = `${o.nodeId}_${o.kind}_${idx}${ext}`.replace(/[^A-Za-z0-9._-]+/g, "_");
    return { url: o.url, destPath: path.join(absDir, safeName) };
  });
  const dl = await downloadMany(jobs, { concurrency: 4, overwrite });
  return dl.map((d, i) => ({
    node_id: outputs[i]!.nodeId,
    kind: outputs[i]!.kind,
    url: d.url,
    path: d.path,
    bytes: d.bytes,
    skipped: d.skipped,
  }));
}

export function registerCanvasAndTemplateCommands(program: Command): void {
  const canvasCmd = program.command("canvas").description("Create, inspect, wire, estimate, run, and download Flow canvases");

  canvasCmd
    .command("list")
    .description("List your Flow canvases")
    .option("--limit <n>", "Max canvases (1-100)", (v) => Number(v), 20)
    .option("--search <query>", "Filter by name substring")
    .action(async (opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("list_flows", {
        limit: opts.limit,
        ...(opts.search ? { search: opts.search } : {}),
      });
      emitResult(ctx, { ok: true, ...res }, (d) => {
        const flows = (d.flows || d.items || []) as Array<Record<string, unknown>>;
        if (flows.length === 0) return "No flows found.";
        return flows.map((f) => `${f.flow_id || f.id}  ${f.name || "Untitled"}`).join("\n");
      });
    });

  canvasCmd
    .command("create [name]")
    .description("Create a new Flow canvas (0 credits)")
    .action(async (name: string | undefined, _opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("create_flow", { name: name || "Untitled Flow" });
      emitResult(ctx, { ok: true, ...res }, (d) => `Created flow: ${d.flow_id} (${d.name || "Untitled Flow"})`);
    });

  canvasCmd
    .command("rename <flow_id> <name>")
    .description("Rename a Flow canvas")
    .action(async (flowId: string, name: string, _opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("rename_flow", { flow_id: flowId, name });
      emitResult(ctx, { ok: true, ...res });
    });

  canvasCmd
    .command("delete <flow_id>")
    .description("Delete a Flow canvas")
    .option("--yes", "Confirm deletion")
    .action(async (flowId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      if (!opts.yes) {
        const ok = await confirmPrompt(`Delete flow ${flowId}?`, ctx);
        if (!ok) {
          throw new CliError("Deletion cancelled. Pass --yes to confirm non-interactively.", {
            code: "confirmation_required",
            exitCode: EXIT_CODES.USAGE,
          });
        }
      }
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("delete_flow", { flow_id: flowId, confirm: true });
      emitResult(ctx, { ok: true, ...res });
    });

  canvasCmd
    .command("show <flow_id>")
    .description("Show nodes, edges, and revision of a canvas")
    .option("--full", "Include detailed prompt and control values")
    .action(async (flowId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("get_canvas", {
        flow_id: flowId,
        ...(opts.full ? { detail: "full" } : {}),
      });
      emitResult(ctx, { ok: true, ...res });
    });

  canvasCmd
    .command("inspect <flow_id> <node_ids...>")
    .description("Inspect detailed outputs, versions, or timeline for specific nodes")
    .option("--include <fields>", "Comma-separated sections (e.g. versions,timeline,subtitles)")
    .action(async (flowId: string, nodeIds: string[], opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const include = opts.include
        ? String(opts.include)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      const res = await mcp.callTool("inspect_nodes", {
        flow_id: flowId,
        node_ids: nodeIds,
        ...(include ? { include } : {}),
      });
      emitResult(ctx, { ok: true, ...res });
    });

  canvasCmd
    .command("preview <flow_id>")
    .description("Get the live browser canvas URL & visual graph card")
    .option("--since-revision <rev>", "Optional revision baseline", (v) => Number(v))
    .action(async (flowId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("get_canvas_preview", {
        flow_id: flowId,
        ...(Number.isFinite(opts.sinceRevision) ? { since_revision: opts.sinceRevision } : {}),
      });
      emitResult(ctx, { ok: true, ...res }, (d) => `Canvas URL: ${d.canvas_url || ""}`);
    });

  canvasCmd
    .command("add <flow_id>")
    .description("Add nodes & inline edges from a JSON spec ({nodes, edges})")
    .requiredOption("--spec <json_or_file>", "JSON object, @file.json, or '-' for stdin")
    .option("--no-share-prompts", "Disable server prompt deduplication (share_prompts=false)")
    .action(async (flowId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const spec = await readJsonObjectInput(opts.spec);
      const args: Record<string, unknown> = {
        flow_id: flowId,
        ...spec,
      };
      if (opts.sharePrompts === false) {
        args.share_prompts = false;
      }
      const res = await mcp.callTool("add_nodes", args);
      emitResult(ctx, { ok: true, ...res });
    });

  canvasCmd
    .command("update <flow_id>")
    .description("Update existing nodes from a JSON updates array or {updates:[...]} object")
    .requiredOption("--spec <json_or_file>", "JSON array/object, @file.json, or '-' for stdin")
    .option("--expected-revision <rev>", "Optimistic lock revision", (v) => Number(v))
    .action(async (flowId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const parsed = await readJsonInput(opts.spec);
      const updates = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as any).updates)
          ? (parsed as any).updates
          : null;
      if (!updates) {
        throw new CliError("Expected an array of updates or {updates: [...]}.", {
          code: "invalid_spec",
          exitCode: EXIT_CODES.USAGE,
        });
      }
      const res = await mcp.callTool("update_nodes", {
        flow_id: flowId,
        updates,
        ...(Number.isFinite(opts.expectedRevision) ? { expected_revision: opts.expectedRevision } : {}),
      });
      emitResult(ctx, { ok: true, ...res });
    });

  canvasCmd
    .command("connect <flow_id> <source> <target>")
    .description("Connect two nodes on a canvas")
    .option("--source-handle <handle>", "Source output handle")
    .option("--target-handle <handle>", "Target input handle (e.g. prompt, startFrame, referenceImages)")
    .action(async (flowId: string, source: string, target: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("connect_nodes", {
        flow_id: flowId,
        edges: [
          {
            source,
            target,
            ...(opts.sourceHandle ? { source_handle: opts.sourceHandle } : {}),
            ...(opts.targetHandle ? { target_handle: opts.targetHandle } : {}),
          },
        ],
      });
      emitResult(ctx, { ok: true, ...res });
    });

  canvasCmd
    .command("disconnect <flow_id> <edge_ids...>")
    .description("Disconnect one or more edges")
    .action(async (flowId: string, edgeIds: string[], _opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("disconnect_nodes", { flow_id: flowId, edge_ids: edgeIds });
      emitResult(ctx, { ok: true, ...res });
    });

  canvasCmd
    .command("arrange <flow_id>")
    .description("Auto-arrange canvas layout")
    .action(async (flowId: string, _opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("arrange_canvas", { flow_id: flowId });
      emitResult(ctx, { ok: true, ...res });
    });

  canvasCmd
    .command("estimate <flow_id> <node_id>")
    .description("Estimate credit cost before running canvas nodes (0 credits)")
    .option("--scope <scope>", "current | from_here | till_here | selected", "current")
    .option("--selected <ids>", "Comma-separated selected_node_ids (for scope=selected)")
    .action(async (flowId: string, nodeId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const selected = opts.selected
        ? String(opts.selected)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      const res = await mcp.callTool("estimate_run_cost", {
        flow_id: flowId,
        node_id: nodeId,
        scope: opts.scope,
        ...(selected ? { selected_node_ids: selected } : {}),
      });
      emitResult(ctx, { ok: true, ...res }, (d) =>
        `Estimated: ${d.estimated_credits} credits (Balance: ${d.balance}, Affordable: ${d.affordable})`,
      );
    });

  canvasCmd
    .command("run <flow_id> <node_id>")
    .description("Execute canvas nodes with preflight cost gate, wait polling, and optional auto-download")
    .option("--scope <scope>", "current | from_here | till_here | selected", "current")
    .option("--selected <ids>", "Comma-separated selected_node_ids (for scope=selected)")
    .option("--finalize-draft <result_id>", "Finalize a Seedance 2.5 draft generation_result_id")
    .option("--tier <tier>", "Seedance draft resolution tier: 1080P | 4K")
    .option("--dry-run", "Estimate cost and print execution plan without running")
    .option("--max-credits <n>", "Abort if estimated credits exceed this cap", (v) => Number(v))
    .option("--yes", "Confirm paid execution non-interactively")
    .option("--no-wait", "Return immediately with run_id instead of polling")
    .option("--out <dir>", "Download finished outputs into this directory")
    .option("--overwrite", "Overwrite existing downloaded files")
    .option("--poll-interval <sec>", "Polling interval in seconds", (v) => Number(v), 5)
    .option("--timeout <sec>", "Max wait time in seconds", (v) => Number(v), 600)
    .action(async (flowId: string, nodeId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const selected = opts.selected
        ? String(opts.selected)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;

      const commonArgs: Record<string, unknown> = {
        flow_id: flowId,
        node_id: nodeId,
        scope: opts.scope,
        ...(selected ? { selected_node_ids: selected } : {}),
        ...(opts.finalizeDraft ? { seedance_draft_source_result_id: opts.finalizeDraft } : {}),
        ...(opts.tier ? { seedance_draft_resolution_tier: opts.tier } : {}),
      };

      if (opts.dryRun || Number.isFinite(opts.maxCredits) || !opts.yes) {
        const est = await mcp.callTool("estimate_run_cost", commonArgs);
        const estCredits = Number(est.estimated_credits ?? 0);
        const balance = Number(est.balance ?? 0);

        if (opts.dryRun) {
          emitResult(ctx, { ok: true, dry_run: true, ...est });
          return;
        }
        if (Number.isFinite(opts.maxCredits) && estCredits > Number(opts.maxCredits)) {
          throw new CliError(
            `Estimated cost (${estCredits} credits) exceeds --max-credits (${opts.maxCredits}).`,
            {
              code: "max_credits_exceeded",
              exitCode: EXIT_CODES.CREDITS_OR_PLAN,
              details: { estimated_credits: estCredits, balance },
            },
          );
        }
        if (estCredits > 0 && !opts.yes) {
          const ok = await confirmPrompt(
            `Run ${est.priced_node_count ?? "selected"} node(s) for ~${estCredits} credits (balance: ${balance})?`,
            ctx,
          );
          if (!ok) {
            throw new CliError(
              `Estimated cost is ${estCredits} credits. Pass --yes to confirm non-interactive execution.`,
              { code: "confirmation_required", exitCode: EXIT_CODES.USAGE, details: { estimated_credits: estCredits, balance } },
            );
          }
        }
      }

      const started = await callMcpWithRateLimitRetry(mcp, "run_nodes", commonArgs, {
        onRetry: (msg) => logProgress(ctx, msg),
      });

      if (opts.wait === false) {
        emitResult(ctx, { ok: true, ...started }, (d) =>
          `Queued run ${d.run_id} (flow: ${d.flow_id})\nCanvas: ${d.canvas_url || ""}`,
        );
        return;
      }

      const runId = String(started.run_id || "");
      logProgress(ctx, `Running flow ${flowId} (run_id: ${runId})...`);
      const finalRes = await pollRunUntilDone(mcp, flowId, runId, {
        pollIntervalMs: Math.max(1, Number(opts.pollInterval || 5)) * 1000,
        timeoutMs: Math.max(10, Number(opts.timeout || 600)) * 1000,
        onPoll: (s) => {
          const steps = Array.isArray(s.steps) ? (s.steps as Array<Record<string, unknown>>) : [];
          const doneCount = steps.filter((st) => ["completed", "success"].includes(String(st.status))).length;
          logProgress(ctx, `Status: ${s.status} (${doneCount}/${steps.length} steps done)`);
        },
      });

      const runState = String(finalRes.status || "").toLowerCase();
      const downloaded = opts.out
        ? await downloadRunOutputs(finalRes, opts.out, Boolean(opts.overwrite))
        : undefined;

      const out = {
        ok: !["failed", "error", "cancelled", "canceled"].includes(runState),
        ...finalRes,
        ...(downloaded ? { downloaded } : {}),
      };
      emitResult(ctx, out);
      if (!out.ok) {
        process.exitCode = EXIT_CODES.TASK_FAILED;
      }
    });

  canvasCmd
    .command("status <flow_id> <run_id>")
    .description("Check or resume polling a canvas run")
    .option("--wait", "Keep polling until terminal status")
    .option("--out <dir>", "Download finished outputs into directory once complete")
    .option("--overwrite", "Overwrite existing downloaded files")
    .option("--poll-interval <sec>", "Polling interval in seconds", (v) => Number(v), 5)
    .option("--timeout <sec>", "Timeout in seconds when --wait is set", (v) => Number(v), 600)
    .action(async (flowId: string, runId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = opts.wait
        ? await pollRunUntilDone(mcp, flowId, runId, {
            pollIntervalMs: Math.max(1, Number(opts.pollInterval || 5)) * 1000,
            timeoutMs: Math.max(10, Number(opts.timeout || 600)) * 1000,
          })
        : await mcp.callTool("get_run_status", { flow_id: flowId, run_id: runId });

      const downloaded = opts.out ? await downloadRunOutputs(res, opts.out, Boolean(opts.overwrite)) : undefined;
      emitResult(ctx, { ok: true, ...res, ...(downloaded ? { downloaded } : {}) });
    });

  canvasCmd
    .command("download <flow_id> <run_id>")
    .description("Download all generated outputs from a completed run")
    .requiredOption("--out <dir>", "Target output directory")
    .option("--overwrite", "Overwrite existing files")
    .action(async (flowId: string, runId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("get_run_status", { flow_id: flowId, run_id: runId });
      const downloaded = await downloadRunOutputs(res, opts.out, Boolean(opts.overwrite));
      emitResult(ctx, { ok: true, flow_id: flowId, run_id: runId, count: downloaded.length, downloaded }, (d) =>
        d.downloaded.length === 0
          ? "No downloadable output URLs found on this run."
          : d.downloaded.map((x: any) => `Saved ${x.path} (${x.bytes} bytes)`).join("\n"),
      );
    });

  // Template commands
  const tplCmd = program.command("template").description("Browse, estimate, and publish reusable Flow templates");

  tplCmd
    .command("list")
    .description("List available public and private Flow templates")
    .option("--query <text>", "Filter by title/description/tags")
    .option("--limit <n>", "Max items (1-100)", (v) => Number(v), 30)
    .action(async (opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("list_templates", {
        limit: opts.limit,
        ...(opts.query ? { query: opts.query } : {}),
      });
      emitResult(ctx, { ok: true, ...res }, (d) => {
        const list = (d.templates || []) as Array<Record<string, unknown>>;
        if (list.length === 0) return "No templates found.";
        return list.map((t) => `${t.template_id || t.id}  ${t.title}`).join("\n");
      });
    });

  tplCmd
    .command("estimate <template_id>")
    .description("Estimate credit cost for one run of a template (0 credits)")
    .action(async (templateId: string, _opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("estimate_template_cost", { template_id: templateId });
      emitResult(ctx, { ok: true, ...res }, (d) =>
        `Template ${templateId}: ~${d.estimated_credits} credits (Balance: ${d.balance})`,
      );
    });

  tplCmd
    .command("publish <flow_id>")
    .description("Publish part of a verified canvas as a reusable private template")
    .requiredOption("--title <title>", "Template title")
    .requiredOption("--outputs <json_or_file>", "JSON array of output specs [{node_id, label?}]")
    .option("--inputs <json_or_file>", "Optional JSON array of input specs [{node_id, label?, description?, required?}]")
    .option("--description <text>", "Template description")
    .option("--tags <tags>", "Comma-separated tags")
    .action(async (flowId: string, opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const outputs = await readJsonInput(opts.outputs);
      const inputs = opts.inputs ? await readJsonInput(opts.inputs) : undefined;
      const tags = opts.tags
        ? String(opts.tags)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      const res = await mcp.callTool("publish_template", {
        flow_id: flowId,
        title: opts.title,
        outputs,
        ...(inputs ? { inputs } : {}),
        ...(opts.description ? { description: opts.description } : {}),
        ...(tags ? { tags } : {}),
      });
      emitResult(ctx, { ok: true, ...res });
    });
}
