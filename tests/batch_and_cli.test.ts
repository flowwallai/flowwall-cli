import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { parseCsvText, readManifest, validateManifestFile } from "../src/core/batchEngine.js";
import { EXIT_CODES } from "../src/core/exitCodes.js";

describe("Batch manifest engine & CLI --json end-to-end", () => {
  let tmpDir: string;
  let server: http.Server;
  let baseUrl: string;
  let runNodesCallCount = 0;
  let addNodesSharePrompts: boolean[] = [];
  let estimatedCreditsValue = 0;
  let recordedToolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

  const prevApiKey = process.env.FLOWWALL_API_KEY;
  const prevBaseUrl = process.env.FLOWWALL_BASE_URL;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "fw-cli-batch-"));
    runNodesCallCount = 0;
    addNodesSharePrompts = [];
    estimatedCreditsValue = 0;
    recordedToolCalls = [];

    server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");

      if (reqUrl.pathname === "/api/mcp" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const { name, arguments: args } = rpc.params || {};
        recordedToolCalls.push({ name: String(name), args: (args || {}) as Record<string, unknown> });

        let payload: Record<string, unknown> = {};
        if (name === "get_credit_balance") {
          payload = { username: "cli-tester", credits: 1000, is_premium_member: true, flows_url: `${baseUrl}/flows` };
        } else if (name === "list_templates") {
          payload = {
            templates: [
              {
                template_id: "tpl_demo",
                title: "Demo Template",
                inputs: [
                  { key: "product_image", type: "image", required: true },
                  { key: "hook_brief", type: "text", required: true },
                ],
              },
            ],
          };
        } else if (name === "create_flow") {
          payload = { flow_id: "flow_batch_1", name: args.name };
        } else if (name === "request_asset_upload") {
          const files = args.files as Array<{ filename: string }>;
          payload = {
            uploads: files.map((f, i) => ({
              filename: f.filename,
              staging_key: `mcp-staging/u_${i}_${f.filename}`,
              upload_url: `${baseUrl}/api/mcp-upload/t_${i}`,
            })),
          };
        } else if (name === "confirm_asset_upload") {
          const items = args.items as Array<{ filename: string }>;
          payload = {
            assets: items.map((it, i) => ({
              asset_id: `a_${i}`,
              url: `${baseUrl}/cdn/${it.filename}`,
              type: "image",
              filename: it.filename,
            })),
          };
        } else if (name === "add_nodes") {
          addNodesSharePrompts.push(Boolean(args.share_prompts));
          const nodes = args.nodes as Array<Record<string, unknown>>;
          payload = {
            nodes: nodes.map((n, idx) => ({
              id: `node_${idx}_${String(n.client_ref || idx)}`,
              kind: n.kind,
              ...(n.asset_url ? { asset_url: n.asset_url } : {}),
            })),
          };
        } else if (name === "estimate_run_cost") {
          payload = {
            estimated_credits: estimatedCreditsValue,
            balance: 1000,
            affordable: true,
          };
        } else if (name === "run_nodes") {
          runNodesCallCount++;
          payload = {
            run_id: `run_batch_${runNodesCallCount}`,
            flow_id: args.flow_id,
            status: "queued",
          };
        } else if (name === "get_run_status") {
          const runId = String(args.run_id);
          payload = {
            run_id: runId,
            flow_id: args.flow_id,
            status: "completed",
            credits: { spent: 0, balance: 1000 },
            steps: [
              {
                node_id: "node_2_winter-launch-SKU-001-tpl",
                kind: "video",
                status: "completed",
                output_url: `${baseUrl}/cdn/out_sku1.mp4`,
              },
              {
                node_id: "node_resumed",
                kind: "video",
                status: "completed",
                output_url: `${baseUrl}/cdn/out_resumed.mp4`,
              },
            ],
          };
        } else if (name === "get_canvas") {
          payload = { flow_id: args.flow_id, detail: args.detail || "compact", nodes: [] };
        } else if (name === "list_skills") {
          payload = { skills: [{ id: "system:StoryboardScriptSpec", name: "storyboard-script-spec" }], count: 1 };
        } else if (name === "design_elevenlabs_voice") {
          payload = { design_id: "des_123", status: "queued" };
        } else if (name === "get_voice_design_status") {
          payload = { design_id: args.design_id, status: "completed", previews: [{ audio_url: `${baseUrl}/cdn/v.mp3` }] };
        } else if (name === "save_designed_voice") {
          payload = { voice_id: "voice_saved_1", name: args.name };
        } else if (name === "clone_elevenlabs_voice") {
          payload = { voice_id: "voice_cloned_1", name: args.name, asset_id: args.asset_id };
        } else if (name === "import_asset") {
          payload = { asset_id: "ast_imported_audio", url: args.url, type: "audio" };
        } else if (name === "read_node_output") {
          if (Number(args.offset || 0) === 0) {
            payload = {
              ok: true,
              version: "v1_hash",
              revision: 2,
              content: "// @code-animation v2\nconst META = {};\n",
              complete: false,
              next_offset: 39,
              downstream_node_ids: ["comp_1"],
            };
          } else {
            payload = {
              ok: true,
              version: "v1_hash",
              revision: 2,
              content: "function render(ctx, t) {}",
              complete: true,
              next_offset: null,
              downstream_node_ids: ["comp_1"],
            };
          }
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
          }),
        );
        return;
      }

      if (reqUrl.pathname.startsWith("/api/mcp-upload/") && req.method === "POST") {
        for await (const _c of req) {
          // drain
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (reqUrl.pathname === "/api/v1/account" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ object: "account", monthly_quota: { monthlyCredits: 1000, remainingCredits: 800 } }));
        return;
      }

      if (reqUrl.pathname === "/api/v1/images/layer-split" && req.method === "POST") {
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "gen_ls_1", generation_id: "gen_ls_1", status: "queued" }));
        return;
      }

      if (reqUrl.pathname === "/api/v1/generations/gen_ls_1" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "gen_ls_1",
            status: "completed",
            urls: [`${baseUrl}/cdn/layer_bg.png`, `${baseUrl}/cdn/layer_fg.png`],
          }),
        );
        return;
      }

      if (reqUrl.pathname.startsWith("/cdn/") && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "video/mp4" });
        res.end(Buffer.from("FAKE_MP4_OUTPUT"));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.FLOWWALL_API_KEY = "fwk_batch_key_123456";
    process.env.FLOWWALL_BASE_URL = baseUrl;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
    if (prevApiKey === undefined) delete process.env.FLOWWALL_API_KEY;
    else process.env.FLOWWALL_API_KEY = prevApiKey;
    if (prevBaseUrl === undefined) delete process.env.FLOWWALL_BASE_URL;
    else process.env.FLOWWALL_BASE_URL = prevBaseUrl;
  });

  function captureStdout(): { out: () => string } {
    let buf = "";
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as any);
    return { out: () => buf };
  }

  it("parses RFC 4180 CSV with BOM and quoted commas", () => {
    const csv = '\uFEFFsku_id,product_image,hook_brief\r\nSKU-001,a.png,"Hello, ""world"""\r\n';
    const parsed = parseCsvText(csv);
    expect(parsed.headers).toEqual(["sku_id", "product_image", "hook_brief"]);
    expect(parsed.records).toEqual([{ sku_id: "SKU-001", product_image: "a.png", hook_brief: 'Hello, "world"' }]);
  });

  it("runs batch init, validate, max-credits fuse, pilot execution, and crash resume", async () => {
    const assetPath = path.join(tmpDir, "sku01.png");
    await fs.writeFile(assetPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]));

    const csvPath = path.join(tmpDir, "skus.csv");
    await fs.writeFile(
      csvPath,
      [
        "sku_id,product_image,hook_brief",
        `SKU-001,${assetPath},"Morning steam shot"`,
        `SKU-002,${assetPath},"Night neon shot"`,
      ].join("\n"),
      "utf8",
    );

    const manifestPath = path.join(tmpDir, "batch-manifest.json");
    const cap = captureStdout();

    let code = await runCli([
      "node",
      "flowwall",
      "batch",
      "init",
      csvPath,
      "--out",
      manifestPath,
      "--campaign",
      "winter-launch",
      "--template-id",
      "tpl_demo",
      "--json",
    ]);
    expect(code).toBe(EXIT_CODES.OK);
    const initJson = JSON.parse(cap.out());
    expect(initJson.total_rows).toBe(2);

    // Budget gate failure when estimate > --max-credits
    estimatedCreditsValue = 250;
    const capFail = captureStdout();
    code = await runCli([
      "node",
      "flowwall",
      "batch",
      "run",
      manifestPath,
      "--pilot",
      "1",
      "--max-credits",
      "100",
      "--yes",
      "--json",
    ]);
    expect(code).toBe(EXIT_CODES.CREDITS_OR_PLAN);
    expect(JSON.parse(capFail.out()).code).toBe("max_credits_exceeded");
    expect(runNodesCallCount).toBe(0);
    expect(addNodesSharePrompts).toEqual([false]);

    // Pilot run succeeds & downloads SKU-001 (reusing already placed uploaded row!)
    estimatedCreditsValue = 0;
    const dlDir = path.join(tmpDir, "deliverables");
    const capOk = captureStdout();
    code = await runCli([
      "node",
      "flowwall",
      "batch",
      "run",
      manifestPath,
      "--pilot",
      "1",
      "--yes",
      "--poll-interval",
      "1",
      "--out",
      dlDir,
      "--json",
    ]);
    expect(code).toBe(EXIT_CODES.OK);
    const runJson = JSON.parse(capOk.out());
    expect(runJson.status_counts.completed).toBe(1);
    expect(runJson.status_counts.pending).toBe(1);
    expect(runNodesCallCount).toBe(1);

    // Simulate interrupted run on SKU-002 and verify `batch resume` polls without calling run_nodes again!
    const m = await readManifest(manifestPath);
    m.rows[1]!.status = "running";
    m.rows[1]!.flow_id = "flow_batch_1";
    m.rows[1]!.run_id = "run_interrupted_99";
    m.rows[1]!.target_node_ids = ["node_resumed"];
    await fs.writeFile(manifestPath, JSON.stringify(m, null, 2));

    const val = await validateManifestFile(manifestPath);
    expect(val.ok).toBe(true);
    expect(val.active_runs_to_poll).toHaveLength(1);

    const callsBeforeResume = runNodesCallCount;
    const capResume = captureStdout();
    code = await runCli([
      "node",
      "flowwall",
      "batch",
      "resume",
      manifestPath,
      "--poll-interval",
      "1",
      "--out",
      dlDir,
      "--json",
    ]);
    expect(code).toBe(EXIT_CODES.OK);
    expect(runNodesCallCount).toBe(callsBeforeResume); // strictly NO duplicate run_nodes
    const resumeJson = JSON.parse(capResume.out());
    expect(resumeJson.status_counts.completed).toBe(2);
  });

  it("paginates anim pull completely and executes status --json", async () => {
    const cap1 = captureStdout();
    let code = await runCli(["node", "flowwall", "status", "--json"]);
    expect(code).toBe(EXIT_CODES.OK);
    const statusJson = JSON.parse(cap1.out());
    expect(statusJson.username).toBe("cli-tester");
    expect(statusJson.monthly_quota.remainingCredits).toBe(800);

    const outAnim = path.join(tmpDir, "anim.js");
    const cap2 = captureStdout();
    code = await runCli(["node", "flowwall", "anim", "pull", "f1", "n1", "--out", outAnim, "--json"]);
    expect(code).toBe(EXIT_CODES.OK);
    const animJson = JSON.parse(cap2.out());
    expect(animJson.content).toBe("// @code-animation v2\nconst META = {};\nfunction render(ctx, t) {}");
    const diskText = await fs.readFile(outAnim, "utf8");
    expect(diskText).toBe(animJson.content);
  });

  it("matches exact MCP tool schemas for canvas show --full, skills list --query, voices design/save/clone, layer-split --out, and upscale --direct guard", async () => {
    // 1. canvas show --full -> detail: "full" (never verbose)
    let cap = captureStdout();
    let code = await runCli(["node", "flowwall", "canvas", "show", "f_full", "--full", "--json"]);
    expect(code).toBe(EXIT_CODES.OK);
    const showCall = recordedToolCalls.find((c) => c.name === "get_canvas");
    expect(showCall?.args).toEqual({ flow_id: "f_full", detail: "full" });

    // 2. skills list --category storyboard --query 分镜
    cap = captureStdout();
    code = await runCli(["node", "flowwall", "skills", "list", "--category", "storyboard", "--query", "分镜", "--json"]);
    expect(code).toBe(EXIT_CODES.OK);
    const skillsCall = recordedToolCalls.find((c) => c.name === "list_skills");
    expect(skillsCall?.args).toEqual({ category: "storyboard", query: "分镜" });

    // 3. voices design requires preview_text, and design-status + save complete the loop
    cap = captureStdout();
    code = await runCli(["node", "flowwall", "voices", "design", "--prompt", "Warm cinematic baritone narrator", "--json"]);
    expect(code).toBe(EXIT_CODES.USAGE);
    expect(JSON.parse(cap.out()).code).toBe("missing_preview_text");

    cap = captureStdout();
    code = await runCli([
      "node",
      "flowwall",
      "voices",
      "design",
      "--prompt",
      "Warm cinematic baritone narrator",
      "--preview-text",
      "A sufficiently long sample text preview for custom ElevenLabs voice design.",
      "--json",
    ]);
    expect(code).toBe(EXIT_CODES.OK);
    const designCall = recordedToolCalls.find((c) => c.name === "design_elevenlabs_voice");
    expect(designCall?.args).toEqual({
      voice_description: "Warm cinematic baritone narrator",
      preview_text: "A sufficiently long sample text preview for custom ElevenLabs voice design.",
    });

    cap = captureStdout();
    code = await runCli(["node", "flowwall", "voices", "design-status", "des_123", "--json"]);
    expect(code).toBe(EXIT_CODES.OK);

    cap = captureStdout();
    code = await runCli(["node", "flowwall", "voices", "save", "des_123", "--name", "NarratorA", "--json"]);
    expect(code).toBe(EXIT_CODES.OK);
    expect(recordedToolCalls.find((c) => c.name === "save_designed_voice")?.args).toEqual({
      design_id: "des_123",
      name: "NarratorA",
    });

    // 4. voices clone passes asset_id + consent: true (uploading local file cleanly)
    const wavPath = path.join(tmpDir, "sample.wav");
    await fs.writeFile(wavPath, Buffer.from("RIFF0000WAVEfmt "));
    cap = captureStdout();
    code = await runCli(["node", "flowwall", "voices", "clone", "HostVoice", wavPath, "--consent", "--json"]);
    expect(code).toBe(EXIT_CODES.OK);
    const cloneCall = recordedToolCalls.find((c) => c.name === "clone_elevenlabs_voice");
    expect(cloneCall?.args).toEqual({
      name: "HostVoice",
      asset_id: "a_0",
      consent: true,
    });

    // 5. gen layer-split --direct --out downloads split layers from REST result
    const splitDir = path.join(tmpDir, "layers");
    cap = captureStdout();
    code = await runCli([
      "node",
      "flowwall",
      "gen",
      "layer-split",
      "https://example.com/hero.png",
      "--direct",
      "--out",
      splitDir,
      "--json",
    ]);
    expect(code).toBe(EXIT_CODES.OK);
    const splitJson = JSON.parse(cap.out());
    expect(splitJson.downloaded).toHaveLength(2);

    // 6. gen upscale --direct --dry-run rejects cleanly instead of spending silently
    cap = captureStdout();
    code = await runCli([
      "node",
      "flowwall",
      "gen",
      "upscale",
      "https://example.com/clip.mp4",
      "--direct",
      "--dry-run",
      "--json",
    ]);
    expect(code).toBe(EXIT_CODES.USAGE);
    expect(JSON.parse(cap.out()).code).toBe("unsupported_option_combination");
  });
});
