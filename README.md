<div align="center">
  <h1>FlowWall CLI (<code>@flowwall/cli</code>)</h1>
  <p><strong>Official terminal &amp; AI-agent CLI for FlowWall AI — Flow canvases, reusable templates, 0-credit code animation, multi-track video editing, DetailX 4K upscaling, and crash-safe batch production.</strong></p>

  <p>
    <a href="https://www.flowwall.ai/cli">Official CLI Docs</a> ·
    <a href="https://www.flowwall.ai/mcp">FlowWall MCP</a> ·
    <a href="https://github.com/flowwallai/flowwall-mcp">flowwall-mcp &amp; Skills</a> ·
    <a href="https://www.flowwall.ai/developers">Developer REST API</a> ·
    <a href="https://www.flowwall.ai/detailx/4k-video-upscaler">DetailX 4K</a>
  </p>
</div>

---

## Why FlowWall CLI?

Most AI media CLIs stop at single-shot image or video prompts. **FlowWall CLI (`flowwall` / `fw`)** controls the entire FlowWall production pipeline from your terminal or inside coding agents (Claude Code, Codex, Antigravity, Cursor, OpenClaw, Hermes):

- **Browser OAuth 2.1 or Headless API Key**: Run `flowwall auth login` to connect your web account with PKCE + OS credential storage (spending your normal wallet and eligible new-user free trials), or export `FLOWWALL_API_KEY=fwk_...` for CI and unattended scripts.
- **Full Flow Canvas & Template Control**: Create canvases, wire nodes, inspect revisions, run live `estimate_run_cost` gates (`--dry-run` / `--max-credits`), execute chunked pipelines, and download finished assets.
- **Native Batch Production (`batch-manifest.json`)**: 100% compatible with the `flowwall-batch-factory` schema—CSV ingestion, unique asset deduplication cache, pilot runs (`--pilot 1`), write-ahead `run_id` persistence, rate-limit backoff, and idempotent crash recovery (`flowwall batch resume`).
- **Local Asset Bridge (`media` + `upload`)**: Zero-config local `ffprobe`/`ffmpeg` inspection, non-destructive `.flowwall-tmp/` transcoding/trimming, 10-file auto-batching, and auth-free 200 MB relay uploads.
- **0-Credit Code Animation & Multi-Track Editing**: Pull full `svg_animation` programs (`anim pull`), push locally edited code through server-side V8 frame verification (`anim push`, `anim patch`), edit multi-track `composition` timelines (`edit apply`), and launch 0-credit browser exports (`export --open`) or unattended local FFmpeg assembly (`finish`).
- **DetailX 4K / 60fps & One-Shot Media**: Upscale videos to 4K 60fps (`gen upscale`), split image layers (`gen layer-split`), stream multimodal LLM completions (`chat --stream`), and generate images, videos, speech, and music.
- **Agent-First Ergonomics**: Structured `--json` output on `stdout`, human progress on `stderr`, deterministic exit codes (`0`–`7`), and a generic `flowwall mcp call <tool>` escape hatch for every live MCP tool.

---

## Installation

Requires **Node.js 20+** (distributed directly via GitHub — no npm registry account or token required).

```bash
# Install directly from GitHub (exposes both `flowwall` and `fw`)
npm install -g github:flowwallai/flowwall-cli

# Or install the prebuilt GitHub Release tarball (no local TypeScript build)
npm install -g https://github.com/flowwallai/flowwall-cli/releases/latest/download/flowwall-cli.tgz

# Or run directly without global install
npx --yes github:flowwallai/flowwall-cli --help
```

Pin a specific release tag anytime with `npm install -g github:flowwallai/flowwall-cli#v0.1.2` (verified checksums are published in `SHA256SUMS.txt` on every GitHub Release).

Optional local media tools: install `ffmpeg` and `ffprobe` on `PATH` for `flowwall media prep` and `flowwall finish`.

---

## Quickstart

### 1. Authenticate

