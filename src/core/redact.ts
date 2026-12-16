const TOKEN_PATTERN = /\b(fw[kacrs]_)([A-Za-z0-9_-]{8,})/g;
const BEARER_PATTERN = /(Authorization:\s*Bearer\s+)([^\s"']+)/gi;
const RAW_BEARER_PATTERN = /\b(Bearer\s+)(fw[kacrs]_[A-Za-z0-9_-]{6,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/gi;
const UPLOAD_TICKET_PATTERN = /(\/api\/mcp-upload\/)([A-Za-z0-9_=-]{8,})/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

const SENSITIVE_KEYS = new Set([
  "access_token",
  "refresh_token",
  "api_key",
  "apikey",
  "client_secret",
  "authorization",
  "token",
  "secret",
  "ticket",
]);

export function redactText(input: string): string {
  if (!input) return input;
  return input
    .replace(BEARER_PATTERN, "$1[REDACTED]")
    .replace(RAW_BEARER_PATTERN, "$1[REDACTED]")
    .replace(TOKEN_PATTERN, "$1[REDACTED]")
    .replace(UPLOAD_TICKET_PATTERN, "$1[REDACTED]")
    .replace(JWT_PATTERN, "[REDACTED_JWT]");
}

export function redactValue<T>(value: T): T {
  if (typeof value === "string") {
    return redactText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item)) as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.has(k.toLowerCase()) && typeof v === "string" && v.length > 0) {
        const prefixMatch = /^(fw[kacrs]_)/.exec(v);
        out[k] = prefixMatch ? `${prefixMatch[1]}[REDACTED]` : "[REDACTED]";
      } else {
        out[k] = redactValue(v);
      }
    }
    return out as T;
  }
  return value;
}

export function maskSecretForDisplay(secret: string | null | undefined): string {
  if (!secret) return "";
  const prefixMatch = /^(fw[kacrs]_)/.exec(secret);
  const prefix = prefixMatch?.[1] ?? "";
  if (secret.length <= prefix.length + 4) {
    return `${prefix}****`;
  }
  return `${prefix}••••••${secret.slice(-4)}`;
}
