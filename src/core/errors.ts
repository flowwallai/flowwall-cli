import { EXIT_CODES, type ExitCode } from "./exitCodes.js";
import { redactText, redactValue } from "./redact.js";

export interface CliErrorOptions {
  code?: string;
  exitCode?: ExitCode;
  hint?: string;
  retryAfter?: number;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class CliError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;
  readonly hint?: string;
  readonly retryAfter?: number;
  readonly details?: Record<string, unknown>;

  constructor(message: string, options: CliErrorOptions = {}) {
    super(redactText(message), options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "CliError";
    this.code = options.code || "cli_error";
    this.exitCode = options.exitCode ?? EXIT_CODES.GENERAL;
    this.hint = options.hint ? redactText(options.hint) : undefined;
    this.retryAfter = options.retryAfter;
    this.details = options.details ? redactValue(options.details) : undefined;
  }

  toJson(): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      ok: false,
      error: this.message,
      code: this.code,
      exit_code: this.exitCode,
    };
    if (this.retryAfter !== undefined) payload.retry_after = this.retryAfter;
    if (this.hint) payload.hint = this.hint;
    if (this.details) payload.details = this.details;
    return payload;
  }
}

const AUTH_CODES = new Set([
  "unauthorized",
  "invalid_api_key",
  "invalid_token",
  "invalid_grant",
  "invalid_client",
  "authentication_error",
  "auth_required",
]);

const CREDITS_OR_PLAN_CODES = new Set([
  "insufficient_credits",
  "premium_membership_required",
]);

const RATE_LIMIT_CODES = new Set([
  "generation_concurrency_limit_reached",
  "generation_rate_limited",
  "generation_backlog_high",
  "rate_limit_exceeded",
]);

const USAGE_CODES = new Set([
  "invalid_request",
  "invalid_request_error",
  "prompt_text_node_required",
  "unknown_model",
  "model_kind_mismatch",
  "ambiguous_model",
  "model_not_found",
  "not_found",
  "not_found_error",
  "collaborative_flow_rest_write_forbidden",
  "collaborative_flow_run_document_required",
  "collaborative_flow_template_publish_forbidden",
  "template_nesting_unsupported",
  "template_output_without_result",
  "invalid_voice",
  "subtitle_style_spec_locked",
]);

const TASK_FAILED_CODES = new Set([
  "blocked_by_content_review",
  "reference_asset_rejected",
  "model_not_allowed_for_key",
  "model_access_denied",
  "invalid_animation_media",
  "revision_conflict",
  "version_conflict",
  "request_conflict",
  "voice_slots_full",
  "voice_operation_limit_reached",
  "consent_required",
  "generation_failed",
  "run_failed",
  "upload_failed",
]);

export function exitCodeForErrorCode(code?: string, httpStatus?: number): ExitCode {
  const normalized = (code || "").trim().toLowerCase();
  if (AUTH_CODES.has(normalized) || httpStatus === 401) return EXIT_CODES.AUTH;
  if (CREDITS_OR_PLAN_CODES.has(normalized) || httpStatus === 402) return EXIT_CODES.CREDITS_OR_PLAN;
  if (RATE_LIMIT_CODES.has(normalized) || httpStatus === 429 || httpStatus === 503) return EXIT_CODES.RATE_LIMIT;
  if (USAGE_CODES.has(normalized)) return EXIT_CODES.USAGE;
  if (TASK_FAILED_CODES.has(normalized) || httpStatus === 403 || httpStatus === 409) return EXIT_CODES.TASK_FAILED;
  if (httpStatus === 400 || httpStatus === 404 || httpStatus === 422) return EXIT_CODES.USAGE;
  return EXIT_CODES.GENERAL;
}

export function mapPayloadError(
  payload: Record<string, unknown>,
  httpStatus?: number,
): CliError {
  const errObj =
    payload.error && typeof payload.error === "object"
      ? (payload.error as Record<string, unknown>)
      : null;
  const rawCode = String(
    errObj?.code ?? payload.code ?? (typeof payload.error === "string" && /^[a-z0-9_]+$/.test(payload.error) ? payload.error : "")
  ).trim();
  const code = rawCode || "api_error";
  const rawMessage =
    (errObj?.message ? String(errObj.message) : "") ||
    (typeof payload.error === "string" ? payload.error : "") ||
    (typeof payload.error_description === "string" ? payload.error_description : "") ||
    (typeof payload.detail === "string" ? payload.detail : "") ||
    (typeof payload.tell_the_user === "string" ? payload.tell_the_user : "") ||
    `Request failed (${code})`;
  const hint =
    (typeof payload.hint === "string" ? payload.hint : undefined) ||
    (typeof payload.tell_the_user === "string" && payload.tell_the_user !== rawMessage
      ? payload.tell_the_user
      : undefined);
  const retryAfterRaw = errObj?.retry_after ?? payload.retry_after;
  const retryAfter =
    typeof retryAfterRaw === "number" && Number.isFinite(retryAfterRaw)
      ? retryAfterRaw
      : undefined;

  const details: Record<string, unknown> = {};
  for (const key of [
    "credits_balance",
    "active",
    "limit",
    "scope",
    "problem",
    "problems",
    "model_limits",
    "valid",
    "valid_models",
    "revision",
    "version",
  ]) {
    if (payload[key] !== undefined) details[key] = payload[key];
  }
  return new CliError(rawMessage, {
    code,
    exitCode: exitCodeForErrorCode(code, httpStatus),
    hint,
    retryAfter,
    details: Object.keys(details).length > 0 ? details : undefined,
  });
}

export function assertPayloadOk(payload: unknown, httpStatus?: number): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new CliError("Unexpected non-object response from server.", {
      code: "invalid_response",
      exitCode: EXIT_CODES.GENERAL,
    });
  }
  const obj = payload as Record<string, unknown>;
  if (obj.ok === false || obj.error !== undefined) {
    throw mapPayloadError(obj, httpStatus);
  }
  return obj;
}
