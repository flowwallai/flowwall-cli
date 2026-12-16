# Security Policy

## Supported Versions

Active fixes and security updates apply to the `0.x` line on `main`:

| Version | Supported |
| :--- | :--- |
| `0.1.x` (`main`) | Yes |

## Reporting a Vulnerability

Do **not** report security vulnerabilities, credential leaks, or exploit proofs-of-concept in public GitHub issues.

Instead, please report them privately via:

1. A private **GitHub Security Advisory** on `flowwallai/flowwall-cli`.
2. Email to `security@flowwall.ai`.

## Credential Storage & Transmission Hygiene

- **OS Credential Storage**: `flowwall auth login` protects saved tokens using Windows DPAPI (`CurrentUser`), macOS Keychain, or Linux Secret Service when available, falling back to `0600` user-only config files in restricted headless environments.
- **Environment Overrides**: `FLOWWALL_API_KEY` and `FLOWWALL_TOKEN` are read in memory and never persisted to disk.
- **Relay Uploads**: Pre-signed relay upload requests (`upload` / `upload relay`) use `credentials: "omit"` and strictly never transmit `Authorization` or `Cookie` headers to upload targets.
- **Automatic Redaction**: Logs, `--json` error payloads, and stack output automatically redact `fwk_*`, `fwa_*`, `fwr_*`, `fws_*`, `fwc_*`, JWTs, and `/api/mcp-upload/*` tickets.
