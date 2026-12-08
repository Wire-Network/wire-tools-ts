import { configureCommandLogging } from "@wireio/cluster-tool"
import { Level } from "@wireio/shared"
import Yargs, { type Argv } from "yargs"

import { joinRelativeInstants } from "./args/index.js"
import {
  createActivityCommand,
  createContractsCommand,
  createHistoryCommand,
  createInspectCommand,
  createStakingCommand,
  createStateCommand,
  createTraceCommand,
  createTransactionCommand,
  ExplorerCommand
} from "./commands/index.js"
import { ExplorerContext } from "./context/index.js"
import { ExplorerUsageError, type ExplorerExitCode } from "./exit/index.js"

/** Flags every command takes. */
export interface GlobalArgs {
  /** `--log-level`: the diagnostic level on stderr. */
  logLevel?: Level
}

/**
 * Assemble the `wex` parser: yargs routes to the commands; this registers them,
 * the global `--log-level`, and the usage-failure handler.
 *
 * @param argv - The arguments (without node and script).
 * @param context - The run.
 * @returns The parser; `parseAsync()` runs the routed command.
 */
export function createExplorerParser(argv: string[], context: ExplorerContext): Argv<GlobalArgs> {
  const parser = Yargs(joinRelativeInstants(argv))
  return parser
    .scriptName(ExplorerParser.ScriptName)
    // Help uses the terminal's width (examples are long command lines), up to a readable cap.
    .wrap(Math.min(ExplorerParser.MaxHelpWidth, parser.terminalWidth()))
    // A repeatable flag takes one value per occurrence, so it never swallows the positional that follows.
    .parserConfiguration({ "greedy-arrays": false })
    .option("log-level", {
      choices: Object.values(Level),
      describe: `diagnostic level on stderr (default ${ExplorerParser.DefaultLogLevel})`
    })
    .middleware((parsed: GlobalArgs) => {
      configureCommandLogging(parsed.logLevel ?? ExplorerParser.DefaultLogLevel)
    })
    .command(createStateCommand(context))
    .command(createHistoryCommand(context))
    .command(createTransactionCommand(context))
    .command(createContractsCommand(context))
    .command(createActivityCommand(context))
    .command(createInspectCommand(context))
    .command(createTraceCommand(context))
    .command(createStakingCommand(context))
    .completion(ExplorerCommand.completion, ExplorerParser.CompletionDescription)
    .epilogue(ExplorerParser.Epilogue)
    .demandCommand(1)
    .strict()
    .help()
    .version(false)
    .exitProcess(false)
    // Throwing stops yargs before any command handler runs; executeCommandLine reports it.
    .fail((message, error) => {
      throw message == null ? error : new ExplorerUsageError(message)
    }) as unknown as Argv<GlobalArgs>
}

/**
 * Parse `argv` and run the routed command. A usage error exits
 * {@link ExplorerExitCode.usage}; a command's own failure is reported by the
 * command ({@link ExplorerContext.run}).
 *
 * @param argv - The arguments (without node and script).
 * @param context - The run.
 * @returns The run's exit code.
 */
export async function executeCommandLine(
  argv: string[],
  context: ExplorerContext = new ExplorerContext()
): Promise<ExplorerExitCode> {
  await context.run(ExplorerParser.ScriptName, () => createExplorerParser(argv, context).parseAsync())
  return context.exitCode
}

export namespace ExplorerParser {
  /** The name usage lines show. */
  export const ScriptName = "wex"
  /** The diagnostic level when `--log-level` is not given. */
  export const DefaultLogLevel = Level.info
  /** The widest help text, in columns, however wide the terminal. */
  export const MaxHelpWidth = 140
  /** The `completion` command's help line. */
  export const CompletionDescription =
    "Print the bash or zsh tab-completion script (picked from $SHELL); add it to your shell's startup file"
  /** The footer of `wex --help`. */
  export const Epilogue = [
    `Generic commands (state, history, tx) read any contract through one node: --chain, --rpc and --abi <file>.`,
    `Platform commands (contracts, activity, inspect, trace) read a whole cluster: -d <cluster-path> (or $WIRE_CLUSTER_PATH).`,
    `Staking views (staking capture) read a network's liqETH deployment: -n <profile> from ~/.config/wex/networks.json.`,
    `Each command lists its flags and examples: ${ScriptName} <command> --help`,
    `Tab completion (commands, flags, choices): ${ScriptName} completion >> ~/.bashrc  (zsh: >> ~/.zshrc), then open a new shell`
  ].join("\n")
}
