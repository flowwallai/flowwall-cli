import { execFile } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { CliError } from "./errors.js";
import { EXIT_CODES } from "./exitCodes.js";
import { withFileLock } from "./lock.js";
import {
  DEFAULT_PROFILE,
  getCredentialsLockPath,
  normalizeBaseUrl,
  readCredentialsStore,
  resolveProfileName,
  updateCredentialsStoreLocked,
  type AuthMode,
  type ProfileCredentials,
} from "./storage.js";

const execFileAsync = promisify(execFile);

export interface OAuthMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  revocation_endpoint?: string;
}

export interface ResolvedAuth {
  token: string;
  mode: AuthMode;
  baseUrl: string;
  profile: string;
  fromEnv: boolean;
  clientId?: string;
}

function base64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function generatePkcePair(): { verifier: string; challenge: string; state: string } {
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(crypto.createHash("sha256").update(verifier, "ascii").digest());
  const state = base64Url(crypto.randomBytes(24));
  return { verifier, challenge, state };
}

export async function openBrowserUrl(url: string): Promise<boolean> {
  try {
    if (process.platform === "win32") {
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-WindowStyle", "Hidden", "-Command", "Start-Process -FilePath $env:FW_OPEN_URL"],
        {
          env: { ...process.env, FW_OPEN_URL: url },
          timeout: 8000,
        },
      );
      return true;
    }
    if (process.platform === "darwin") {
      await execFileAsync("open", [url], { timeout: 5000 });
      return true;
    }
    await execFileAsync("xdg-open", [url], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export async function discoverOAuthMetadata(baseUrl: string): Promise<OAuthMetadata> {
  const cleanBase = normalizeBaseUrl(baseUrl);
  const candidates = [
    `${cleanBase}/.well-known/oauth-authorization-server/api/mcp`,
    `${cleanBase}/.well-known/oauth-authorization-server`,
  ];

  for (const url of candidates) {
    try {
      const resp = await fetch(url, {
        headers: { Accept: "application/json", "User-Agent": "flowwall-cli" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!resp.ok) continue;
      const data = (await resp.json()) as Partial<OAuthMetadata>;
      if (data.authorization_endpoint && data.token_endpoint && data.registration_endpoint) {
        return {
          issuer: data.issuer || cleanBase,
          authorization_endpoint: data.authorization_endpoint,
          token_endpoint: data.token_endpoint,
          registration_endpoint: data.registration_endpoint,
          revocation_endpoint: data.revocation_endpoint || `${cleanBase}/api/mcp-auth/revoke`,
        };
      }
    } catch {
      // try next discovery path
    }
  }

  return {
    issuer: cleanBase,
    authorization_endpoint: `${cleanBase}/api/mcp-auth/authorize`,
    token_endpoint: `${cleanBase}/api/mcp-auth/token`,
    registration_endpoint: `${cleanBase}/api/mcp-auth/register`,
    revocation_endpoint: `${cleanBase}/api/mcp-auth/revoke`,
  };
}

export async function registerOAuthClient(
  registrationEndpoint: string,
  redirectUri: string,
  clientName = "FlowWall CLI",
): Promise<string> {
  const resp = await fetch(registrationEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "flowwall-cli",
    },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "mcp",
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const bodyText = await resp.text();
  let payload: Record<string, unknown> = {};
  try {
    payload = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
  } catch {
    payload = {};
  }
  if (!resp.ok || typeof payload.client_id !== "string" || !payload.client_id) {
    throw new CliError(
      String(payload.error_description || payload.detail || `OAuth client registration failed (HTTP ${resp.status})`),
      { code: String(payload.error || "oauth_registration_failed"), exitCode: EXIT_CODES.AUTH },
    );
  }
  return payload.client_id;
}

interface TokenEndpointResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
}

async function postTokenEndpoint(tokenEndpoint: string, form: Record<string, string>): Promise<TokenEndpointResponse> {
  const params = new URLSearchParams(form);
  const resp = await fetch(tokenEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "User-Agent": "flowwall-cli",
    },
    body: params.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await resp.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = {};
  }
  if (!resp.ok || typeof parsed.access_token !== "string") {
    const errCode = String(parsed.error || "token_exchange_failed");
    const errDesc = String(parsed.error_description || parsed.detail || `Token request failed (HTTP ${resp.status})`);
    throw new CliError(errDesc, {
      code: errCode,
      exitCode: EXIT_CODES.AUTH,
      hint: "Run 'flowwall auth login' to authenticate again.",
    });
  }
  return parsed as unknown as TokenEndpointResponse;
}

const CALLBACK_SUCCESS_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>FlowWall CLI Connected</title></head>
<body style="font-family:system-ui,-apple-system,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;background:#f8fafc;color:#0f172a;margin:0;">
  <div style="background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px 32px;max-width:420px;text-align:center;box-shadow:0 12px 32px rgba(15,23,42,.08)">
    <h1 style="margin:0 0 8px;font-size:20px;">FlowWall CLI Connected</h1>
    <p style="margin:0;color:#475569;font-size:14px;line-height:1.6;">Authentication succeeded. You may close this tab and return to your terminal.</p>
  </div>
</body>
</html>`;

export interface LoginOAuthOptions {
  baseUrl?: string;
  profile?: string;
  noBrowser?: boolean;
  timeoutMs?: number;
  port?: number;
  onAuthorizeUrl?: (url: string, openedBrowser: boolean) => void;
}

export async function loginWithOAuth(options: LoginOAuthOptions = {}): Promise<{
  profile: string;
  baseUrl: string;
  clientId: string;
  expiresAt: string;
  storageBackend: string;
  authorizeUrl: string;
}> {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const profileName = options.profile?.trim() || process.env.FLOWWALL_PROFILE?.trim() || DEFAULT_PROFILE;
  const timeoutMs = options.timeoutMs ?? 180_000;
  const { verifier, challenge, state } = generatePkcePair();
  const metadata = await discoverOAuthMetadata(baseUrl);

  let server: http.Server | null = null;
  let redirectUri = "";
  let clientId = "";

  // Deduplicate simultaneous callbacks from Image + fetch + fallback navigation.
  let settledExchange: Promise<TokenEndpointResponse> | null = null;
  let resolveFlow!: (tok: TokenEndpointResponse) => void;
  let rejectFlow!: (err: unknown) => void;
  const flowPromise = new Promise<TokenEndpointResponse>((resolve, reject) => {
    resolveFlow = resolve;
    rejectFlow = reject;
  });

  server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/callback") {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    const errParam = reqUrl.searchParams.get("error");
    const reqState = reqUrl.searchParams.get("state");
    const code = reqUrl.searchParams.get("code");

    if (errParam) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<html><body><h1>Authorization denied</h1><p>${errParam}</p></body></html>`);
      rejectFlow(
        new CliError(`Authorization cancelled or denied (${errParam}).`, {
          code: errParam,
          exitCode: EXIT_CODES.AUTH,
        }),
      );
      return;
    }

    if (!code || reqState !== state) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Invalid state or missing code.");
      return;
    }

    if (!settledExchange) {
      settledExchange = postTokenEndpoint(metadata.token_endpoint, {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        client_id: clientId,
      });
      settledExchange.then(resolveFlow, rejectFlow);
    }

    settledExchange
      .then(() => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(CALLBACK_SUCCESS_HTML);
      })
      .catch(() => {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Token exchange failed.");
      });
  });

  await new Promise<void>((resolve, reject) => {
    server!.once("error", reject);
    server!.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo;
  redirectUri = `http://127.0.0.1:${addr.port}/callback`;

  const timer = setTimeout(() => {
    rejectFlow(
      new CliError("Timed out waiting for browser OAuth authorization.", {
        code: "oauth_timeout",
        exitCode: EXIT_CODES.TIMEOUT_OR_MANUAL,
        hint: "Complete authorization in the browser, or pass --api-key for headless login.",
      }),
    );
  }, timeoutMs);

  try {
    clientId = await registerOAuthClient(metadata.registration_endpoint, redirectUri, "FlowWall CLI");
    const authUrl = new URL(metadata.authorization_endpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("scope", "mcp");
    authUrl.searchParams.set("resource", `${baseUrl}/api/mcp`);

    const authorizeUrl = authUrl.toString();
    const opened = options.noBrowser ? false : await openBrowserUrl(authorizeUrl);
    options.onAuthorizeUrl?.(authorizeUrl, opened);

    const tokens = await flowPromise;
    // Allow concurrent browser probe/navigation requests a brief beat to receive 200 OK before closing socket.
    await new Promise((r) => setTimeout(r, 250));

    const expiresIn = typeof tokens.expires_in === "number" && tokens.expires_in > 0 ? tokens.expires_in : 3600;
    const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    const creds: ProfileCredentials = {
      mode: "oauth",
      baseUrl,
      updatedAt: new Date().toISOString(),
      clientId,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt,
      scope: tokens.scope || "mcp",
    };

    const { storage } = await updateCredentialsStoreLocked((store) => ({
      ...store,
      activeProfile: profileName,
      profiles: {
        ...store.profiles,
        [profileName]: creds,
      },
    }));

    return {
      profile: profileName,
      baseUrl,
      clientId,
      expiresAt,
      storageBackend: storage.backend,
      authorizeUrl,
    };
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

export async function loginWithApiKey(options: {
  apiKey: string;
  baseUrl?: string;
  profile?: string;
}): Promise<{ profile: string; baseUrl: string; storageBackend: string }> {
  const trimmed = options.apiKey.trim();
  if (!trimmed.startsWith("fwk_")) {
    throw new CliError("API key must start with 'fwk_'.", {
      code: "invalid_api_key_format",
      exitCode: EXIT_CODES.USAGE,
      hint: "Create an API key on https://www.flowwall.ai/developers or run 'flowwall auth login' without --api-key for browser OAuth.",
    });
  }
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const profileName = options.profile?.trim() || process.env.FLOWWALL_PROFILE?.trim() || DEFAULT_PROFILE;

  const creds: ProfileCredentials = {
    mode: "api_key",
    baseUrl,
    updatedAt: new Date().toISOString(),
    apiKey: trimmed,
  };
  const { storage } = await updateCredentialsStoreLocked((store) => ({
    ...store,
    activeProfile: profileName,
    profiles: {
      ...store.profiles,
      [profileName]: creds,
    },
  }));
  return { profile: profileName, baseUrl, storageBackend: storage.backend };
}

export async function resolveAuth(options: {
  profile?: string;
  baseUrl?: string;
  forceRefresh?: boolean;
} = {}): Promise<ResolvedAuth> {
  const envApiKey = process.env.FLOWWALL_API_KEY?.trim();
  const envToken = process.env.FLOWWALL_TOKEN?.trim();
  if (envApiKey || envToken) {
    const token = envApiKey || envToken!;
    return {
      token,
      mode: token.startsWith("fwk_") ? "api_key" : "oauth",
      baseUrl: normalizeBaseUrl(options.baseUrl),
      profile: options.profile?.trim() || "env",
      fromEnv: true,
    };
  }

  const store = await readCredentialsStore();
  const profileName = resolveProfileName(options.profile, store);
  const creds = store.profiles[profileName];
  if (!creds) {
    throw new CliError(`Not authenticated (profile '${profileName}' has no saved credentials).`, {
      code: "auth_required",
      exitCode: EXIT_CODES.AUTH,
      hint: "Run 'flowwall auth login' to sign in via browser, or set FLOWWALL_API_KEY.",
    });
  }

  const baseUrl = options.baseUrl ? normalizeBaseUrl(options.baseUrl) : normalizeBaseUrl(creds.baseUrl);
  if (creds.mode === "api_key") {
    if (!creds.apiKey) {
      throw new CliError(`Profile '${profileName}' is missing an API key.`, {
        code: "auth_required",
        exitCode: EXIT_CODES.AUTH,
      });
    }
    return {
      token: creds.apiKey,
      mode: "api_key",
      baseUrl,
      profile: profileName,
      fromEnv: false,
    };
  }

  const expMs = creds.expiresAt ? Date.parse(creds.expiresAt) : NaN;
  const needsRefresh =
    options.forceRefresh === true ||
    !creds.accessToken ||
    (Number.isFinite(expMs) && expMs - Date.now() < 120_000);

  if (!needsRefresh && creds.accessToken) {
    return {
      token: creds.accessToken,
      mode: "oauth",
      baseUrl,
      profile: profileName,
      fromEnv: false,
      clientId: creds.clientId,
    };
  }

  if (!creds.refreshToken || !creds.clientId) {
    throw new CliError("OAuth session expired and cannot be refreshed automatically.", {
      code: "invalid_grant",
      exitCode: EXIT_CODES.AUTH,
      hint: "Run 'flowwall auth login' to sign in again.",
    });
  }

  const staleAccessToken = creds.accessToken;
  const refreshed = await withFileLock(getCredentialsLockPath(), async () => {
    const latestStore = await readCredentialsStore();
    const latest = latestStore.profiles[profileName];
    if (
      latest &&
      latest.mode === "oauth" &&
      latest.accessToken &&
      latest.accessToken !== staleAccessToken &&
      latest.expiresAt &&
      Date.parse(latest.expiresAt) - Date.now() > 120_000
    ) {
      return latest;
    }

    const activeCreds = latest && latest.mode === "oauth" ? latest : creds;
    if (!activeCreds.refreshToken || !activeCreds.clientId) {
      throw new CliError("OAuth session missing refresh_token.", {
        code: "invalid_grant",
        exitCode: EXIT_CODES.AUTH,
      });
    }

    const meta = await discoverOAuthMetadata(baseUrl);
    const tokenResp = await postTokenEndpoint(meta.token_endpoint, {
      grant_type: "refresh_token",
      refresh_token: activeCreds.refreshToken,
      client_id: activeCreds.clientId,
    });
    const expiresIn =
      typeof tokenResp.expires_in === "number" && tokenResp.expires_in > 0 ? tokenResp.expires_in : 3600;
    const updated: ProfileCredentials = {
      ...activeCreds,
      baseUrl,
      updatedAt: new Date().toISOString(),
      accessToken: tokenResp.access_token,
      refreshToken: tokenResp.refresh_token || activeCreds.refreshToken,
      expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
      scope: tokenResp.scope || activeCreds.scope || "mcp",
    };

    const nextStore = {
      ...latestStore,
      profiles: {
        ...latestStore.profiles,
        [profileName]: updated,
      },
    };
    const { writeCredentialsStore } = await import("./storage.js");
    await writeCredentialsStore(nextStore);
    return updated;
  });

  return {
    token: refreshed.accessToken!,
    mode: "oauth",
    baseUrl,
    profile: profileName,
    fromEnv: false,
    clientId: refreshed.clientId,
  };
}

export async function logoutProfile(options: {
  profile?: string;
  baseUrl?: string;
  revokeRemote?: boolean;
} = {}): Promise<{ profile: string; removed: boolean; remoteRevoked: boolean }> {
  const store = await readCredentialsStore();
  const profileName = resolveProfileName(options.profile, store);
  const existing = store.profiles[profileName];
  if (!existing) {
    return { profile: profileName, removed: false, remoteRevoked: false };
  }

  let remoteRevoked = false;
  if (options.revokeRemote !== false && existing.mode === "oauth") {
    const baseUrl = options.baseUrl ? normalizeBaseUrl(options.baseUrl) : normalizeBaseUrl(existing.baseUrl);
    try {
      const meta = await discoverOAuthMetadata(baseUrl);
      const revokeUrl = meta.revocation_endpoint || `${baseUrl}/api/mcp-auth/revoke`;
      const tokenToRevoke = existing.refreshToken || existing.accessToken;
      if (tokenToRevoke) {
        const resp = await fetch(revokeUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": "flowwall-cli",
          },
          body: new URLSearchParams({
            token: tokenToRevoke,
            ...(existing.clientId ? { client_id: existing.clientId } : {}),
          }).toString(),
          signal: AbortSignal.timeout(8_000),
        });
        remoteRevoked = resp.ok;
      }
    } catch {
      remoteRevoked = false;
    }
  }

  await updateCredentialsStoreLocked((current) => {
    const nextProfiles = { ...current.profiles };
    delete nextProfiles[profileName];
    const remaining = Object.keys(nextProfiles);
    return {
      ...current,
      activeProfile:
        current.activeProfile === profileName ? remaining[0] || DEFAULT_PROFILE : current.activeProfile,
      profiles: nextProfiles,
    };
  });

  return { profile: profileName, removed: true, remoteRevoked };
}
