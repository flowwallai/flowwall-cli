import type { Command } from "commander";
import { emitResult } from "../core/output.js";
import { createMcpClient, getOutputContext } from "./context.js";

export function registerCatalogCommands(program: Command): void {
  const modelsCmd = program.command("models").description("Discover live node kinds, available models, and parameter limits");

  modelsCmd
    .command("list")
    .description("List available node kinds and live models for this account")
    .action(async (_opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("list_node_kinds", {});
      emitResult(ctx, { ok: true, ...res }, (d) => {
        const kinds = Array.isArray(d.kinds) ? d.kinds : [];
        if (kinds.length === 0) return JSON.stringify(d, null, 2);
        return kinds
          .map((k: any) => {
            const models = Array.isArray(k.models)
              ? k.models.map((m: any) => (typeof m === "string" ? m : m.id || m.name)).join(", ")
              : "";
            return `- ${k.id || k.kind}: ${k.name || k.description || ""}${models ? `\n  models: ${models}` : ""}`;
          })
          .join("\n");
      });
    });

  modelsCmd
    .command("inspect <kind> [model]")
    .description("Inspect live controls, asset limits, and capabilities for a node kind/model")
    .action(async (kind: string, model: string | undefined, _opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("get_node_kind_details", {
        kind,
        ...(model ? { model } : {}),
      });
      emitResult(ctx, { ok: true, ...res });
    });

  const skillsCmd = program.command("skills").description("Read FlowWall live workflow skills and production recipes");

  skillsCmd
    .command("list")
    .description("List available FlowWall server-hosted skills")
    .option(
      "--category <category>",
      "Filter by category (mcp, system, guide, library, personal, image, video, audio, drama, ads, ugc, storyboard, tools)",
    )
    .option("--query <text>", "Filter skills by keyword (English or Chinese)")
    .action(async (opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("list_skills", {
        ...(opts.category ? { category: opts.category } : {}),
        ...(opts.query ? { query: opts.query } : {}),
      });
      emitResult(ctx, { ok: true, ...res });
    });

  skillsCmd
    .command("get <skill_id>")
    .description("Fetch a specific live skill document")
    .action(async (skillId: string, _opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("get_skill", { skill_id: skillId });
      emitResult(ctx, { ok: true, ...res }, (d) =>
        typeof d.content === "string" ? d.content : JSON.stringify(d, null, 2),
      );
    });

  program
    .command("recipe [task]")
    .description("Fetch live cross-node workflow recipes (e.g. video_upscale_delivery)")
    .action(async (task: string | undefined, _opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("get_recipe", task ? { task } : {});
      emitResult(ctx, { ok: true, ...res });
    });

  const assetsCmd = program.command("assets").description("Browse uploaded user assets and past AI generations");

  assetsCmd
    .command("list")
    .description("List assets uploaded or imported to your FlowWall Assets library")
    .option("--limit <n>", "Max items (1-50)", (v) => Number(v), 20)
    .option("--category <cat>", "Filter: image | video | audio")
    .option("--query <text>", "Filter by original filename substring")
    .action(async (opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("list_my_assets", {
        limit: opts.limit,
        ...(opts.category ? { category: opts.category } : {}),
        ...(opts.query ? { query: opts.query } : {}),
      });
      emitResult(ctx, { ok: true, ...res }, (d) => {
        const items = (d.items || []) as Array<Record<string, unknown>>;
        if (items.length === 0) return "No uploaded assets found.";
        return items.map((a) => `[${a.type}] ${a.filename || a.asset_id} -> ${a.url}`).join("\n");
      });
    });

  assetsCmd
    .command("generations")
    .description("List recent finished AI generations")
    .option("--limit <n>", "Max items (1-50)", (v) => Number(v), 12)
    .option("--type <media_type>", "Filter: image | video | audio")
    .option("--query <text>", "Filter by prompt substring")
    .action(async (opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("list_my_generations", {
        limit: opts.limit,
        ...(opts.type ? { media_type: opts.type } : {}),
        ...(opts.query ? { query: opts.query } : {}),
      });
      emitResult(ctx, { ok: true, ...res }, (d) => {
        const items = (d.items || []) as Array<Record<string, unknown>>;
        if (items.length === 0) return "No generations found.";
        return items.map((g) => `[${g.type}] ${g.generation_id} (${g.model}) -> ${g.url}`).join("\n");
      });
    });
}