```bash
# Interactive browser login (OAuth 2.1 + PKCE, uses your website account & trials)
flowwall auth login

# Headless / CI authentication with an fwk_ API key
flowwall auth login --api-key-stdin --non-interactive < ~/.flowwall-key
# Or via environment variable:
export FLOWWALL_API_KEY="fwk_your_key_here"

# Check active profile, credits, and trials
flowwall status --json
```

### 2. Upload Local Assets & Check Model Limits

```bash
# Probe video/image/audio specs locally
flowwall media probe ./product-shot.mov --json

# Upload local files or an entire folder (auto-preps oversized files if --auto-prep is set)
flowwall upload ./assets/ --for-model seedance_2_5 --auto-prep --json
```

### 3. Batch Production from CSV (`batch-manifest.json`)

```bash
# 1. Initialize manifest ledger from CSV
flowwall batch init skus.csv --out batch-manifest.json --id-col sku_id --mode template --template-id tpl_abc

# 2. Dry-run pilot estimation (0 credits)
flowwall batch run batch-manifest.json --pilot 1 --dry-run --json

# 3. Run Pilot-1, then scale full batch with budget guard & auto-download
flowwall batch run batch-manifest.json --pilot 1 --yes --out ./deliverables
flowwall batch run batch-manifest.json --chunk-size 5 --max-credits 500 --yes --out ./deliverables

# 4. Resume interrupted runs without duplicate charges
flowwall batch resume batch-manifest.json --out ./deliverables

# 5. Track A unattended local FFmpeg finishing
flowwall finish --manifest batch-manifest.json --bgm ./bgm.mp3 --subtitle ./captions.srt --out ./final.mp4
```

### 4. DetailX 4K Upscaling, Code Animation & Multi-Track Editing

```bash
# DetailX 4K 60fps upscale (auto-uploads local video; --dry-run estimates first)
flowwall gen upscale ./raw-clip.mp4 --resolution 4K --fps 60 --yes --out ./clip-4k.mp4

# 0-credit code animation loop
flowwall anim guide --style kinetic > kinetic-guide.md
flowwall anim pull <flow_id> <node_id> --out ./scene.js
flowwall anim push <flow_id> <node_id> ./scene.js --note "Tighter beat sync"

# Multi-track timeline edit & 0-credit browser export + download
flowwall edit show <flow_id> --json
flowwall edit apply <flow_id> <work_id> --expected-revision 3 --edit @patch.json
flowwall export <flow_id> <work_id> --open --out ./exported.mp4
```

### 5. One-Shot Multimodal Generation & Escape Hatch

```bash
flowwall gen image "Minimalist studio sneaker render" --aspect 1:1 --out ./sneaker.png --json
flowwall gen video "Slow dolly push through neon rain" --model seedance_2_5 --duration 5s --out ./shot.mp4
flowwall chat "Summarize this clip" --video ./shot.mp4 --stream
flowwall mcp tools --json
flowwall mcp call explore_flowwall --args '{}' --json
```

---

## Exit Codes (Agent & CI Contract)

| Code | Meaning |
| :---: | :--- |
| `0` | Success |
| `1` | Unexpected / general error |
| `2` | Invalid arguments, validation error, or missing confirmation (`--yes`) |
| `3` | Authentication missing, invalid, or expired (`flowwall auth login`) |
| `4` | Insufficient credits, `--max-credits` exceeded, or membership required |
| `5` | Rate limit, concurrency cap, or queue backlog (check `retry_after`) |
| `6` | Task, content review, asset validation, or upload failed |
| `7` | Polling timeout or manual browser export action required |

---

## Companion Repositories

- [`flowwallai/flowwall-mcp`](https://github.com/flowwallai/flowwall-mcp) — Official remote MCP manifests & 6 zero-dependency Agent Skills.
- [FlowWall CLI Landing Page](https://www.flowwall.ai/cli) — Interactive CLI reference & examples.
- [Developer Console](https://www.flowwall.ai/developers) — Manage scoped `fwk_` API keys, usage logs, and monthly quota.

## License

MIT — see [LICENSE](LICENSE).
