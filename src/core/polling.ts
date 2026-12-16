import { CliError, assertPayloadOk } from "./errors.js";
import { EXIT_CODES } from "./exitCodes.js";
import type { FlowWallMcpClient } from "./mcpClient.js";
import type { FlowWallRestClient } from "./restClient.js";

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "success",
  "succeeded",
  "failed",
  "partial_failed",
  "cancelled",
  "canceled",
  "error",
  "interrupted",
]);

export const TERMINAL_GEN_STATUSES = new Set([
  "completed",
  "success",
  "succeeded",
  "done",
  "failed",
  "error",
  "cancelled",
  "canceled",
]);

export async function callMcpWithRateLimitRetry(
  mcp: FlowWallMcpClient,
  toolName: string,
  args: Record<string, unknown>,
  options: { maxRetries?: number; onRetry?: (msg: string, waitSeconds: number) => void } = {},
): Promise<Record<string, unknown>> {
  const maxRetries = options.maxRetries ?? 3;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await mcp.callTool(toolName, args);
    } catch (err) {
      if (
        err instanceof CliError &&
        err.exitCode === EXIT_CODES.RATE_LIMIT &&
        attempt < maxRetries
      ) {
        const waitSec = Math.max(1, Math.min(120, Math.round(err.retryAfter ?? 10)));
        options.onRetry?.(
          `Rate/capacity limit (${err.code}). Pausing ${waitSec}s before retry (${attempt + 1}/${maxRetries})...`,
          waitSec,
        );
        await sleep(waitSec * 1000);
        continue;
      }
      throw err;
    }
  }
  throw new CliError("Exceeded rate-limit retries.", {
    code: "rate_limit_retries_exhausted",
    exitCode: EXIT_CODES.RATE_LIMIT,
  });
}

export async function pollRunUntilDone(
  mcp: FlowWallMcpClient,
  flowId: string,
  runId: string,
  options: {
    pollIntervalMs?: number;
    timeoutMs?: number;
    onPoll?: (status: Record<string, unknown>) => void;
  } = {},
): Promise<Record<string, unknown>> {
  const intervalMs = options.pollIntervalMs ?? 5000;
  const deadline = Date.now() + (options.timeoutMs ?? 600_000);

  while (true) {
    const res = await mcp.callTool("get_run_status", { flow_id: flowId, run_id: runId });
    options.onPoll?.(res);
    const status = String(res.status || "").toLowerCase();
    if (TERMINAL_RUN_STATUSES.has(status)) {
      return res;
    }
    if (Date.now() >= deadline) {
      throw new CliError(`Timed out waiting for run ${runId} (last status: ${status || "unknown"}).`, {
        code: "run_timeout",
        exitCode: EXIT_CODES.TIMEOUT_OR_MANUAL,
        details: { flow_id: flowId, run_id: runId, status },
        hint: `Resume polling anytime with: flowwall canvas status ${flowId} ${runId}`,
      });
    }
    await sleep(intervalMs);
  }
}

export async function pollGenerationUntilDone(
  mcp: FlowWallMcpClient,
  generationId: string,
  options: {
    pollIntervalMs?: number;
    timeoutMs?: number;
    restClient?: FlowWallRestClient;
    preferRest?: boolean;
    onPoll?: (status: Record<string, unknown>) => void;
  } = {},
): Promise<Record<string, unknown>> {
  const intervalMs = options.pollIntervalMs ?? 5000;
  const deadline = Date.now() + (options.timeoutMs ?? 600_000);

  while (true) {
    const res =
      options.preferRest && options.restClient
        ? assertPayloadOk(await options.restClient.getGeneration(generationId))
        : await mcp.callTool("get_generation_status", { generation_id: generationId });

    options.onPoll?.(res);
    const status = String(res.status || "").toLowerCase();
    if (TERMINAL_GEN_STATUSES.has(status)) {
      if (status === "failed" || status === "error") {
        throw new CliError(String(res.error || `Generation ${generationId} failed.`), {
          code: String(res.code || "generation_failed"),
          exitCode: EXIT_CODES.TASK_FAILED,
          details: res,
        });
      }
      return res;
    }
    if (Date.now() >= deadline) {
      throw new CliError(`Timed out waiting for generation ${generationId}.`, {
        code: "generation_timeout",
        exitCode: EXIT_CODES.TIMEOUT_OR_MANUAL,
        details: { generation_id: generationId, status },
        hint: `Check status anytime with: flowwall gen status ${generationId}`,
      });
    }
    await sleep(intervalMs);
  }
}

export async function pollExportUntilDone(
  mcp: FlowWallMcpClient,
  flowId: string,
  nodeId: string,
  refs: { run_id?: string; generation_id?: string; client_request_id?: string },
  options: {
    pollIntervalMs?: number;
    timeoutMs?: number;
    onPoll?: (status: Record<string, unknown>) => void;
  } = {},
): Promise<Record<string, unknown>> {
  const intervalMs = options.pollIntervalMs ?? 4000;
  const deadline = Date.now() + (options.timeoutMs ?? 600_000);

  while (true) {
    const raw = await mcp.callToolRaw("get_export_status", {
      flow_id: flowId,
      node_id: nodeId,
      ...refs,
    });
    options.onPoll?.(raw);
    const status = String(raw.status || "").toLowerCase();
    if (status === "completed") {
      return raw;
    }
    if (raw.ok === false || ["failed", "error", "cancelled", "canceled", "unavailable", "output_unavailable"].includes(status)) {
      throw new CliError(String(raw.error || `Export failed (${status}).`), {
        code: status || "export_failed",
        exitCode: EXIT_CODES.TASK_FAILED,
        details: raw,
      });
    }
    if (Date.now() >= deadline) {
      throw new CliError("Timed out waiting for export completion.", {
        code: "export_timeout",
        exitCode: EXIT_CODES.TIMEOUT_OR_MANUAL,
        details: { flow_id: flowId, node_id: nodeId, ...refs, status },
      });
    }
    await sleep(intervalMs);
  }
}
