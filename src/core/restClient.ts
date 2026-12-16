import { CliError, mapPayloadError } from "./errors.js";
import { EXIT_CODES } from "./exitCodes.js";
import { CLI_VERSION } from "./mcpClient.js";
import { resolveAuth, type ResolvedAuth } from "./oauth.js";

export interface RestClientOptions {
  profile?: string;
  baseUrl?: string;
}

export class FlowWallRestClient {
  private readonly options: RestClientOptions;

  constructor(options: RestClientOptions = {}) {
    this.options = options;
  }

  async requireApiKeyAuth(): Promise<ResolvedAuth> {
    const auth = await resolveAuth({
      profile: this.options.profile,
      baseUrl: this.options.baseUrl,
    });
    if (auth.mode !== "api_key") {
      throw new CliError(
        "Direct Public REST API (/api/v1/*) requires an fwk_ API key. Browser OAuth sessions use /api/mcp automatically.",
        {
          code: "api_key_required_for_rest",
          exitCode: EXIT_CODES.AUTH,
          hint: "Run 'flowwall auth login --api-key fwk_...' or omit --direct/--stream to use the unified MCP route.",
        },
      );
    }
    return auth;
  }

  async isApiKeyAvailable(): Promise<boolean> {
    try {
      const auth = await resolveAuth({
        profile: this.options.profile,
        baseUrl: this.options.baseUrl,
      });
      return auth.mode === "api_key";
    } catch {
      return false;
    }
  }

  private async requestJson(
    method: "GET" | "POST" | "DELETE",
    apiPath: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const auth = await this.requireApiKeyAuth();
    const url = `${auth.baseUrl}${apiPath}`;
    const resp = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${auth.token}`,
        "X-Client-Name": "FlowWall CLI",
        "User-Agent": `flowwall-cli/${CLI_VERSION}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
        Accept: "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(120_000),
    });
    const text = await resp.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      parsed = { error: text || `HTTP ${resp.status}` };
    }
    if (!resp.ok) {
      throw mapPayloadError(parsed, resp.status);
    }
    return parsed;
  }

  async getAccount(): Promise<Record<string, unknown>> {
    return this.requestJson("GET", "/api/v1/account");
  }

  async getGeneration(generationId: string): Promise<Record<string, unknown>> {
    return this.requestJson("GET", `/api/v1/generations/${encodeURIComponent(generationId)}`);
  }

  async upscaleVideo(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestJson("POST", "/api/v1/videos/upscale", body);
  }

  async layerSplit(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.requestJson("POST", "/api/v1/images/layer-split", body);
  }

  async chatCompletions(
    body: Record<string, unknown>,
    onDelta?: (textDelta: string, reasoningDelta?: string) => void,
  ): Promise<Record<string, unknown>> {
    const auth = await this.requireApiKeyAuth();
    const stream = Boolean(body.stream);
    const resp = await fetch(`${auth.baseUrl}/api/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.token}`,
        "Content-Type": "application/json",
        Accept: stream ? "text/event-stream" : "application/json",
        "X-Client-Name": "FlowWall CLI",
        "User-Agent": `flowwall-cli/${CLI_VERSION}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(300_000),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = errText ? (JSON.parse(errText) as Record<string, unknown>) : {};
      } catch {
        parsed = { error: errText || `HTTP ${resp.status}` };
      }
      throw mapPayloadError(parsed, resp.status);
    }

    if (!stream) {
      return (await resp.json()) as Record<string, unknown>;
    }

    if (!resp.body) {
      throw new CliError("Streaming response body missing.", {
        code: "empty_stream",
        exitCode: EXIT_CODES.GENERAL,
      });
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let fullContent = "";
    let fullReasoning = "";
    let model = String(body.model || "");
    let finishReason: string | null = null;
    let usage: Record<string, unknown> | undefined;
    let credits: Record<string, unknown> | undefined;
    let generationId: string | undefined;

    for await (const rawChunk of resp.body) {
      buffer += decoder.decode(rawChunk, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payloadStr = line.slice(5).trim();
        if (!payloadStr || payloadStr === "[DONE]") continue;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(payloadStr) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (event.error) {
          throw mapPayloadError(event, 400);
        }
        if (typeof event.id === "string" && !generationId) generationId = event.id;
        if (typeof event.model === "string") model = event.model;
        if (event.usage && typeof event.usage === "object") usage = event.usage as Record<string, unknown>;
        if (event.credits && typeof event.credits === "object") credits = event.credits as Record<string, unknown>;
        const choices = Array.isArray(event.choices) ? event.choices : [];
        const c0 = choices[0] as Record<string, unknown> | undefined;
        if (c0) {
          if (typeof c0.finish_reason === "string") finishReason = c0.finish_reason;
          const delta = c0.delta as Record<string, unknown> | undefined;
          if (delta) {
            const textChunk = typeof delta.content === "string" ? delta.content : "";
            const reasonChunk = typeof delta.reasoning_content === "string" ? delta.reasoning_content : "";
            if (textChunk) fullContent += textChunk;
            if (reasonChunk) fullReasoning += reasonChunk;
            if (textChunk || reasonChunk) {
              onDelta?.(textChunk, reasonChunk || undefined);
            }
          }
        }
      }
    }

    return {
      id: generationId,
      model,
      content: fullContent,
      ...(fullReasoning ? { reasoning_content: fullReasoning } : {}),
      finish_reason: finishReason,
      ...(usage ? { usage } : {}),
      ...(credits ? { credits } : {}),
    };
  }
}
