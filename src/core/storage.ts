import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { withFileLock } from "./lock.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_BASE_URL = "https://www.flowwall.ai";
export const DEFAULT_PROFILE = "default";

export type AuthMode = "oauth" | "api_key";

export interface ProfileCredentials {
  mode: AuthMode;
  baseUrl: string;
  updatedAt: string;
  // API Key mode
  apiKey?: string;
  // OAuth mode
  clientId?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  scope?: string;
}

export interface CredentialsStoreFile {
  version: 1;
  activeProfile: string;
  profiles: Record<string, ProfileCredentials>;
}

export interface StorageResolution {
  backend: "dpapi" | "keychain" | "secret-tool" | "file";
  dir: string;
  filePath: string;
}

export function getConfigDir(): string {
  const override = process.env.FLOWWALL_CONFIG_DIR?.trim();
  if (override) return path.resolve(override);
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "flowwall");
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "flowwall");
}

function emptyStore(): CredentialsStoreFile {
  return {
    version: 1,
    activeProfile: DEFAULT_PROFILE,
    profiles: {},
  };
}

function normalizeStore(raw: unknown): CredentialsStoreFile {
  if (!raw || typeof raw !== "object") return emptyStore();
  const obj = raw as Partial<CredentialsStoreFile>;
  const profiles: Record<string, ProfileCredentials> = {};
  if (obj.profiles && typeof obj.profiles === "object") {
    for (const [k, v] of Object.entries(obj.profiles)) {
      if (v && typeof v === "object" && (v.mode === "oauth" || v.mode === "api_key")) {
        profiles[k] = v;
      }
    }
  }
  return {
    version: 1,
    activeProfile: typeof obj.activeProfile === "string" && obj.activeProfile ? obj.activeProfile : DEFAULT_PROFILE,
    profiles,
  };
}

async function dpapiProtect(plaintext: string): Promise<string> {
  const b64 = Buffer.from(plaintext, "utf8").toString("base64");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    `$raw = [Convert]::FromBase64String($env:FLOWWALL_DPAPI_IN)`,
    "$enc = [System.Security.Cryptography.ProtectedData]::Protect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Convert]::ToBase64String($enc)",
  ].join("; ");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, FLOWWALL_DPAPI_IN: b64 },
      timeout: 8000,
    },
  );
  const out = stdout.trim();
  if (!out) throw new Error("Empty DPAPI output");
  return out;
}

async function dpapiUnprotect(ciphertextB64: string): Promise<string> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$enc = [Convert]::FromBase64String($env:FLOWWALL_DPAPI_IN)",
    "$raw = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[System.Text.Encoding]::UTF8.GetString($raw)",
  ].join("; ");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, FLOWWALL_DPAPI_IN: ciphertextB64.trim() },
      timeout: 8000,
    },
  );
  return stdout;
}

const KEYCHAIN_SERVICE = "ai.flowwall.cli";
const KEYCHAIN_ACCOUNT = "credentials";

async function macKeychainRead(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"],
      { timeout: 5000 },
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function macKeychainWrite(jsonStr: string): Promise<void> {
  await execFileAsync(
    "/usr/bin/security",
    ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w", jsonStr],
    { timeout: 5000 },
  );
}

async function linuxSecretRead(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "secret-tool",
      ["lookup", "service", KEYCHAIN_SERVICE, "account", KEYCHAIN_ACCOUNT],
      { timeout: 4000 },
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function linuxSecretWrite(jsonStr: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = execFile(
      "secret-tool",
      ["store", "--label", "FlowWall CLI Credentials", "service", KEYCHAIN_SERVICE, "account", KEYCHAIN_ACCOUNT],
      { timeout: 4000 },
      (err) => (err ? reject(err) : resolve()),
    );
    child.stdin?.write(jsonStr);
    child.stdin?.end();
  });
}

async function writeSecureJsonFile(filePath: string, data: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tmpPath, data, { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmpPath, filePath);
  if (process.platform !== "win32") {
    await fs.chmod(filePath, 0o600).catch(() => undefined);
  }
}

function hasLinuxSecretTool(): boolean {
  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir && existsSync(path.join(dir, "secret-tool"))) {
      return true;
    }
  }
  return false;
}

