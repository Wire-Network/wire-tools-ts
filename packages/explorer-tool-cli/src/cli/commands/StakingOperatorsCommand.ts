import { ExplorerRenderer, type StakingOperatorsOptions } from "@wireio/explorer-shared"
import type { Argv, CommandModule } from "yargs"

import { applyStakingViewArgs, toStakingViewOptions, type StakingViewArgs, type StakingViewOptions } from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { StakingCommand } from "./StakingCommand.js"

/** Parsed `staking operators` flags. */
export interface StakingOperatorsArgs extends StakingViewArgs {
  /** `--can-add`: keep only the operators that can add a key now. */
  canAdd?: boolean
}

/** A `staking operators` run. */
export interface StakingOperatorsCommandOptions {
  /** The network, chain, read and output. */
  view: StakingViewOptions
  /** Which operators to keep. */
  select: StakingOperatorsOptions
}

/** `wex staking operators --help` examples: each a command line and what it does. */
export const StakingOperatorsCommandExamples: [string, string][] = [
  ["$0 staking operators -n hoodi-bdj5", "every operator of the bdj5 pool: bond, reserved bond, keys, and whether it can add a key"],
  ["$0 staking operators -n mainnet --can-add", "only the mainnet operators whose bond covers another key"],
  ["$0 staking operators -n hoodi-bdj5 --json", "the same as JSON"]
]

/**
 * Register the `staking operators` flags.
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyStakingOperatorsArgs(builder: Argv): Argv {
  return applyStakingViewArgs(builder).option("can-add", {
    type: "boolean",
    describe: "keep only the operators that can add a key now"
  })
}

/**
 * The run the `staking operators` flags describe.
 * @param args - The parsed flags.
 * @param stdoutIsTTY - Whether stdout is a terminal.
 * @param environment - Where the profiles file's variable is read.
 * @returns The run's options.
 * @throws {@link ExplorerUsageError} when no network is named.
 */
export function toStakingOperatorsCommandOptions(
  args: StakingOperatorsArgs,
  stdoutIsTTY: boolean,
  environment: NodeJS.ProcessEnv = process.env
): StakingOperatorsCommandOptions {
  const { canAdd = false } = args
  return { view: toStakingViewOptions(args, stdoutIsTTY, environment), select: { canAddOnly: canAdd } }
}

/**
 * Print a pool's operators, each with its bond and whether it can add a key.
 * @param context - The run.
 * @param options - Which network and operators, and how to print.
 */
export async function runStakingOperators(context: ExplorerContext, options: StakingOperatorsCommandOptions): Promise<void> {
  const { view } = options,
    list = await context.withStakingInspector(view, inspector => inspector.operators(options.select))
  context.write(ExplorerRenderer.operators(view.output.format, list, view.output.render))
}

/**
 * The `staking operators` command.
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createStakingOperatorsCommand(context: ExplorerContext): CommandModule<object, StakingOperatorsArgs> {
  return {
    command: StakingCommand.operators,
    describe:
      "Every operator of a pool: its bond, the part its keys reserve, the keys it covers beyond them, its keys by stage, and whether it can add a key (and why not)",
    builder: builder =>
      applyStakingOperatorsArgs(builder).example(StakingOperatorsCommandExamples) as Argv<StakingOperatorsArgs>,
    handler: args =>
      context.run(`staking ${StakingCommand.operators}`, () =>
        runStakingOperators(context, toStakingOperatorsCommandOptions(args, context.config.stdoutIsTTY))
      )
  }
}
