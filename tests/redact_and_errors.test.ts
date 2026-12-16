import { describe, expect, it } from "vitest";
import { CliError, assertPayloadOk, exitCodeForErrorCode, mapPayloadError } from "../src/core/errors.js";
import { EXIT_CODES } from "../src/core/exitCodes.js";
import { maskSecretForDisplay, redactText, redactValue } from "../src/core/redact.js";

describe("redact & error mapping", () => {
  it("redacts API keys, OAuth tokens, JWTs, bearer headers, and upload tickets", () => {
    const sample =
      "Authorization: Bearer fwk_superSecretKey123456 " +
      "access=fwa_abcdefgh12345678 refresh=fwr_xyz987654321 " +
      "url=https://www.flowwall.ai/api/mcp-upload/oneTimeTicket998877 " +
      "jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";

    const out = redactText(sample);
    expect(out).not.toContain("superSecretKey123456");
    expect(out).not.toContain("abcdefgh12345678");
    expect(out).not.toContain("xyz987654321");
    expect(out).not.toContain("oneTimeTicket998877");
    expect(out).not.toContain("dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U");
    expect(out).toContain("Bearer [REDACTED]");
    expect(out).toContain("/api/mcp-upload/[REDACTED]");
  });

  it("redacts nested sensitive object keys", () => {
    const obj = redactValue({
      ok: true,
      access_token: "fwa_1234567890abcdef",
      refresh_token: "fwr_abcdef1234567890",
      nested: {
        api_key: "fwk_9988776655443322",
        safe: "hello",
      },
    });
    expect(obj.access_token).toBe("fwa_[REDACTED]");
    expect(obj.refresh_token).toBe("fwr_[REDACTED]");
    expect(obj.nested.api_key).toBe("fwk_[REDACTED]");
    expect(obj.nested.safe).toBe("hello");
  });

  it("masks secrets for display without leaking body", () => {
    expect(maskSecretForDisplay("fwk_abcdefghijkl1234")).toBe("fwk_••••••1234");
    expect(maskSecretForDisplay("short")).toBe("••••••hort");
  });

  it("maps FlowWall error codes and HTTP statuses to deterministic exit codes", () => {
    expect(exitCodeForErrorCode("unauthorized", 401)).toBe(EXIT_CODES.AUTH);
    expect(exitCodeForErrorCode("insufficient_credits", 402)).toBe(EXIT_CODES.CREDITS_OR_PLAN);
    expect(exitCodeForErrorCode("premium_membership_required")).toBe(EXIT_CODES.CREDITS_OR_PLAN);
    expect(exitCodeForErrorCode("generation_concurrency_limit_reached", 429)).toBe(EXIT_CODES.RATE_LIMIT);
    expect(exitCodeForErrorCode("generation_backlog_high", 503)).toBe(EXIT_CODES.RATE_LIMIT);
    expect(exitCodeForErrorCode("blocked_by_content_review")).toBe(EXIT_CODES.TASK_FAILED);
    expect(exitCodeForErrorCode("prompt_text_node_required")).toBe(EXIT_CODES.USAGE);

    const err = mapPayloadError({
      ok: false,
      code: "generation_rate_limited",
      retry_after: 15,
      tell_the_user: "Too many requests",
    });
    expect(err).toBeInstanceOf(CliError);
    expect(err.exitCode).toBe(EXIT_CODES.RATE_LIMIT);
    expect(err.retryAfter).toBe(15);

    expect(() => assertPayloadOk({ ok: false, error: "bad", code: "insufficient_credits" })).toThrowError(CliError);
  });
});
