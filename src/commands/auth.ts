import type { Command } from "commander";
import { CliError } from "../core/errors.js";
import { EXIT_CODES } from "../core/exitCodes.js";
import {
  loginWithApiKey,
  loginWithOAuth,
  logoutProfile,
  resolveAuth,
} from "../core/oauth.js";
import { emitResult, logInfo } from "../core/output.js";
import { maskSecretForDisplay } from "../core/redact.js";
import {
  normalizeBaseUrl,
  readCredentialsStore,
  resolveProfileName,
  resolveStoragePaths,
  updateCredentialsStoreLocked,
} from "../core/storage.js";
import { createMcpClient, createRestClient, getGlobalOptions, getOutputContext, readStdinText } from "./context.js";

async function runBalanceStatus(cmd: Command): Promise<void> {
  const ctx = getOutputContext(cmd);
  const mcp = createMcpClient(cmd);
  const rest = createRestClient(cmd);
  const auth = await mcp.getAuth();
  const bal = await mcp.callTool("get_credit_balance", {});
  let restAccount: Record<string, unknown> | undefined;
  if (auth.mode === "api_key") {
    try {
      restAccount = await rest.getAccount();
    } catch {
      // Optional enrichment
    }
  }
  const out = {
    ok: true,
    profile: auth.profile,
    auth_mode: auth.mode,
    base_url: auth.baseUrl,
    username: bal.username,
    credits: bal.credits,
    is_premium_member: bal.is_premium_member,
    free_trials: bal.free_trials,
    flows_url: bal.flows_url,
    ...(restAccount ? { monthly_quota: restAccount.monthly_quota, model_access: restAccount.model_access } : {}),
  };

  emitResult(ctx, out, (d) => {
    const lines = [
      `Account: ${d.username || "(unknown)"} (${d.auth_mode}, profile: ${d.profile})`,
      `Credits: ${d.credits} | Member: ${d.is_premium_member ? "Pro/Member" : "Free"}`,
    ];
    if (d.free_trials?.eligible) {
      lines.push(`Free trials remaining: ${d.free_trials.total_remaining}`);
    }
    if (d.monthly_quota?.monthlyCredits) {
      lines.push(
        `Monthly quota: ${d.monthly_quota.remainingCredits}/${d.monthly_quota.monthlyCredits} remaining`,
      );
    }
    lines.push(`Canvas: ${d.flows_url || `${d.base_url}/flows`}`);
    return lines.join("\n");
  });
}

