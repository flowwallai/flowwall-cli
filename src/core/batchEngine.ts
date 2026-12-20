import fs from "node:fs/promises";
import path from "node:path";
import { CliError } from "./errors.js";
import { EXIT_CODES } from "./exitCodes.js";
import { downloadMany, inferExtensionFromUrl } from "./downloader.js";
import type { FlowWallMcpClient } from "./mcpClient.js";
import { callMcpWithRateLimitRetry, pollRunUntilDone, sleep } from "./polling.js";
import { uploadLocalAssets } from "./uploader.js";

export const VALID_BATCH_STATUSES = [
  "pending",
  "uploaded",
  "running",
  "needs_export",
  "completed",
  "failed",
] as const;

export type BatchRowStatus = (typeof VALID_BATCH_STATUSES)[number];
export type BatchMode = "template" | "lanes";

export interface BatchRow {
  row_id: string;
  status: BatchRowStatus;
  inputs: Record<string, string>;
  uploaded_assets: Record<string, string>;
  flow_id: string | null;
  target_node_ids: string[];
  entry_node_id?: string | null;
  run_id: string | null;
  output_urls: Record<string, string>;
  local_deliverable: string | null;
  credits_spent: number | null;
  error: string | null;
}

export interface BatchManifest {
  schema_version: string;
  campaign: string;
  mode: BatchMode;
  flow_id: string | null;
  template_id: string | null;
  updated_at: string;
  assets_cache: Record<string, string>;
  rows: BatchRow[];
}

export interface ManifestValidationReport {
  ok: boolean;
  manifest: string;
  mode: string;
  total_rows: number;
  status_counts: Record<BatchRowStatus, number>;
  active_runs_to_poll: Array<{ row_id: string; flow_id: string; run_id: string }>;
  errors: string[];
  warnings: string[];
}

export interface LaneTemplateSpec {
  nodes: Array<Record<string, unknown>>;
  edges?: Array<Record<string, unknown>>;
}

