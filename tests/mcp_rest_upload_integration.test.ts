import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { downloadFile } from "../src/core/downloader.js";
import { EXIT_CODES } from "../src/core/exitCodes.js";
import { FlowWallMcpClient } from "../src/core/mcpClient.js";
import { callMcpWithRateLimitRetry } from "../src/core/polling.js";
import { FlowWallRestClient } from "../src/core/restClient.js";
import { uploadLocalAssets } from "../src/core/uploader.js";

describe("MCP, REST SSE, 10-file relay upload & downloader integration", () => {
  let tmpDir: string;
  let server: http.Server;
  let baseUrl: string;
  let relaySawAuthHeader = false;
  let ticketCounter = 0;
  let failTicketOnce = true;
  let failConfirmFirstItem = false;
  let rateLimitOnce = true;
  let requestAssetUploadBatchSizes: number[] = [];

  const prevApiKey = process.env.FLOWWALL_API_KEY;
  const prevBaseUrl = process.env.FLOWWALL_BASE_URL;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "fw-cli-int-"));
    relaySawAuthHeader = false;
    ticketCounter = 0;
    failTicketOnce = true;
    failConfirmFirstItem = false;
    rateLimitOnce = true;
    requestAssetUploadBatchSizes = [];

    server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");

      if (reqUrl.pathname === "/api/mcp" && req.method === "POST") {
        expect(req.headers["x-client-name"]).toBe("FlowWall CLI");
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));

        if (rpc.method === "tools/call") {
          const { name, arguments: args } = rpc.params;
          if (name === "request_asset_upload") {
            const files = (args.files || []) as Array<{ filename: string }>;
            requestAssetUploadBatchSizes.push(files.length);
            const uploads = files.map((f) => {
              const id = ++ticketCounter;
              return {
                filename: f.filename,
                staging_key: `mcp-staging/user_1_${id}_${f.filename}`,
                upload_url: `${baseUrl}/api/mcp-upload/ticket_${id}`,
              };
            });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { content: [{ type: "text", text: JSON.stringify({ uploads }) }] },
              }),
            );
            return;
          }

          if (name === "confirm_asset_upload") {
            const items = (args.items || []) as Array<{ staging_key: string; filename: string }>;
            const assets: Array<Record<string, unknown>> = [];
            const failed: Array<Record<string, unknown>> = [];
            items.forEach((it, idx) => {
              if (failConfirmFirstItem && idx === 0) {
                failed.push({ staging_key: it.staging_key, reason: "corrupt file" });
                return;
              }
              assets.push({
                asset_id: `ast_${it.filename}`,
                url: `${baseUrl}/cdn/${it.filename}`,
                type: "image",
                filename: it.filename,
                staging_key: it.staging_key,
              });
            });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({ assets, count: assets.length, ...(failed.length ? { failed } : {}) }),
                    },
                  ],
                },
              }),
            );
            return;
          }

          if (name === "run_nodes") {
            if (rateLimitOnce) {
              rateLimitOnce = false;
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: JSON.stringify({
                          ok: false,
                          code: "generation_rate_limited",
                          retry_after: 1,
                        }),
                      },
                    ],
                  },
                }),
              );
              return;
            }
            // Also test SSE response mode from MCP
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.write(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { content: [{ type: "text", text: JSON.stringify({ run_id: "run_sse_1", status: "queued" }) }] },
              })}\n\n`,
            );
            res.end();
            return;
          }
        }
      }

      if (reqUrl.pathname.startsWith("/api/mcp-upload/") && req.method === "POST") {
        if (req.headers.authorization || req.headers.cookie) {
          relaySawAuthHeader = true;
        }
        // Drain body
        for await (const _c of req) {
          // consume stream
        }
        if (failTicketOnce) {
          failTicketOnce = false;
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "transient storage failure" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (reqUrl.pathname === "/api/v1/chat/completions" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ id: "chat_1", model: "claude-opus-5.5", choices: [{ delta: { content: "Hello " } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: "chat_1", model: "claude-opus-5.5", choices: [{ delta: { content: "FlowWall!" }, finish_reason: "stop" }], usage: { total_tokens: 12 } })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (reqUrl.pathname === "/cdn/sample.png" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(Buffer.from("PNG_BINARY_BYTES"));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.FLOWWALL_API_KEY = "fwk_integration_key_12345";
    process.env.FLOWWALL_BASE_URL = baseUrl;
  });

  afterEach(async () => {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
    if (prevApiKey === undefined) delete process.env.FLOWWALL_API_KEY;
    else process.env.FLOWWALL_API_KEY = prevApiKey;
    if (prevBaseUrl === undefined) delete process.env.FLOWWALL_BASE_URL;
    else process.env.FLOWWALL_BASE_URL = prevBaseUrl;
  });

  it("chunks 12 files into 10+2 tickets, strips auth headers, and retries failed relay upload with fresh ticket", async () => {
    const filePaths: string[] = [];
    for (let i = 1; i <= 12; i++) {
      const fp = path.join(tmpDir, `img_${String(i).padStart(2, "0")}.png`);
      await fs.writeFile(fp, Buffer.from([0x89, 0x50, 0x4e, 0x47, i]));
      filePaths.push(fp);
    }

    const mcp = new FlowWallMcpClient({ baseUrl });
    const uploaded = await uploadLocalAssets(mcp, filePaths, { concurrency: 3 });

    expect(uploaded.failed).toEqual([]);
    expect(uploaded.assets).toHaveLength(12);
    expect(relaySawAuthHeader).toBe(false);
    // 10 first batch + 1 fresh retry ticket + 2 second batch
    expect(requestAssetUploadBatchSizes).toEqual([10, 1, 2]);
  });

  it("parses MCP SSE responses, backs off on 429, and streams /api/v1/chat/completions SSE", async () => {
    const mcp = new FlowWallMcpClient({ baseUrl });
    const runRes = await callMcpWithRateLimitRetry(mcp, "run_nodes", { flow_id: "f1", node_id: "n1" });
    expect(runRes.run_id).toBe("run_sse_1");

    const rest = new FlowWallRestClient({ baseUrl });
    const chunks: string[] = [];
    const chatRes = await rest.chatCompletions(
      { model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }], stream: true },
      (delta) => chunks.push(delta),
    );
    expect(chunks.join("")).toBe("Hello FlowWall!");
    expect(chatRes.content).toBe("Hello FlowWall!");
  });

  it("downloads atomically and skips existing file unless overwrite=true", async () => {
    const dest = path.join(tmpDir, "out", "sample.png");
    const first = await downloadFile(`${baseUrl}/cdn/sample.png`, dest);
    expect(first.skipped).toBe(false);
    expect(first.bytes).toBe(16);

    const second = await downloadFile(`${baseUrl}/cdn/sample.png`, dest);
    expect(second.skipped).toBe(true);

    const third = await downloadFile(`${baseUrl}/cdn/sample.png`, dest, { overwrite: true });
    expect(third.skipped).toBe(false);
  });

  it("rejects REST client calls when using OAuth token instead of fwk_ key", async () => {
    process.env.FLOWWALL_API_KEY = "fwa_oauth_token_only";
    const rest = new FlowWallRestClient({ baseUrl });
    await expect(rest.getAccount()).rejects.toMatchObject({ exitCode: EXIT_CODES.AUTH });
  });

  it("pairs confirmed assets by staging_key when confirm_asset_upload partially fails", async () => {
    failTicketOnce = false;
    failConfirmFirstItem = true;
    const f1 = path.join(tmpDir, "bad_first.png");
    const f2 = path.join(tmpDir, "good_second.png");
    await fs.writeFile(f1, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]));
    await fs.writeFile(f2, Buffer.from([0x89, 0x50, 0x4e, 0x47, 2]));

    const mcp = new FlowWallMcpClient({ baseUrl });
    const uploaded = await uploadLocalAssets(mcp, [f1, f2], { concurrency: 2 });

    expect(uploaded.failed).toHaveLength(1);
    expect(uploaded.assets).toHaveLength(1);
    expect(uploaded.assets[0]?.original_path).toBe(f2);
    expect(uploaded.assets[0]?.filename).toBe("good_second.png");
  });
});