export function registerAuthAndAccountCommands(program: Command): void {
  const authCmd = program
    .command("auth")
    .description("Authenticate with FlowWall via browser OAuth 2.1 or headless API keys");

  authCmd
    .command("login")
    .description("Sign in via browser OAuth 2.1 (default) or an fwk_ API key")
    .option("--api-key <key>", "Use a scoped FlowWall API key (fwk_...)")
    .option("--api-key-stdin", "Read API key from stdin (for CI/headless automation)")
    .option("--non-interactive", "Fail instead of launching an interactive browser")
    .option("--no-browser", "Print the OAuth URL without launching a browser")
    .option("--port <port>", "Bind local OAuth loopback callback to a specific port", (v) => Number(v))
    .option("--timeout <seconds>", "OAuth browser wait timeout in seconds", (v) => Number(v), 180)
    .action(async (opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const g = getGlobalOptions(cmd);

      let apiKey = opts.apiKey as string | undefined;
      if (opts.apiKeyStdin) {
        apiKey = (await readStdinText()).trim();
      }
      if (!apiKey && opts.nonInteractive && process.env.FLOWWALL_API_KEY) {
        apiKey = process.env.FLOWWALL_API_KEY.trim();
      }

      if (apiKey) {
        const res = await loginWithApiKey({
          apiKey,
          baseUrl: g.baseUrl,
          profile: g.profile,
        });
        const mcp = createMcpClient(cmd);
        const bal = await mcp.callTool("get_credit_balance", {});
        emitResult(
          ctx,
          {
            ok: true,
            mode: "api_key",
            profile: res.profile,
            base_url: res.baseUrl,
            storage: res.storageBackend,
            username: bal.username,
            credits: bal.credits,
          },
          (d) =>
            `Authenticated profile '${d.profile}' via API key (${d.storage}). User: ${d.username}, Credits: ${d.credits}`,
        );
        return;
      }

      if (opts.nonInteractive) {
        throw new CliError(
          "Non-interactive login requires --api-key, --api-key-stdin, or FLOWWALL_API_KEY.",
          { code: "non_interactive_auth_required", exitCode: EXIT_CODES.AUTH },
        );
      }

      const res = await loginWithOAuth({
        baseUrl: g.baseUrl,
        profile: g.profile,
        noBrowser: opts.browser === false,
        port: Number.isFinite(opts.port) ? opts.port : undefined,
        timeoutMs: Math.max(15, Number(opts.timeout || 180)) * 1000,
        onAuthorizeUrl: (url, opened) => {
          if (opened) {
            logInfo(ctx, "Opened browser for FlowWall OAuth authorization. Waiting for approval...");
          } else {
            logInfo(ctx, `Open this URL in your browser to authorize FlowWall CLI:\n${url}`);
          }
        },
      });

      const mcp = createMcpClient(cmd);
      const bal = await mcp.callTool("get_credit_balance", {});
      emitResult(
        ctx,
        {
          ok: true,
          mode: "oauth",
          profile: res.profile,
          base_url: res.baseUrl,
          client_id: res.clientId,
          expires_at: res.expiresAt,
          storage: res.storageBackend,
          username: bal.username,
          credits: bal.credits,
          is_premium_member: bal.is_premium_member,
        },
        (d) =>
          `Connected profile '${d.profile}' as ${d.username} (${d.credits} credits, stored in ${d.storage}).`,
      );
    });

  authCmd
    .command("status")
    .description("Show active authentication mode, profile, storage backend, and token status")
    .action(async (_opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const g = getGlobalOptions(cmd);
      const store = await readCredentialsStore();
      const storage = resolveStoragePaths();
      const profileName = resolveProfileName(g.profile, store);
      const envKey = process.env.FLOWWALL_API_KEY?.trim() || process.env.FLOWWALL_TOKEN?.trim();

      if (envKey) {
        emitResult(
          ctx,
          {
            ok: true,
            authenticated: true,
            source: "env",
            mode: envKey.startsWith("fwk_") ? "api_key" : "oauth",
            masked_token: maskSecretForDisplay(envKey),
            base_url: normalizeBaseUrl(g.baseUrl),
            storage_backend: storage.backend,
          },
          (d) => `Authenticated from environment (${d.mode}: ${d.masked_token}) -> ${d.base_url}`,
        );
        return;
      }

      const creds = store.profiles[profileName];
      if (!creds) {
        emitResult(
          ctx,
          {
            ok: true,
            authenticated: false,
            profile: profileName,
            base_url: normalizeBaseUrl(g.baseUrl),
            storage_backend: storage.backend,
          },
          (d) => `Not logged in (profile '${d.profile}'). Run 'flowwall auth login'.`,
        );
        return;
      }

      const resolved = await resolveAuth({ profile: g.profile, baseUrl: g.baseUrl }).catch(() => null);
      const payload = {
        ok: true,
        authenticated: Boolean(resolved),
        source: "store",
        profile: profileName,
        mode: creds.mode,
        base_url: creds.baseUrl,
        masked_token: maskSecretForDisplay(creds.apiKey || creds.accessToken),
        expires_at: creds.expiresAt || null,
        has_refresh_token: Boolean(creds.refreshToken),
        storage_backend: storage.backend,
      };
      emitResult(
        ctx,
        payload,
        (d) =>
          `Profile '${d.profile}' (${d.mode}, ${d.masked_token}) -> ${d.base_url} [storage: ${d.storage_backend}]`,
      );
    });

  authCmd
    .command("logout")
    .description("Revoke remote OAuth token (if applicable) and remove saved local credentials")
    .option("--no-revoke", "Skip remote OAuth revocation endpoint")
    .action(async (opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const g = getGlobalOptions(cmd);
      const res = await logoutProfile({
        profile: g.profile,
        baseUrl: g.baseUrl,
        revokeRemote: opts.revoke !== false,
      });
      emitResult(ctx, { ok: true, ...res }, (d) =>
        d.removed
          ? `Logged out profile '${d.profile}' (remote revoked: ${d.remoteRevoked}).`
          : `Profile '${d.profile}' had no saved credentials.`,
      );
    });

  const profilesCmd = authCmd.command("profiles").description("Manage named FlowWall CLI credential profiles");

  profilesCmd
    .command("list")
    .description("List saved profiles")
    .action(async (_opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const store = await readCredentialsStore();
      const items = Object.entries(store.profiles).map(([name, c]) => ({
        name,
        active: name === store.activeProfile,
        mode: c.mode,
        base_url: c.baseUrl,
        updated_at: c.updatedAt,
      }));
      emitResult(ctx, { ok: true, active_profile: store.activeProfile, profiles: items }, (d) =>
        d.profiles.length === 0
          ? "No saved profiles."
          : d.profiles
              .map((p: any) => `${p.active ? "*" : " "} ${p.name} (${p.mode}) -> ${p.base_url}`)
              .join("\n"),
      );
    });

  profilesCmd
    .command("use <name>")
    .description("Set the default active profile")
    .action(async (name: string, _opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      await updateCredentialsStoreLocked((store) => {
        if (!store.profiles[name]) {
          throw new CliError(`Profile '${name}' does not exist.`, {
            code: "profile_not_found",
            exitCode: EXIT_CODES.USAGE,
          });
        }
        return { ...store, activeProfile: name };
      });
      emitResult(ctx, { ok: true, active_profile: name }, () => `Active profile switched to '${name}'.`);
    });

  profilesCmd
    .command("remove <name>")
    .description("Delete a saved profile")
    .action(async (name: string, _opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const res = await logoutProfile({ profile: name, revokeRemote: true });
      emitResult(ctx, { ok: true, ...res }, () => `Removed profile '${name}'.`);
    });

  // Account & top-level status shortcuts
  const accountCmd = program.command("account").description("Check account credits, trials, quota, and transactions");

  accountCmd
    .command("balance")
    .description("Show credit balance, membership status, and free trials")
    .action(async (_opts, cmd: Command) => runBalanceStatus(cmd));

  accountCmd
    .command("transactions")
    .description("List recent credit transactions")
    .option("--limit <n>", "Maximum transactions to return", (v) => Number(v), 20)
    .action(async (opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const mcp = createMcpClient(cmd);
      const res = await mcp.callTool("list_credit_transactions", { limit: opts.limit });
      emitResult(ctx, { ok: true, ...res }, (d) => {
        const rows = (d.transactions || []) as Array<Record<string, unknown>>;
        if (rows.length === 0) return "No credit transactions found.";
        return rows
          .map(
            (r) =>
              `${r.time || ""}  ${Number(r.amount) >= 0 ? `+${r.amount}` : r.amount}  (bal: ${r.balance_after})  ${r.description || r.type}`,
          )
          .join("\n");
      });
    });

  accountCmd
    .command("quota")
    .description("Inspect detailed monthly subscription quota & API key model scope (requires fwk_ API key)")
    .action(async (_opts, cmd: Command) => {
      const ctx = getOutputContext(cmd);
      const rest = createRestClient(cmd);
      const res = await rest.getAccount();
      emitResult(ctx, { ok: true, ...res });
    });

  program
    .command("status")
    .description("Shortcut: inspect current account, credits, and free trial quotas")
    .action(async (_opts, cmd: Command) => runBalanceStatus(cmd));

  program
    .command("balance")
    .description("Shortcut: inspect current credit balance")
    .action(async (_opts, cmd: Command) => runBalanceStatus(cmd));
}
