import { CliError } from "./errors.js";
import { EXIT_CODES } from "./exitCodes.js";
import { redactText, redactValue } from "./redact.js";

export interface OutputContext {
  json: boolean;
  quiet: boolean;
}

export function writeStdoutJson(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

export function writeStdoutText(text: string): void {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

export function logInfo(ctx: OutputContext, message: string): void {
  if (ctx.quiet) return;
  process.stderr.write(`${redactText(message)}\n`);
}

export function logWarn(ctx: OutputContext, message: string): void {
  if (ctx.quiet) return;
  process.stderr.write(`[warn] ${redactText(message)}\n`);
}

export function logProgress(ctx: OutputContext, message: string): void {
  if (ctx.quiet || ctx.json) return;
  process.stderr.write(`${redactText(message)}\n`);
}

export function emitResult(
  ctx: OutputContext,
  data: unknown,
  humanFormatter?: (value: any) => string,
): void {
  if (ctx.json) {
    writeStdoutJson(data);
    return;
  }
  if (humanFormatter) {
    writeStdoutText(humanFormatter(data));
    return;
  }
  writeStdoutJson(data);
}

export function emitError(ctx: OutputContext, err: unknown): number {
  const cliErr =
    err instanceof CliError
      ? err
      : err instanceof Error
        ? new CliError(err.message, { code: "cli_error", exitCode: EXIT_CODES.GENERAL })
        : new CliError(String(err), { code: "cli_error", exitCode: EXIT_CODES.GENERAL });

  if (ctx.json) {
    writeStdoutJson(redactValue(cliErr.toJson()));
  } else {
    process.stderr.write(`Error [${cliErr.code}]: ${redactText(cliErr.message)}\n`);
    if (cliErr.hint) {
      process.stderr.write(`Hint: ${redactText(cliErr.hint)}\n`);
    }
    if (cliErr.details) {
      process.stderr.write(`${JSON.stringify(redactValue(cliErr.details), null, 2)}\n`);
    }
  }
  return cliErr.exitCode;
}
