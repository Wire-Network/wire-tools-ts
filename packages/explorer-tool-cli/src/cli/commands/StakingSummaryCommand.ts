import { ExplorerRenderer } from "@wireio/explorer-shared"
import type { Argv, CommandModule } from "yargs"

import { applyStakingViewArgs, toStakingViewOptions, type StakingViewArgs, type StakingViewOptions } from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { StakingCommand } from "./StakingCommand.js"

/** The default command's name in yargs: `wex staking -n <profile>` runs the summary. */
export const DefaultCommandName = "$0"

/** `wex staking summary --help` examples: each a command line and what it does. */
export const StakingSummaryCommandExamples: [string, string][] = [
  [
    "$0 staking summary -n hoodi-bdj5",
    "the bdj5 pool in brief: validators by stage and on the beacon chain, operators that can add a key, the funds coming in and going out, and the yield with its rates"
  ],
  ["$0 staking -n hoodi-bdj5", "the same: the summary is the staking group's default view"],
  ["$0 staking summary -n mainnet --json", "the same for mainnet, printed as JSON"]
]

/**
 * Print a pool's headline figures ({@link StakingInspector.summary}).
 * @param context - The run.
 * @param view - Which network, and how to print.
 */
export async function runStakingSummary(context: ExplorerContext, view: StakingViewOptions): Promise<void> {
  const summary = await context.withStakingInspector(view, inspector => inspector.summary())
  context.write(ExplorerRenderer.summary(view.output.format, summary, view.output.render))
}

/**
 * The `staking summary` command, also the `staking` group's default.
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createStakingSummaryCommand(context: ExplorerContext): CommandModule<object, StakingViewArgs> {
  return {
    command: [StakingCommand.summary, DefaultCommandName],
    describe:
      "A pool in brief, from one read: its validators by stage and what the beacon chain holds of them, how many operators can add a key, the funds coming in and going out, and its validator yield with the validator and holder APR over each period (the default view)",
    builder: builder => applyStakingViewArgs(builder).example(StakingSummaryCommandExamples) as Argv<StakingViewArgs>,
    handler: args =>
      context.run(`staking ${StakingCommand.summary}`, () => runStakingSummary(context, toStakingViewOptions(args, context.config.stdoutIsTTY)))
  }
}
