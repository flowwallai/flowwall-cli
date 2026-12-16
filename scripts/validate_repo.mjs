#!/usr/bin/env node
/**
 * Offline repository validator & public sanitization gate for flowwallai/flowwall-cli.
 * Checks:
 *   1. SemVer parity across VERSION and package.json.
 *   2. Zero leaked internal identifiers, private IPs, personal handles, or hardcoded positive credit prices.
 *   3. All MCP tool invocations in src/ match the public 64-tool contract.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

const SEMVER_RE = /^\d+\.\d+\.\d+$/;

const BUILTIN_CONTRACT_TOOLS = new Set([
  "explore_flowwall",
  "list_node_kinds",
  "get_recipe",
  "list_skills",
  "get_skill",
  "get_node_kind_details",
  "list_tts_voices",
  "list_templates",
  "estimate_template_cost",
  "publish_template",
  "list_subjects",
  "get_credit_balance",
  "list_credit_transactions",
  "list_flows",
  "create_flow",
  "rename_flow",
  "delete_flow",
  "get_canvas",
  "inspect_nodes",
  "get_canvas_preview",
  "add_nodes",
  "update_nodes",
  "connect_nodes",
  "disconnect_nodes",
  "delete_nodes",
  "move_nodes",
  "arrange_canvas",
  "group_nodes",
  "ungroup_nodes",
  "run_nodes",
  "get_run_status",
  "generate_image",
  "generate_video",
  "get_generation_status",
  "list_my_generations",
  "estimate_run_cost",
  "upscale_image",
  "expand_image",
  "get_code_animation_guide",
  "write_animation_code",
  "patch_animation_code",
  "read_node_output",
  "set_composition_overlay",
  "get_edit_project",
  "apply_video_edit",
  "preview_video_edit",
  "chat_llm",
  "generate_speech",
  "generate_music",
  "get_export_status",
  "export_video",
  "list_subtitle_styles",
  "save_subtitle_style",
  "import_asset",
  "open_upload_panel",
  "request_asset_upload",
  "confirm_asset_upload",
  "list_my_assets",
  "list_my_voices",
  "design_elevenlabs_voice",
  "get_voice_design_status",
  "save_designed_voice",
  "clone_elevenlabs_voice",
  "delete_my_voice",
]);

const FORBIDDEN_RULES = [
  ["internal upstream prefix", /\b(?:inference_ai|xolotl|google_vertex)\b/i],
  ["internal repository path", /aigc_platform_website|E:\\\\?FlowWallProject|gitlab/i],
  ["non-org personal handle", /\bchengcczzjj\b/i],
  [
    "private IPv4 literal",
    /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.64\.\d{1,3}\.\d{1,3})\b/,
  ],
  ["hardcoded positive credit price", /\b[1-9]\d*\s*credits?\b/i],
];

const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".flowwall-tmp", "coverage"]);
const TEXT_EXTS = new Set([".ts", ".js", ".mjs", ".md", ".json", ".yml", ".yaml", ".rb", ".txt"]);

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walk(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

const errors = [];

// 1. Version parity
const versionFile = join(REPO_ROOT, "VERSION");
const pkgFile = join(REPO_ROOT, "package.json");
if (!existsSync(versionFile)) {
  errors.push("Missing VERSION file.");
} else {
  const ver = readFileSync(versionFile, "utf8").trim();
  if (!SEMVER_RE.test(ver)) {
    errors.push(`Invalid SemVer in VERSION: ${ver}`);
  }
  const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
  if (pkg.version !== ver) {
    errors.push(`package.json version (${pkg.version}) != VERSION (${ver})`);
  }
}

// 2. Contract load (prefer sibling flowwall-mcp manifest when present, plus builtin fallback)
let contractTools = BUILTIN_CONTRACT_TOOLS;
const siblingContract = resolve(REPO_ROOT, "../flowwall-mcp/manifests/mcp-contract.json");
if (existsSync(siblingContract)) {
  try {
    const parsed = JSON.parse(readFileSync(siblingContract, "utf8"));
    if (Array.isArray(parsed.tools) && parsed.tools.length > 0) {
      contractTools = new Set(parsed.tools);
    }
  } catch (err) {
    errors.push(`Failed parsing sibling mcp-contract.json: ${err.message}`);
  }
}

// 3. Sanitization & MCP tool name verification
const files = walk(REPO_ROOT);
for (const file of files) {
  const rel = relative(REPO_ROOT, file).replace(/\\/g, "/");
  if (rel === "scripts/validate_repo.mjs") continue;

  const ext = extname(file).toLowerCase();
  const base = file.split(/[\\/]/).pop();
  if (TEXT_EXTS.has(ext) || base === "VERSION" || base === "LICENSE" || base === ".gitignore") {
    const content = readFileSync(file, "utf8");
    // Allow "500 credits" ONLY inside README CLI example flags like "--max-credits 500" or unit tests
    for (const [label, pattern] of FORBIDDEN_RULES) {
      const match = content.match(pattern);
      if (match) {
        if (label === "hardcoded positive credit price" && rel.startsWith("tests/")) continue;
        errors.push(`${rel}: sanitization failure (${label}): ${match[0]}`);
      }
    }
  }

  if (rel.startsWith("src/") && ext === ".ts") {
    const src = readFileSync(file, "utf8");
    const callMatches = [
      ...src.matchAll(/\.callTool(?:Raw)?\(\s*["']([a-z0-9_]+)["']/g),
      ...src.matchAll(/callMcpWithRateLimitRetry\(\s*[A-Za-z0-9_]+\s*,\s*["']([a-z0-9_]+)["']/g),
    ];
    for (const m of callMatches) {
      const toolName = m[1];
      if (!contractTools.has(toolName)) {
        errors.push(`${rel}: unknown MCP tool '${toolName}' not in mcp-contract.json`);
      }
    }
  }
}

if (errors.length > 0) {
  console.error(`[FAIL] ${errors.length} issue(s) found:`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log(`[PASS] flowwall-cli validation: ALL PASSED (${contractTools.size} MCP contract tools verified)`);
