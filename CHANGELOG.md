# Changelog

All notable changes to `@flowwall/cli` are documented in this file.

## [0.1.2] - 2026-12-20

### Changed
- **Batch Pacing & Rate-Limit Resilience**: Wrapped batch `import_asset` and `add_nodes` loops in `callMcpWithRateLimitRetry` with automatic `retry_after` backoff, added inter-chunk pacing pauses (`--chunk-delay`, default `1800ms`) and gentle multi-row canvas placement spacing, and raised the default batch status polling interval to `8s` to reduce server load during large production runs.

## [0.1.1] - 2026-12-16

### Changed
- **GitHub-Native Distribution**: Switched release automation (`.github/workflows/release.yml`) from npmjs publishing to GitHub Releases tarballs (`flowwall-cli-<ver>.tgz`, `flowwall-cli.tgz`, and `SHA256SUMS.txt`), added a `prepare` build hook so `npm install -g github:flowwallai/flowwall-cli` works out of the box, and updated the Homebrew formula and README install instructions.

### Fixed
- **`canvas show --full`**: Passed `{ detail: "full" }` to `get_canvas` instead of `{ verbose: true }`.
- **Voice Design & Cloning**: Added required `--preview-text` (`--text` alias) to `voices design`, added `voices design-status` and `voices save`, and fixed `voices clone` to resolve local files / URLs / `asset_id` with `consent: true`.
- **Layer Split & Direct Upscale Guards**: Wired `gen layer-split --out` to download returned layer URLs and added `--dry-run` / `--max-credits` incompatibility errors plus confirmation gating on `gen upscale --direct`.
- **Skill Search & Relay Upload Matching**: Added `--query` filtering to `skills list`, and matched `confirm_asset_upload` responses by `staging_key` -> filename -> positional fallback.

## [0.1.0] - 2026-12-15

### Added
- **Authentication & Multi-Profile Storage**: OAuth 2.1 + PKCE loopback browser login (`flowwall auth login`), headless `--api-key` / `--api-key-stdin` / `FLOWWALL_API_KEY` support, cross-process file lock for refresh token rotation, remote OAuth revocation on logout, and OS credential store integration (Windows DPAPI, macOS Keychain, Linux Secret Service with `0600` fallback).
- **Flow Canvas & Template Automation**: Full lifecycle commands (`canvas list/create/show/inspect/preview/add/update/connect/arrange/estimate/run/status/download` and `template list/estimate/publish`).
- **Batch Production Engine**: `batch-manifest.json` (`schema_version: "1.0"`) compatibility across `init`, `validate`, `estimate`, `run`, `resume`, and `download` with unique asset caching, pilot gates, `--max-credits` caps, chunked `run_nodes(scope="selected")`, and write-ahead recovery.
- **Asset Bridge & Local Finishing**: `media probe`, non-destructive `media prep`, 10-file batched `upload` with `--auto-prep`, `upload url`, `upload relay`, and Track A local FFmpeg assembly (`flowwall finish`).
- **Creative Studio Loops**: 0-credit code animation (`anim guide/pull/push/patch`), atomic multi-track editing (`edit show/apply/overlay/preview`), `subtitle`, and browser-assisted `export --open`.
- **One-Shot Generation & Escape Hatch**: `gen image/video/upscale/layer-split/speech/music/status`, streaming `chat`, `voices`, and `mcp tools/call`.
