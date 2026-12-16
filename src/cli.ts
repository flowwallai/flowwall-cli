import { Command, CommanderError } from "commander";
import { registerAuthAndAccountCommands } from "./commands/auth.js";
import { registerBatchAndFinishCommands } from "./commands/batch.js";
import { registerCanvasAndTemplateCommands } from "./commands/canvas.js";
import { registerCatalogCommands } from "./commands/catalog.js";
import { registerGenerateAndUtilityCommands } from "./commands/generate.js";
import { registerMediaCommands } from "./commands/media.js";
import { registerStudioCommands } from "./commands/studio.js";
import { CliError } from "./core/errors.js";
import { EXIT_CODES } from "./core/exitCodes.js";
import { CLI_VERSION } from "./core/mcpClient.js";
import { emitError } from "./core/output.js";

export function buildProgram(): Command {
  const program = new Command();

  program
    .name("flowwall")
    .description(
      "Official FlowWall AI CLI — Flow canvases, reusable templates, 0-credit code animation, multi-track video editing, DetailX 4K upscaling, and crash-safe batch production.",
    )
    .version(CLI_VERSION, "-v, --version", "Show FlowWall CLI version")
    .option("--json", "Output machine-readable JSON on stdout")
    .option("--quiet", "Suppress non-error progress logs on stderr")
    .option("--profile <name>", "Named credential profile (default: active profile)")
    .option("--base-url <url>", "Override FlowWall server URL (default: https://www.flowwall.ai)")
    .showHelpAfterError("(Run with --help for usage details)")
    .exitOverride();

  registerAuthAndAccountCommands(program);
  registerCatalogCommands(program);
  registerMediaCommands(program);
  registerCanvasAndTemplateCommands(program);
  registerBatchAndFinishCommands(program);
  registerStudioCommands(program);
  registerGenerateAndUtilityCommands(program);

  return program;
}

export async function runCli(argv: string[] = process.argv): Promise<number> {
  process.exitCode = undefined;
  const program = buildProgram();
  const wantsJson = argv.includes("--json");
  const wantsQuiet = argv.includes("--quiet");

  try {
    await program.parseAsync(argv);
    return typeof process.exitCode === "number" ? process.exitCode : EXIT_CODES.OK;
  } catch (err: unknown) {
    if (err instanceof CommanderError) {
      if (err.code === "commander.helpDisplayed" || err.code === "commander.version") {
        return EXIT_CODES.OK;
      }
      if (wantsJson) {
        return emitError(
          { json: true, quiet: wantsQuiet },
          new CliError(err.message, { code: err.code, exitCode: EXIT_CODES.USAGE }),
        );
      }
      return EXIT_CODES.USAGE;
    }
    return emitError({ json: wantsJson, quiet: wantsQuiet }, err);
  }
}

if (!process.env.VITEST) {
  runCli(process.argv).then((code) => {
    process.exit(code);
  });
}
