import { ExplorerRenderer, LiqEthRounds, type StakingRoundsOptions } from "@wireio/explorer-shared"
import type { Argv, CommandModule } from "yargs"

import { applyStakingViewArgs, toStakingViewOptions, type StakingViewArgs, type StakingViewOptions } from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { ExplorerUsageError } from "../exit/index.js"
import { StakingCommand } from "./StakingCommand.js"

/** Parsed `staking rounds` flags. */
export interface StakingRoundsArgs extends StakingViewArgs {
  /** `--last`: how many of the latest rounds to list. */
  last?: number
  /** `--earnings`: every listed round's earnings, not only the latest finalized one's. */
  earnings?: boolean
}

/** A `staking rounds` run. */
export interface StakingRoundsCommandOptions {
  /** The network, chain, read and output. */
  view: StakingViewOptions
  /** Which rounds, and whose earnings. */
  select: StakingRoundsOptions
}

/** `wex staking rounds --help` examples: each a command line and what it does. */
export const StakingRoundsCommandExamples: [string, string][] = [
  [
    "$0 staking rounds -n hoodi-bdj5",
    "the bdj5 pool's latest yield rounds (reports, winner, yield, stake, index), and what each validator earned in the latest one"
  ],
  ["$0 staking rounds -n hoodi-bdj4 --last 3 --earnings", "the last 3 rounds, each with every validator's earnings"],
  ["$0 staking rounds -n mainnet --json", "the same for mainnet, printed as JSON"]
]

/**
 * Register the `staking rounds` flags.
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyStakingRoundsArgs(builder: Argv): Argv {
  return applyStakingViewArgs(builder)
    .option("last", {
      type: "number",
      describe: `how many of the latest rounds to list (default ${LiqEthRounds.DefaultLast})`
    })
    .option("earnings", {
      type: "boolean",
      describe: "list every listed round's validator earnings, not only the latest finalized round's"
    })
}

/**
 * The run the `staking rounds` flags describe.
 * @param args - The parsed flags.
 * @param stdoutIsTTY - Whether stdout is a terminal.
 * @param environment - Where the profiles file's variable is read.
 * @returns The run's options.
 * @throws {@link ExplorerUsageError} when no network is named, or `--last` is not a whole number of at least 1.
 */
export function toStakingRoundsCommandOptions(
  args: StakingRoundsArgs,
  stdoutIsTTY: boolean,
  environment: NodeJS.ProcessEnv = process.env
): StakingRoundsCommandOptions {
  const { last = LiqEthRounds.DefaultLast, earnings = false } = args
  if (!Number.isInteger(last) || last < 1) throw new ExplorerUsageError(`--last must be a whole number of at least 1, got ${last}`)
  return { view: toStakingViewOptions(args, stdoutIsTTY, environment), select: { last, allEarnings: earnings } }
}

/**
 * Print a pool's latest yield rounds, with its validators' earnings.
 * @param context - The run.
 * @param options - Which network and rounds, and how to print.
 */
export async function runStakingRounds(context: ExplorerContext, options: StakingRoundsCommandOptions): Promise<void> {
  const { view } = options,
    list = await context.withStakingInspector(view, inspector => inspector.rounds(options.select))
  context.write(ExplorerRenderer.rounds(view.output.format, list, view.output.render))
}

/**
 * The `staking rounds` command.
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createStakingRoundsCommand(context: ExplorerContext): CommandModule<object, StakingRoundsArgs> {
  return {
    command: StakingCommand.rounds,
    describe:
      "A pool's latest yield rounds — the reports submitted and disproved, the winner, the yield applied, the stake that earned it and the holders' index — and what each validator earned between two round targets (from the balances `wex staking record` stores), the winning report's revealed figure beside it where they differ",
    builder: builder => applyStakingRoundsArgs(builder).example(StakingRoundsCommandExamples) as Argv<StakingRoundsArgs>,
    handler: args =>
      context.run(`staking ${StakingCommand.rounds}`, () =>
        runStakingRounds(context, toStakingRoundsCommandOptions(args, context.config.stdoutIsTTY))
      )
  }
}
