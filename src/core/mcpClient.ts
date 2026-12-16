import { CliError, assertPayloadOk, mapPayloadError } from "./errors.js";
import { EXIT_CODES } from "./exitCodes.js";
import { resolveAuth, type ResolvedAuth } from "./oauth.js";

declare const __FLOWWALL_CLI_VERSION__: string | undefined;
export const CLI_VERSION =
  typeof __FLOWWALL_CLI_VERSION__ !== "undefined" ? __FLOWWALL_CLI_VERSION__ : "0.1.1";

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface McpClientOptions {
  profile?: string;
  baseUrl?: string;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

function parseSseJsonMessages(rawText: string): JsonRpcResponse[] {
  const messages: JsonRpcResponse[] = [];
  const blocks = rawText.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    const joined = dataLines.join("\n").trim();
    if (!joined || joined === "[DONE]") continue;
    try {
      messages.push(JSON.parse(joined) as JsonRpcResponse);
    } catch {
      // ignore non-JSON keepalive events
    }
  }
  return messages;
}

function extractToolPayload(rpcResult: Record<string, unknown>): Record<string, unknown> {
  if (rpcResult.structuredContent && typeof rpcResult.structuredContent === "object") {
    return rpcResult.structuredContent as Record<string, unknown>;
  }
  const content = rpcResult.content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part && typeof part === "object" && (part as Record<string, unknown>).type === "text") {
        const text = String((part as Record<string, unknown>).text ?? "").trim();
        if (!text) continue;
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
          return { result: parsed };
        } catch {
          return { text };
        }
      }
    }
  }
  return rpcResult;
}

export class FlowWallMcpClient {
  private readonly options: McpClientOptions;
  private reqCounter = 0;

  constructor(options: McpClientOptions = {}) {
    this.options = options;
  }

  async getAuth(forceRefresh = false): Promise<ResolvedAuth> {
    return resolveAuth({
      profile: this.options.profile,
      baseUrl: this.options.baseUrl,
      forceRefresh,
    });
  }

  private async rpc(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const sendWithAuth = async (auth: ResolvedAuth): Promise<Response> => {
      const id = ++this.reqCounter;
      const endpoint = `${auth.baseUrl}/api/mcp`;
      return fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${auth.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "X-Client-Name": "FlowWall CLI",
          "User-Agent": `flowwall-cli/${CLI_VERSION}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params,
        }),
        signal: AbortSignal.timeout(120_000),
      });
    };

    let auth = await this.getAuth(false);
    let resp = await sendWithAuth(auth);

    if (resp.status === 401 && auth.mode === "oauth" && !auth.fromEnv) {
      auth = await this.getAuth(true);
      resp = await sendWithAuth(auth);
    }

    const contentType = (resp.headers.get("content-type") || "").toLowerCase();
    const rawBody = await resp.text();

    if (!resp.ok) {
      let parsedErr: Record<string, unknown> = {};
      try {
        parsedErr = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      } catch {
        parsedErr = { error: rawBody || `HTTP ${resp.status}` };
      }
      throw mapPayloadError(parsedErr, resp.status);
    }

    let rpcResp: JsonRpcResponse | undefined;
    if (contentType.includes("text/event-stream")) {
      const events = parseSseJsonMessages(rawBody);
      rpcResp = events.find((e) => e.result !== undefined || e.error !== undefined) || events[events.length - 1];
    } else {
      try {
        rpcResp = JSON.parse(rawBody) as JsonRpcResponse;
      } catch {
        throw new CliError(`Invalid JSON-RPC response from /api/mcp: ${rawBody.slice(0, 240)}`, {
          code: "invalid_mcp_response",
          exitCode: EXIT_CODES.GENERAL,
        });
      }
    }

    if (!rpcResp) {
      throw new CliError("Empty response from /api/mcp.", {
        code: "empty_mcp_response",
        exitCode: EXIT_CODES.GENERAL,
      });
    }
    if (rpcResp.error) {
      throw new CliError(rpcResp.error.message || "MCP protocol error", {
        code: "mcp_rpc_error",
        exitCode: EXIT_CODES.GENERAL,
        details: rpcResp.error.data && typeof rpcResp.error.data === "object"
          ? (rpcResp.error.data as Record<string, unknown>)
          : { rpc_code: rpcResp.error.code },
      });
    }

    return rpcResp.result || {};
  }

  async listTools(): Promise<McpToolInfo[]> {
    const result = await this.rpc("tools/list", {});
    const tools = result.tools;
    return Array.isArray(tools) ? (tools as McpToolInfo[]) : [];
  }

  async callToolRaw(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const result = await this.rpc("tools/call", { name, arguments: args });
    const payload = extractToolPayload(result);
    if (result.isError === true && payload.error === undefined && payload.ok !== false) {
      return { ok: false, error: payload.text || "MCP tool returned an error", ...payload };
    }
    return payload;
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const payload = await this.callToolRaw(name, args);
    return assertPayloadOk(payload);
  }
}
