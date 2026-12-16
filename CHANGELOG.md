# Changelog

All notable changes to `@flowwall/cli` are documented in this file.

## [0.1.0] - 2026-12-15

### Added
- **Authentication & Multi-Profile Storage**: OAuth 2.1 + PKCE loopback browser login (`flowwall auth login`), headless `--api-key` / `--api-key-stdin` / `FLOWWALL_API_KEY` support, cross-process file lock for refresh token rotation, remote OAuth revocation on logout, and OS credential store integration (Windows DPAPI, macOS Keychain, Linux Secret Service with `0600` fallback).
- **Flow Canvas & Template Automation**: Full lifecycle commands (`canvas list/create/show/inspect/preview/add/update/connect/arrange/estimate/run/status/download` and `template list/estimate/publish`).
- **Batch Production Engine**: `batch-manifest.json` (`schema_version: "1.0"`) compatibility across `init`, `validate`, `estimate`, `run`, `resume`, and `download` with unique asset caching, pilot gates, `--max-credits` caps, chunked `run_nodes(scope="selected")`, and write-ahead recovery.
- **Asset Bridge & Local Finishing**: `media probe`, non-destructive `media prep`, 10-file batched `upload` with `--auto-prep`, `upload url`, `upload relay`, and Track A local FFmpeg assembly (`flowwall finish`).
- **Creative Studio Loops**: 0-credit code animation (`anim guide/pull/push/patch`), atomic multi-track editing (`edit show/apply/overlay/preview`), `subtitle`, and browser-assisted `export --open`.
- **One-Shot Generation & Escape Hatch**: `gen image/video/upscale/layer-split/speech/music/status`, streaming `chat`, `voices`, and `mcp tools/call`.