export function resolveStoragePaths(): StorageResolution {
  const dir = getConfigDir();
  const forced = process.env.FLOWWALL_STORAGE_BACKEND?.trim().toLowerCase();
  if (forced === "file") {
    return { backend: "file", dir, filePath: path.join(dir, "credentials.json") };
  }
  if (process.platform === "win32") {
    return { backend: "dpapi", dir, filePath: path.join(dir, "credentials.dpapi") };
  }
  if (process.platform === "darwin") {
    return { backend: "keychain", dir, filePath: path.join(dir, "credentials.json") };
  }
  if (process.platform === "linux" && hasLinuxSecretTool() && (process.env.DBUS_SESSION_BUS_ADDRESS || process.env.DISPLAY)) {
    return { backend: "secret-tool", dir, filePath: path.join(dir, "credentials.json") };
  }
  return { backend: "file", dir, filePath: path.join(dir, "credentials.json") };
}

export async function readCredentialsStore(): Promise<CredentialsStoreFile> {
  const { backend, dir, filePath } = resolveStoragePaths();
  const fallbackJsonPath = path.join(dir, "credentials.json");

  if (backend === "dpapi") {
    try {
      const enc = await fs.readFile(filePath, "utf8");
      const plain = await dpapiUnprotect(enc);
      return normalizeStore(JSON.parse(plain));
    } catch {
      // Fall back to plain file if DPAPI store doesn't exist or headless session lacked DPAPI.
    }
  } else if (backend === "keychain") {
    const secret = await macKeychainRead();
    if (secret) {
      try {
        return normalizeStore(JSON.parse(secret));
      } catch {
        // fallback below
      }
    }
  } else if (backend === "secret-tool") {
    const secret = await linuxSecretRead();
    if (secret) {
      try {
        return normalizeStore(JSON.parse(secret));
      } catch {
        // fallback below
      }
    }
  }

  try {
    const raw = await fs.readFile(fallbackJsonPath, "utf8");
    return normalizeStore(JSON.parse(raw));
  } catch {
    return emptyStore();
  }
}

export async function writeCredentialsStore(store: CredentialsStoreFile): Promise<StorageResolution> {
  const res = resolveStoragePaths();
  const serialized = JSON.stringify(store, null, 2);
  const fallbackJsonPath = path.join(res.dir, "credentials.json");

  if (res.backend === "dpapi") {
    try {
      const protectedB64 = await dpapiProtect(serialized);
      await writeSecureJsonFile(res.filePath, protectedB64);
      // Remove legacy plaintext file if migration succeeded
      await fs.unlink(fallbackJsonPath).catch(() => undefined);
      return res;
    } catch {
      await writeSecureJsonFile(fallbackJsonPath, serialized);
      return { backend: "file", dir: res.dir, filePath: fallbackJsonPath };
    }
  }

  if (res.backend === "keychain") {
    try {
      await macKeychainWrite(serialized);
      // Also write non-secret profile metadata? No, keep everything inside Keychain.
      await fs.unlink(fallbackJsonPath).catch(() => undefined);
      return res;
    } catch {
      await writeSecureJsonFile(fallbackJsonPath, serialized);
      return { backend: "file", dir: res.dir, filePath: fallbackJsonPath };
    }
  }

  if (res.backend === "secret-tool") {
    try {
      await linuxSecretWrite(serialized);
      await fs.unlink(fallbackJsonPath).catch(() => undefined);
      return res;
    } catch {
      await writeSecureJsonFile(fallbackJsonPath, serialized);
      return { backend: "file", dir: res.dir, filePath: fallbackJsonPath };
    }
  }

  await writeSecureJsonFile(fallbackJsonPath, serialized);
  return { backend: "file", dir: res.dir, filePath: fallbackJsonPath };
}

export function getCredentialsLockPath(): string {
  return path.join(getConfigDir(), "credentials.lock");
}

export async function updateCredentialsStoreLocked(
  updater: (store: CredentialsStoreFile) => Promise<CredentialsStoreFile> | CredentialsStoreFile,
): Promise<{ store: CredentialsStoreFile; storage: StorageResolution }> {
  return withFileLock(getCredentialsLockPath(), async () => {
    const current = await readCredentialsStore();
    const next = await updater(current);
    const storage = await writeCredentialsStore(next);
    return { store: next, storage };
  });
}

export function normalizeBaseUrl(raw?: string): string {
  const candidate = (raw || process.env.FLOWWALL_BASE_URL || DEFAULT_BASE_URL).trim();
  return candidate.replace(/\/+$/, "") || DEFAULT_BASE_URL;
}

export function resolveProfileName(explicitProfile?: string, store?: CredentialsStoreFile): string {
  const fromArg = explicitProfile?.trim();
  if (fromArg) return fromArg;
  const fromEnv = process.env.FLOWWALL_PROFILE?.trim();
  if (fromEnv) return fromEnv;
  if (store?.activeProfile) return store.activeProfile;
  return DEFAULT_PROFILE;
}
