import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loginWithApiKey, loginWithOAuth, logoutProfile, resolveAuth } from "../src/core/oauth.js";
import { readCredentialsStore, writeCredentialsStore } from "../src/core/storage.js";

describe("OAuth PKCE idempotency, locked refresh, revoke & storage", () => {
  let tmpDir: string;
  let server: http.Server;
  let baseUrl: string;
  let tokenExchangeCalls = 0;
  let refreshCalls = 0;
  let revokeCalls = 0;
  let registeredRedirect = "";

  const prevConfigDir = process.env.FLOWWALL_CONFIG_DIR;
  const prevBackend = process.env.FLOWWALL_STORAGE_BACKEND;
  const prevApiKey = process.env.FLOWWALL_API_KEY;
  const prevToken = process.env.FLOWWALL_TOKEN;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "fw-cli-oauth-"));
    process.env.FLOWWALL_CONFIG_DIR = tmpDir;
    process.env.FLOWWALL_STORAGE_BACKEND = "file";
    delete process.env.FLOWWALL_API_KEY;
    delete process.env.FLOWWALL_TOKEN;
    tokenExchangeCalls = 0;
    refreshCalls = 0;
    revokeCalls = 0;
    registeredRedirect = "";

    server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/.well-known/oauth-authorization-server/api/mcp") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: baseUrl,
            authorization_endpoint: `${baseUrl}/api/mcp-auth/authorize`,
            token_endpoint: `${baseUrl}/api/mcp-auth/token`,
            registration_endpoint: `${baseUrl}/api/mcp-auth/register`,
            revocation_endpoint: `${baseUrl}/api/mcp-auth/revoke`,
          }),
        );
        return;
      }

      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const bodyStr = Buffer.concat(chunks).toString("utf8");

      if (reqUrl.pathname === "/api/mcp-auth/register" && req.method === "POST") {
        const body = JSON.parse(bodyStr);
        registeredRedirect = body.redirect_uris[0];
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ client_id: "cli_test_client_1" }));
        return;
      }

      if (reqUrl.pathname === "/api/mcp-auth/token" && req.method === "POST") {
        const form = new URLSearchParams(bodyStr);
        const grantType = form.get("grant_type");
        if (grantType === "authorization_code") {
          tokenExchangeCalls++;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: "fwa_initial_access_token_111",
              refresh_token: "fwr_initial_refresh_token_111",
              expires_in: 3600,
              token_type: "Bearer",
              scope: "mcp",
            }),
          );
          return;
        }
        if (grantType === "refresh_token") {
          refreshCalls++;
          await new Promise((r) => setTimeout(r, 40));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: `fwa_rotated_access_${refreshCalls}`,
              refresh_token: `fwr_rotated_refresh_${refreshCalls}`,
              expires_in: 3600,
              token_type: "Bearer",
              scope: "mcp",
            }),
          );
          return;
        }
      }

      if (reqUrl.pathname === "/api/mcp-auth/revoke" && req.method === "POST") {
        revokeCalls++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ revoked: true }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
    if (prevConfigDir === undefined) delete process.env.FLOWWALL_CONFIG_DIR;
    else process.env.FLOWWALL_CONFIG_DIR = prevConfigDir;
    if (prevBackend === undefined) delete process.env.FLOWWALL_STORAGE_BACKEND;
    else process.env.FLOWWALL_STORAGE_BACKEND = prevBackend;
    if (prevApiKey === undefined) delete process.env.FLOWWALL_API_KEY;
    else process.env.FLOWWALL_API_KEY = prevApiKey;
    if (prevToken === undefined) delete process.env.FLOWWALL_TOKEN;
    else process.env.FLOWWALL_TOKEN = prevToken;
  });

  it("handles duplicate loopback callbacks idempotently and exchanges auth code exactly once", async () => {
    let callbackResponses: number[] = [];

    const loginResult = await loginWithOAuth({
      baseUrl,
      noBrowser: true,
      timeoutMs: 10_000,
      onAuthorizeUrl: (authorizeUrl) => {
        const u = new URL(authorizeUrl);
        const state = u.searchParams.get("state")!;
        const redirectUri = u.searchParams.get("redirect_uri")!;
        expect(redirectUri).toBe(registeredRedirect);

        // Simulate simultaneous Image + fetch + fallback browser navigation
        const target = `${redirectUri}?code=fwc_test_code_1&state=${encodeURIComponent(state)}`;
        void Promise.all([fetch(target), fetch(target), fetch(target)]).then((resps) => {
          callbackResponses = resps.map((r) => r.status);
        });
      },
    });

    expect(loginResult.clientId).toBe("cli_test_client_1");
    expect(tokenExchangeCalls).toBe(1);
    expect(callbackResponses).toEqual([200, 200, 200]);

    const store = await readCredentialsStore();
    expect(store.profiles.default?.accessToken).toBe("fwa_initial_access_token_111");
    expect(store.profiles.default?.refreshToken).toBe("fwr_initial_refresh_token_111");
  });

  it("serializes concurrent refresh token rotation under file lock", async () => {
    await writeCredentialsStore({
      version: 1,
      activeProfile: "default",
      profiles: {
        default: {
          mode: "oauth",
          baseUrl,
          updatedAt: new Date().toISOString(),
          clientId: "cli_test_client_1",
          accessToken: "fwa_about_to_expire",
          refreshToken: "fwr_single_use_token",
          expiresAt: new Date(Date.now() + 30_000).toISOString(), // < 120s window
          scope: "mcp",
        },
      },
    });

    const results = await Promise.all([
      resolveAuth({ baseUrl }),
      resolveAuth({ baseUrl }),
      resolveAuth({ baseUrl }),
      resolveAuth({ baseUrl }),
    ]);

    expect(refreshCalls).toBe(1);
    for (const r of results) {
      expect(r.token).toBe("fwa_rotated_access_1");
    }

    const logout = await logoutProfile({ baseUrl });
    expect(logout.removed).toBe(true);
    expect(logout.remoteRevoked).toBe(true);
    expect(revokeCalls).toBe(1);
  });

  it("prioritizes FLOWWALL_API_KEY env var without writing to disk", async () => {
    process.env.FLOWWALL_API_KEY = "fwk_env_headless_123456";
    const resolved = await resolveAuth({ baseUrl });
    expect(resolved.mode).toBe("api_key");
    expect(resolved.fromEnv).toBe(true);
    expect(resolved.token).toBe("fwk_env_headless_123456");

    const store = await readCredentialsStore();
    expect(Object.keys(store.profiles)).toEqual([]);

    delete process.env.FLOWWALL_API_KEY;
    await loginWithApiKey({ apiKey: "fwk_saved_profile_123", baseUrl, profile: "ci" });
    const saved = await resolveAuth({ profile: "ci" });
    expect(saved.token).toBe("fwk_saved_profile_123");
    expect(saved.fromEnv).toBe(false);
  });
});
