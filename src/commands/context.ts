import fs from "node:fs/promises";
import readline from "node:readline/promises";
import type { Command } from "commander";
import { CliError } from "../core/errors.js";
import { EXIT_CODES } from "../core/exitCodes.js";
import { FlowWallMcpClient } from "../core/mcpClient.js";
import type { OutputContext } from "../core/output.js";
import { FlowWallRestClient } from "../core/restClient.js";

export interface GlobalCliOptions {
  json?: boolean;
  quiet?: boolean;
  profile?: string;
  baseUrl?: string;
}

export function getGlobalOptions(cmd: Command): GlobalCliOptions {
  return cmd.optsWithGlobals<GlobalCliOptions>();
}

export function getOutputContext(cmd: Command): OutputContext {
  const opts = getGlobalOptions(cmd);
  return {
    json: Boolean(opts.json),
    quiet: Boolean(opts.quiet),
  };
}

export function createMcpClient(cmd: Command): FlowWallMcpClient {
  const opts = getGlobalOptions(cmd);
  return new FlowWallMcpClient({
    profile: opts.profile,
    baseUrl: opts.baseUrl,
  });
}

export function createRestClient(cmd: Command): FlowWallRestClient {
  const opts = getGlobalOptions(cmd);
  return new FlowWallRestClient({
    profile: opts.profile,
    baseUrl: opts.baseUrl,
  });
}

export async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readJsonInput(rawSpec: string): Promise<unknown> {
  const trimmed = rawSpec.trim();
  let rawText: string;
  if (trimmed === "-") {
    rawText = await readStdinText();
  } else if (trimmed.startsWith("@")) {
    const filePath = trimmed.slice(1);
    try {
      rawText = await fs.readFile(filePath, "utf8");
    } catch {
      throw new CliError(`JSON file not found: ${filePath}`, {
        code: "file_not_found",
        exitCode: EXIT_CODES.USAGE,
      });
    }
  } else {
    rawText = trimmed;
  }

  try {
    return JSON.parse(rawText);
  } catch (err) {
    throw new CliError(`Invalid JSON input: ${(err as Error).message}`, {
      code: "invalid_json",
      exitCode: EXIT_CODES.USAGE,
    });
  }
}

export async function readJsonObjectInput(rawSpec: string): Promise<Record<string, unknown>> {
  const parsed = await readJsonInput(rawSpec);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliError("Expected a JSON object.", {
      code: "invalid_json",
      exitCode: EXIT_CODES.USAGE,
    });
  }
  return parsed as Record<string, unknown>;
}

export async function confirmPrompt(question: string, ctx: OutputContext): Promise<boolean> {
  if (!process.stdin.isTTY || ctx.json) {
    return false;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`${question} [y/N]: `);
    const norm = answer.trim().toLowerCase();
    return norm === "y" || norm === "yes";
  } finally {
    rl.close();
  }
}

export function isRemoteUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}
