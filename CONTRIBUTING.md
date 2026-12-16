# Contributing to FlowWall CLI

Thank you for helping improve `@flowwall/cli`!

## Local Development

Requires **Node.js 20+**.

```bash
npm install
npm run typecheck
npm run build
npm test
npm run validate
```

## Guidelines

- Keep runtime dependencies minimal and cross-platform (no native C++ addons).
- All user progress and warnings belong on `stderr`; `stdout` must stay valid JSON when `--json` is passed.
- Never hardcode model credit prices or billing formulas—always query live server estimates via `estimate_run_cost` / `estimate_template_cost`.
- Never commit secrets, real `fwk_` / `fwa_` / `fwr_` tokens, or local `batch-manifest.json` files.
- Ensure `npm run validate` and `npm test` pass cleanly before opening a pull request.