export function parseCsvText(raw: string): { headers: string[]; records: Array<Record<string, string>> } {
  const text = raw.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      currentRow.push(field);
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      currentRow.push(field);
      rows.push(currentRow);
      currentRow = [];
      field = "";
    } else if (ch === "\n") {
      currentRow.push(field);
      rows.push(currentRow);
      currentRow = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (inQuotes) {
    throw new CliError("Malformed CSV: unclosed double quote.", {
      code: "invalid_csv",
      exitCode: EXIT_CODES.USAGE,
    });
  }
  if (field.length > 0 || currentRow.length > 0) {
    currentRow.push(field);
    rows.push(currentRow);
  }

  const nonEmpty = rows.filter((r) => r.some((cell) => cell.trim() !== ""));
  if (nonEmpty.length === 0) {
    throw new CliError("CSV file has no header row.", {
      code: "invalid_csv",
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const headers = nonEmpty[0]!.map((h) => h.trim());
  const records: Array<Record<string, string>> = [];
  for (let r = 1; r < nonEmpty.length; r++) {
    const cells = nonEmpty[r]!;
    const rec: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const h = headers[c];
      if (!h) continue;
      rec[h] = (cells[c] ?? "").trim();
    }
    records.push(rec);
  }
  return { headers, records };
}

export async function initManifestFromCsv(options: {
  csvPath: string;
  outPath: string;
  idCol?: string;
  mode?: BatchMode;
  campaign?: string;
  templateId?: string;
  flowId?: string;
}): Promise<BatchManifest> {
  const absCsv = path.resolve(options.csvPath);
  const absOut = path.resolve(options.outPath);
  const idCol = options.idCol || "sku_id";
  const mode: BatchMode = options.mode || "template";

  let rawCsv: string;
  try {
    rawCsv = await fs.readFile(absCsv, "utf8");
  } catch {
    throw new CliError(`CSV file not found: ${options.csvPath}`, {
      code: "file_not_found",
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const { headers, records } = parseCsvText(rawCsv);
  if (!headers.includes(idCol)) {
    throw new CliError(`ID column '${idCol}' not found in CSV headers: ${headers.join(", ")}`, {
      code: "invalid_csv",
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const seenIds = new Set<string>();
  const rows: BatchRow[] = [];
  records.forEach((rawRow, idx) => {
    const rowId = (rawRow[idCol] || "").trim();
    if (!rowId) {
      throw new CliError(`CSV row ${idx + 1} has an empty '${idCol}' value.`, {
        code: "invalid_csv",
        exitCode: EXIT_CODES.USAGE,
      });
    }
    if (seenIds.has(rowId)) {
      throw new CliError(`Duplicate '${idCol}' value found in CSV: '${rowId}'.`, {
        code: "invalid_csv",
        exitCode: EXIT_CODES.USAGE,
      });
    }
    seenIds.add(rowId);

    const inputs: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawRow)) {
      if (k !== idCol && v.trim() !== "") {
        inputs[k] = v.trim();
      }
    }

    rows.push({
      row_id: rowId,
      status: "pending",
      inputs,
      uploaded_assets: {},
      flow_id: options.flowId || null,
      target_node_ids: [],
      entry_node_id: null,
      run_id: null,
      output_urls: {},
      local_deliverable: null,
      credits_spent: null,
      error: null,
    });
  });

  if (rows.length === 0) {
    throw new CliError("CSV contains headers but zero data rows.", {
      code: "invalid_csv",
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const manifest: BatchManifest = {
    schema_version: "1.0",
    campaign: options.campaign || path.basename(absCsv, path.extname(absCsv)),
    mode,
    flow_id: options.flowId || null,
    template_id: options.templateId || null,
    updated_at: new Date().toISOString(),
    assets_cache: {},
    rows,
  };

  await writeManifestAtomic(absOut, manifest);
  return manifest;
}

export async function readManifest(manifestPath: string): Promise<BatchManifest> {
  const abs = path.resolve(manifestPath);
  let text: string;
  try {
    text = await fs.readFile(abs, "utf8");
  } catch {
    throw new CliError(`Manifest file not found: ${manifestPath}`, {
      code: "file_not_found",
      exitCode: EXIT_CODES.USAGE,
    });
  }
  try {
    return JSON.parse(text) as BatchManifest;
  } catch (err) {
    throw new CliError(`Invalid JSON in manifest ${manifestPath}: ${(err as Error).message}`, {
      code: "invalid_manifest",
      exitCode: EXIT_CODES.USAGE,
    });
  }
}

export async function writeManifestAtomic(manifestPath: string, manifest: BatchManifest): Promise<void> {
  const abs = path.resolve(manifestPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  manifest.updated_at = new Date().toISOString();
  const tmpPath = `${abs}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await fs.rename(tmpPath, abs);
}

export async function validateManifestFile(manifestPath: string): Promise<ManifestValidationReport> {
  const data = (await readManifest(manifestPath)) as unknown;
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return {
      ok: false,
      manifest: path.resolve(manifestPath),
      mode: "",
      total_rows: 0,
      status_counts: { pending: 0, uploaded: 0, running: 0, needs_export: 0, completed: 0, failed: 0 },
      active_runs_to_poll: [],
      errors: ["Manifest root must be a JSON object."],
      warnings: [],
    };
  }

  const obj = data as Record<string, unknown>;
  const mode = String(obj.mode || "");
  if (mode !== "template" && mode !== "lanes") {
    errors.push(`Invalid or missing 'mode': ${JSON.stringify(obj.mode)} (expected 'template' or 'lanes').`);
  }

  const rows = Array.isArray(obj.rows) ? obj.rows : [];
  if (!Array.isArray(obj.rows) || obj.rows.length === 0) {
    errors.push("'rows' must be a non-empty JSON array.");
  }

  const validSet = new Set<string>(VALID_BATCH_STATUSES);
  const seenIds = new Set<string>();
  const counts: Record<BatchRowStatus, number> = {
    pending: 0,
    uploaded: 0,
    running: 0,
    needs_export: 0,
    completed: 0,
    failed: 0,
  };
  const resumeRuns: Array<{ row_id: string; flow_id: string; run_id: string }> = [];
  const topFlowId = typeof obj.flow_id === "string" ? obj.flow_id : null;

  rows.forEach((raw, idx) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push(`rows[${idx}] must be an object.`);
      return;
    }
    const row = raw as Record<string, unknown>;
    const rid = String(row.row_id || "").trim();
    if (!rid) {
      errors.push(`rows[${idx}] is missing non-empty 'row_id'.`);
    } else if (seenIds.has(rid)) {
      errors.push(`Duplicate row_id '${rid}' at rows[${idx}].`);
    } else {
      seenIds.add(rid);
    }

    const status = String(row.status || "").trim() as BatchRowStatus;
    if (!validSet.has(status)) {
      errors.push(`Row ${rid || idx}: invalid status ${JSON.stringify(status)}.`);
    } else {
      counts[status]++;
    }

    const rowFlowId = (typeof row.flow_id === "string" ? row.flow_id : null) || topFlowId;
    const runId = typeof row.run_id === "string" ? row.run_id : null;

    if (status === "running") {
      if (!runId) errors.push(`Row ${rid || idx}: status is 'running' but 'run_id' is missing.`);
      if (!rowFlowId) errors.push(`Row ${rid || idx}: status is 'running' but 'flow_id' is missing.`);
      if (runId && rowFlowId) {
        resumeRuns.push({ row_id: rid, flow_id: rowFlowId, run_id: runId });
      }
    }

    const hasOutputs =
      row.output_urls && typeof row.output_urls === "object" && Object.keys(row.output_urls as object).length > 0;
    if (status === "completed" && !hasOutputs && !row.local_deliverable) {
      warnings.push(`Row ${rid || idx}: marked 'completed' without 'output_urls' or 'local_deliverable'.`);
    }

    const targetIds = Array.isArray(row.target_node_ids) ? row.target_node_ids : [];
    if (status === "uploaded" && targetIds.length === 0) {
      warnings.push(`Row ${rid || idx}: status is 'uploaded' but 'target_node_ids' is empty.`);
    }
  });

  return {
    ok: errors.length === 0,
    manifest: path.resolve(manifestPath),
    mode,
    total_rows: rows.length,
    status_counts: counts,
    active_runs_to_poll: resumeRuns,
    errors,
    warnings,
  };
}

function isMediaInputCandidate(key: string, val: string): boolean {
  if (/^https?:\/\//i.test(val)) return true;
  if (/\.(png|jpe?g|webp|bmp|gif|mp4|mov|webm|mkv|avi|mp3|wav|m4a|ogg|flac)$/i.test(val)) return true;
  return /(image|video|audio|photo|avatar|clip|voice|frame|ref)/i.test(key) && (val.includes("/") || val.includes("\\"));
}

function inferMediaNodeKind(key: string, val: string): "image" | "video" | "audio" {
  const lower = val.toLowerCase();
  if (/\.(mp4|mov|webm|mkv|avi)$/i.test(lower) || /video|clip/i.test(key)) return "video";
  if (/\.(mp3|wav|m4a|ogg|flac)$/i.test(lower) || /audio|voice|bgm|music/i.test(key)) return "audio";
  return "image";
}

function sanitizeToken(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned.slice(0, 32) || "item";
}

function interpolateTemplateValue(val: unknown, row: BatchRow): unknown {
  if (typeof val === "string") {
    return val.replace(/\{\{([^}]+)\}\}/g, (_m, rawExpr: string) => {
      const expr = rawExpr.trim();
      if (expr === "row_id") return row.row_id;
      if (expr.startsWith("inputs.")) return row.inputs[expr.slice(7)] ?? "";
      if (expr.startsWith("assets.")) return row.uploaded_assets[expr.slice(7)] ?? "";
      return row.uploaded_assets[expr] ?? row.inputs[expr] ?? "";
    });
  }
  if (Array.isArray(val)) return val.map((x) => interpolateTemplateValue(x, row));
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = interpolateTemplateValue(v, row);
    }
    return out;
  }
  return val;
}

async function resolveAndUploadRowAssets(
  mcp: FlowWallMcpClient,
  manifest: BatchManifest,
  manifestDir: string,
  targetRows: BatchRow[],
  options: { forModel?: string; autoPrep?: boolean; itemDelayMs?: number; onLog?: (msg: string) => void },
): Promise<boolean> {
  let dirty = false;
  const localFilesToUpload = new Map<string, string>(); // absPath -> cacheKey

  let urlImportCount = 0;
  for (const row of targetRows) {
    for (const [key, val] of Object.entries(row.inputs)) {
      if (!val || !isMediaInputCandidate(key, val)) continue;
      if (row.uploaded_assets[key]) continue;

      if (/^https?:\/\//i.test(val)) {
        if (manifest.assets_cache[val]) {
          row.uploaded_assets[key] = manifest.assets_cache[val]!;
          dirty = true;
        } else {
          if (urlImportCount >= 2 && (options.itemDelayMs ?? 1500) > 0) {
            await sleep(options.itemDelayMs ?? 1500);
          }
          options.onLog?.(`Importing URL asset for ${row.row_id}.${key}...`);
          const imported = await callMcpWithRateLimitRetry(
            mcp,
            "import_asset",
            {
              url: val,
              ...(options.forModel ? { for_model: options.forModel } : {}),
            },
            { onRetry: (msg) => options.onLog?.(msg) },
          );
          urlImportCount++;
          const importedUrl = String(imported.url || val);
          manifest.assets_cache[val] = importedUrl;
          row.uploaded_assets[key] = importedUrl;
          dirty = true;
        }
        continue;
      }

      if (manifest.assets_cache[val]) {
        row.uploaded_assets[key] = manifest.assets_cache[val]!;
        dirty = true;
        continue;
      }

      const resolved = path.isAbsolute(val) ? val : path.resolve(manifestDir, val);
      try {
        const st = await fs.stat(resolved);
        if (st.isFile()) {
          localFilesToUpload.set(resolved, val);
        }
      } catch {
        // Might be non-file text even though key matched heuristic; skip silently
      }
    }
  }

  if (localFilesToUpload.size > 0) {
    const paths = [...localFilesToUpload.keys()];
    options.onLog?.(`Uploading ${paths.length} unique local asset(s) to FlowWall...`);
    const uploaded = await uploadLocalAssets(mcp, paths, {
      forModel: options.forModel,
      autoPrep: options.autoPrep,
      onProgress: options.onLog,
    });
    if (uploaded.failed.length > 0) {
      throw new CliError(
        `Failed uploading ${uploaded.failed.length} batch asset(s): ${JSON.stringify(uploaded.failed[0])}`,
        { code: "batch_asset_upload_failed", exitCode: EXIT_CODES.TASK_FAILED },
      );
    }
    const urlByAbsPath = new Map<string, string>();
    for (const item of uploaded.assets) {
      urlByAbsPath.set(path.resolve(item.original_path), item.url);
    }
    for (const [abs, cacheKey] of localFilesToUpload.entries()) {
      const url = urlByAbsPath.get(abs);
      if (url) {
        manifest.assets_cache[cacheKey] = url;
        dirty = true;
      }
    }
    for (const row of targetRows) {
      for (const [key, val] of Object.entries(row.inputs)) {
        if (!row.uploaded_assets[key] && manifest.assets_cache[val]) {
          row.uploaded_assets[key] = manifest.assets_cache[val]!;
          dirty = true;
        }
      }
    }
  }

  return dirty;
}

function applyRunStatusToRows(rows: BatchRow[], runRes: Record<string, unknown>): void {
  const runStatus = String(runRes.status || "").toLowerCase();
  const steps = Array.isArray(runRes.steps) ? (runRes.steps as Array<Record<string, unknown>>) : [];
  const stepByNodeId = new Map<string, Record<string, unknown>>();
  for (const step of steps) {
    const nid = String(step.node_id || "");
    if (nid) stepByNodeId.set(nid, step);
  }
  const creditsObj = runRes.credits as { spent?: number } | undefined;
  const totalSpent = typeof creditsObj?.spent === "number" ? creditsObj.spent : null;

  for (const row of rows) {
    const matchedSteps = row.target_node_ids
      .map((nid) => stepByNodeId.get(nid))
      .filter((s): s is Record<string, unknown> => Boolean(s));
    const entryStep = row.entry_node_id ? stepByNodeId.get(row.entry_node_id) : undefined;
    const relevantSteps = matchedSteps.length > 0 ? matchedSteps : entryStep ? [entryStep] : [];

    const outputs: Record<string, string> = { ...row.output_urls };
    let rowFailedMsg: string | null = null;
    let hasRunning = false;
    let hasExportStep = false;

    for (const step of relevantSteps) {
      const sStatus = String(step.status || "").toLowerCase();
      const sKind = String(step.kind || "output");
      if (sStatus === "queued" || sStatus === "running") {
        hasRunning = true;
      }
      if (step.local_export_url || step.export_state === "awaiting_local_export") {
        hasExportStep = true;
      }
      if (typeof step.output_url === "string" && step.output_url) {
        outputs[sKind] = step.output_url;
      }
      if (Array.isArray(step.outputs)) {
        (step.outputs as Array<Record<string, unknown>>).forEach((o, idx) => {
          if (typeof o.url === "string" && o.url) {
            outputs[`${sKind}_${idx}`] = o.url;
          }
        });
      }
      if (["failed", "error", "blocked", "cancelled", "canceled"].includes(sStatus)) {
        rowFailedMsg = String(step.error || step.error_message || `Node ${step.node_id} ${sStatus}`);
      }
    }

    row.output_urls = outputs;
    if (totalSpent !== null && rows.length > 0 && row.credits_spent === null) {
      row.credits_spent = Math.round(totalSpent / rows.length);
    }

    if (rowFailedMsg) {
      row.status = "failed";
      row.error = rowFailedMsg;
    } else if (hasExportStep && Object.keys(outputs).length === 0) {
      row.status = "needs_export";
      row.error = null;
    } else if (!hasRunning && (runStatus === "completed" || Object.keys(outputs).length > 0)) {
      row.status = "completed";
      row.error = null;
    } else if (runStatus === "failed" || runStatus === "cancelled" || runStatus === "canceled") {
      row.status = "failed";
      row.error = String(runRes.error || `Run ended with status '${runStatus}'`);
    }
  }
}

export interface BatchExecuteOptions {
  manifestPath: string;
  templateId?: string;
  flowId?: string;
  laneSpec?: LaneTemplateSpec;
  defaultModel?: string;
  defaultKind?: "image" | "video" | "tts" | "music";
  chunkSize?: number;
  pilot?: number;
  maxCredits?: number;
  yes?: boolean;
  dryRun?: boolean;
  resumeOnly?: boolean;
  retryFailed?: boolean;
  autoPrep?: boolean;
  downloadDir?: string;
  pollIntervalMs?: number;
  chunkDelayMs?: number;
  mutationDelayMs?: number;
  timeoutMs?: number;
  onLog?: (msg: string) => void;
  confirmPaidRun?: (estimatedCredits: number, balance: number, laneCount: number) => Promise<boolean>;
}

export async function executeOrResumeBatch(
  mcp: FlowWallMcpClient,
  options: BatchExecuteOptions,
): Promise<Record<string, unknown>> {
  const report = await validateManifestFile(options.manifestPath);
  if (!report.ok) {
    throw new CliError(`Manifest validation failed: ${report.errors.join("; ")}`, {
      code: "invalid_manifest",
      exitCode: EXIT_CODES.USAGE,
      details: { errors: report.errors },
    });
  }

  const absManifest = path.resolve(options.manifestPath);
  const manifestDir = path.dirname(absManifest);
  const manifest = await readManifest(absManifest);
  if (options.templateId) manifest.template_id = options.templateId;
  if (options.flowId) manifest.flow_id = options.flowId;

  // 1) Resume active runs FIRST (never re-submit rows that already have a run_id).
  const activeGroups = new Map<string, { flowId: string; runId: string; rows: BatchRow[] }>();
  for (const row of manifest.rows) {
    if (row.status === "running" && row.run_id && (row.flow_id || manifest.flow_id)) {
      const flowId = row.flow_id || manifest.flow_id!;
      const groupKey = `${flowId}::${row.run_id}`;
      const existing = activeGroups.get(groupKey);
      if (existing) {
        existing.rows.push(row);
      } else {
        activeGroups.set(groupKey, { flowId, runId: row.run_id, rows: [row] });
      }
    }
  }

  for (const group of activeGroups.values()) {
    options.onLog?.(`Resuming in-flight run ${group.runId} (${group.rows.length} row(s))...`);
    const runRes = await pollRunUntilDone(mcp, group.flowId, group.runId, {
      pollIntervalMs: options.pollIntervalMs,
      timeoutMs: options.timeoutMs,
    });
    applyRunStatusToRows(group.rows, runRes);
    await writeManifestAtomic(absManifest, manifest);
  }

  if (options.resumeOnly) {
    const summary = await validateManifestFile(absManifest);
    return {
      ok: true,
      manifest: absManifest,
      resumed_runs: activeGroups.size,
      status_counts: summary.status_counts,
      downloaded: options.downloadDir ? await downloadBatchOutputs(absManifest, manifest, options.downloadDir) : [],
    };
  }

  // 2) Select rows to materialize / run
  let candidates = manifest.rows.filter(
    (r) => r.status === "pending" || r.status === "uploaded" || (options.retryFailed && r.status === "failed"),
  );
  if (options.pilot !== undefined && options.pilot > 0) {
    candidates = candidates.slice(0, options.pilot);
  }

  if (candidates.length === 0) {
    const downloaded = options.downloadDir
      ? await downloadBatchOutputs(absManifest, manifest, options.downloadDir)
      : [];
    const summary = await validateManifestFile(absManifest);
    return {
      ok: true,
      manifest: absManifest,
      status_counts: summary.status_counts,
      downloaded,
      message: "No pending or runnable rows remaining.",
    };
  }

  // 3) Upload unique local assets & cache URLs
  const uploadDirty = await resolveAndUploadRowAssets(mcp, manifest, manifestDir, candidates, {
    forModel: options.defaultModel,
    autoPrep: options.autoPrep,
    itemDelayMs: options.chunkDelayMs,
    onLog: options.onLog,
  });
  if (uploadDirty) {
    await writeManifestAtomic(absManifest, manifest);
  }

  // 4) Ensure batch canvas exists
  if (!manifest.flow_id) {
    const created = await mcp.callTool("create_flow", { name: `Batch - ${manifest.campaign}` });
    manifest.flow_id = String(created.flow_id);
    await writeManifestAtomic(absManifest, manifest);
  }
  const batchFlowId = manifest.flow_id!;

  // 5) Materialize pending/failed rows onto canvas
  const rowsNeedingPlacement = candidates.filter(
    (r) => r.status === "pending" || (options.retryFailed && r.status === "failed") || r.target_node_ids.length === 0,
  );

  if (rowsNeedingPlacement.length > 0) {
    let templateInputs: Array<{ key: string; type: string; required?: boolean }> = [];
    if (manifest.mode === "template") {
      if (!manifest.template_id) {
        throw new CliError("Manifest mode is 'template' but 'template_id' is not set. Pass --template-id.", {
          code: "missing_template_id",
          exitCode: EXIT_CODES.USAGE,
        });
      }
      const tplList = await mcp.callTool("list_templates", { limit: 100 });
      const tpls = Array.isArray(tplList.templates) ? (tplList.templates as Array<Record<string, unknown>>) : [];
      const foundTpl = tpls.find((t) => String(t.template_id || t.id) === manifest.template_id);
      if (foundTpl && Array.isArray(foundTpl.inputs)) {
        templateInputs = foundTpl.inputs as Array<{ key: string; type: string; required?: boolean }>;
      }
    }

    const mutationDelayMs = Math.max(0, options.mutationDelayMs ?? 350);
    let placedCount = 0;
    for (const row of rowsNeedingPlacement) {
      const nodes: Array<Record<string, unknown>> = [];
      const edges: Array<Record<string, unknown>> = [];

      if (manifest.mode === "template") {
        const inputEntries =
          templateInputs.length > 0
            ? templateInputs
            : Object.keys(row.inputs).map((k) => ({
                key: k,
                type: row.uploaded_assets[k] ? inferMediaNodeKind(k, row.inputs[k]!) : "text",
              }));

        const inputNodeIndices: Array<{ idx: number; key: string }> = [];
        for (const inp of inputEntries) {
          const uploadedUrl = row.uploaded_assets[inp.key];
          const textVal = row.inputs[inp.key];
          if (!uploadedUrl && !textVal) continue;
          const idx = nodes.length;
          if (uploadedUrl || ["image", "video", "audio"].includes(inp.type)) {
            const mediaUrl = uploadedUrl || textVal!;
            nodes.push({
              kind: ["image", "video", "audio"].includes(inp.type) ? inp.type : inferMediaNodeKind(inp.key, mediaUrl),
              asset_url: mediaUrl,
              title: sanitizeToken(`${row.row_id}-${inp.key}`),
              client_ref: `${manifest.campaign}-${row.row_id}-${inp.key}`,
            });
          } else {
            nodes.push({
              kind: "text",
              prompt: textVal,
              title: sanitizeToken(`${row.row_id}-${inp.key}`),
              client_ref: `${manifest.campaign}-${row.row_id}-${inp.key}`,
            });
          }
          inputNodeIndices.push({ idx, key: inp.key });
        }

        const tplIdx = nodes.length;
        nodes.push({
          kind: "template",
          template_id: manifest.template_id,
          title: sanitizeToken(row.row_id),
          client_ref: `${manifest.campaign}-${row.row_id}-tpl`,
        });

        for (const pair of inputNodeIndices) {
          edges.push({
            source: `#${pair.idx}`,
            target: `#${tplIdx}`,
            target_handle: pair.key,
          });
        }
      } else if (options.laneSpec) {
        options.laneSpec.nodes.forEach((rawNode, idx) => {
          const node = interpolateTemplateValue(rawNode, row) as Record<string, unknown>;
          if (!node.client_ref) {
            node.client_ref = `${manifest.campaign}-${row.row_id}-n${idx}`;
          }
          nodes.push(node);
        });
        for (const rawEdge of options.laneSpec.edges || []) {
          edges.push(interpolateTemplateValue(rawEdge, row) as Record<string, unknown>);
        }
      } else {
        // Default automatic lane: optional media sources + prompt -> generator node
        const sourceRefs: number[] = [];
        for (const [k, assetUrl] of Object.entries(row.uploaded_assets)) {
          const idx = nodes.length;
          nodes.push({
            kind: inferMediaNodeKind(k, assetUrl),
            asset_url: assetUrl,
            title: sanitizeToken(`${row.row_id}-${k}`),
            client_ref: `${manifest.campaign}-${row.row_id}-${k}`,
          });
          sourceRefs.push(idx);
        }
        const promptVal = row.inputs.prompt || row.inputs.hook_brief || row.inputs.brief || row.row_id;
        const promptIdx = nodes.length;
        nodes.push({
          kind: "text",
          prompt: promptVal,
          title: sanitizeToken(`${row.row_id}-prompt`),
          client_ref: `${manifest.campaign}-${row.row_id}-prompt`,
        });
        const genIdx = nodes.length;
        const controls: Record<string, string> = {};
        const aspect = row.inputs.aspect || row.inputs.target_aspect;
        if (aspect) controls.aspect = aspect;
        if (row.inputs.duration) controls.duration = row.inputs.duration;
        if (row.inputs.resolution) controls.resolution = row.inputs.resolution;

        nodes.push({
          kind: options.defaultKind || "image",
          ...(options.defaultModel ? { model: options.defaultModel } : {}),
          title: sanitizeToken(`${row.row_id}-gen`),
          ...(Object.keys(controls).length > 0 ? { controls } : {}),
          client_ref: `${manifest.campaign}-${row.row_id}-gen`,
        });
        edges.push({ source: `#${promptIdx}`, target: `#${genIdx}`, target_handle: "prompt" });
        for (const sIdx of sourceRefs) {
          edges.push({ source: `#${sIdx}`, target: `#${genIdx}` });
        }
      }

      if (placedCount >= 4 && mutationDelayMs > 0) {
        await sleep(mutationDelayMs);
      }
      const added = await callMcpWithRateLimitRetry(
        mcp,
        "add_nodes",
        {
          flow_id: batchFlowId,
          nodes,
          edges,
          share_prompts: false,
        },
        { onRetry: (msg) => options.onLog?.(msg) },
      );
      placedCount++;
      const createdNodes = Array.isArray(added.nodes) ? (added.nodes as Array<Record<string, unknown>>) : [];
      const createdIds = createdNodes.map((n) => String(n.id || n.node_id || "")).filter(Boolean);
      const runnableIds = createdNodes
        .filter((n) => !["text"].includes(String(n.kind || n.kindId || "")) && !n.asset_url)
        .map((n) => String(n.id || n.node_id || ""))
        .filter(Boolean);

      row.flow_id = batchFlowId;
      row.target_node_ids = runnableIds.length > 0 ? runnableIds : createdIds;
      row.entry_node_id = createdIds[createdIds.length - 1] || null;
      row.status = "uploaded";
      row.error = null;
      await writeManifestAtomic(absManifest, manifest);
    }
  }

  // 6) Estimate cost across selected runnable nodes
  const allSelectedIds = candidates.flatMap((r) => r.target_node_ids).filter(Boolean);
  if (allSelectedIds.length === 0) {
    throw new CliError("No runnable node IDs prepared for batch execution.", {
      code: "batch_empty_selection",
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const estimate = await mcp.callTool("estimate_run_cost", {
    flow_id: batchFlowId,
    node_id: allSelectedIds[0]!,
    scope: "selected",
    selected_node_ids: allSelectedIds,
  });

  const estCredits = Number(estimate.estimated_credits ?? 0);
  const balance = Number(estimate.balance ?? 0);

  if (options.dryRun) {
    return {
      ok: true,
      dry_run: true,
      manifest: absManifest,
      flow_id: batchFlowId,
      row_count: candidates.length,
      estimated_credits: estCredits,
      balance,
      affordable: Boolean(estimate.affordable),
      estimate,
    };
  }

  if (options.maxCredits !== undefined && estCredits > options.maxCredits) {
    throw new CliError(
      `Estimated batch cost (${estCredits} credits) exceeds --max-credits limit (${options.maxCredits}).`,
      {
        code: "max_credits_exceeded",
        exitCode: EXIT_CODES.CREDITS_OR_PLAN,
        details: { estimated_credits: estCredits, max_credits: options.maxCredits, balance },
      },
    );
  }

  if (estimate.affordable === false) {
    throw new CliError(`Insufficient credits: estimated ${estCredits}, balance ${balance}.`, {
      code: "insufficient_credits",
      exitCode: EXIT_CODES.CREDITS_OR_PLAN,
      details: { estimated_credits: estCredits, balance },
    });
  }

  if (estCredits > 0 && !options.yes) {
    if (options.confirmPaidRun) {
      const approved = await options.confirmPaidRun(estCredits, balance, candidates.length);
      if (!approved) {
        throw new CliError("Batch execution cancelled by user.", {
          code: "cancelled",
          exitCode: EXIT_CODES.USAGE,
        });
      }
    } else {
      throw new CliError(
        `Estimated cost is ${estCredits} credits for ${candidates.length} row(s). Pass --yes to confirm execution.`,
        {
          code: "confirmation_required",
          exitCode: EXIT_CODES.USAGE,
          details: { estimated_credits: estCredits, balance, row_count: candidates.length },
        },
      );
    }
  }

  // 7) Paced & concurrency-safe chunked dispatch
  const chunkSize = Math.max(1, Math.min(options.chunkSize ?? 5, 8));
  const chunkDelayMs = Math.max(0, options.chunkDelayMs ?? 1800);
  for (let start = 0; start < candidates.length; start += chunkSize) {
    const chunkRows = candidates.slice(start, start + chunkSize);
    const chunkNodeIds = chunkRows.flatMap((r) => r.target_node_ids).filter(Boolean);
    if (chunkNodeIds.length === 0) continue;

    if (start > 0 && chunkDelayMs > 0) {
      options.onLog?.(`Pacing pause (${(chunkDelayMs / 1000).toFixed(1)}s) before next batch chunk...`);
      await sleep(chunkDelayMs);
    }

    options.onLog?.(`Dispatching batch chunk (${chunkRows.length} row(s))...`);
    const runResp = await callMcpWithRateLimitRetry(
      mcp,
      "run_nodes",
      {
        flow_id: batchFlowId,
        node_id: chunkNodeIds[0]!,
        scope: "selected",
        selected_node_ids: chunkNodeIds,
      },
      {
        onRetry: (msg) => options.onLog?.(msg),
      },
    );

    const runId = String(runResp.run_id || "");
    if (!runId) {
      throw new CliError("run_nodes did not return a run_id.", {
        code: "missing_run_id",
        exitCode: EXIT_CODES.GENERAL,
      });
    }

    // Write-ahead persistence BEFORE polling
    for (const r of chunkRows) {
      r.status = "running";
      r.run_id = runId;
      r.flow_id = batchFlowId;
    }
    await writeManifestAtomic(absManifest, manifest);

    const terminal = await pollRunUntilDone(mcp, batchFlowId, runId, {
      pollIntervalMs: options.pollIntervalMs,
      timeoutMs: options.timeoutMs,
    });
    applyRunStatusToRows(chunkRows, terminal);
    await writeManifestAtomic(absManifest, manifest);
  }

  const downloaded = options.downloadDir
    ? await downloadBatchOutputs(absManifest, manifest, options.downloadDir)
    : [];
  const finalReport = await validateManifestFile(absManifest);

  return {
    ok: true,
    manifest: absManifest,
    flow_id: batchFlowId,
    estimated_credits: estCredits,
    status_counts: finalReport.status_counts,
    downloaded,
  };
}

export async function downloadBatchOutputs(
  manifestPath: string,
  manifest: BatchManifest,
  outDir: string,
  overwrite = false,
): Promise<Array<{ row_id: string; key: string; path: string; bytes: number; skipped: boolean }>> {
  const jobs: Array<{ row: BatchRow; key: string; url: string; destPath: string }> = [];
  const absDir = path.resolve(outDir);

  for (const row of manifest.rows) {
    const entries = Object.entries(row.output_urls || {});
    for (const [key, url] of entries) {
      if (!url) continue;
      const ext = inferExtensionFromUrl(url, undefined, ".mp4");
      const filename = `${sanitizeToken(row.row_id)}_${sanitizeToken(key)}${ext}`;
      jobs.push({
        row,
        key,
        url,
        destPath: path.join(absDir, filename),
      });
    }
  }

  if (jobs.length === 0) return [];
  const results = await downloadMany(
    jobs.map((j) => ({ url: j.url, destPath: j.destPath })),
    { concurrency: 4, overwrite },
  );

  const summary: Array<{ row_id: string; key: string; path: string; bytes: number; skipped: boolean }> = [];
  results.forEach((res, idx) => {
    const job = jobs[idx]!;
    if (!job.row.local_deliverable) {
      job.row.local_deliverable = path.relative(path.dirname(path.resolve(manifestPath)), res.path);
    }
    summary.push({
      row_id: job.row.row_id,
      key: job.key,
      path: res.path,
      bytes: res.bytes,
      skipped: res.skipped,
    });
  });

  await writeManifestAtomic(manifestPath, manifest);
  return summary;
}
