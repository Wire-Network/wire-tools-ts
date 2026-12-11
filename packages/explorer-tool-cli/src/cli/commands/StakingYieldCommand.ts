import { ExplorerRenderer } from "@wireio/explorer-shared"
import type { Argv, CommandModule } from "yargs"

import { applyStakingViewArgs, toStakingViewOptions, type StakingViewArgs, type StakingViewOptions } from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { StakingCommand } from "./StakingCommand.js"

/** `wex staking yield --help` examples: each a command line and what it does. */
export const StakingYieldCommandExamples: [string, string][] = [
  [
    "$0 staking yield -n hoodi-bdj5",
    "the bdj5 pool's validator yield over every round, and its validator and holder APR over the last round, 7 days, 30 days and since it started"
  ],
  ["$0 staking yield -n mainnet --json", "the same for mainnet, printed as JSON"]
]

/**
 * Print a pool's yield ({@link StakingInspector.yield}).
 * @param context - The run.
 * @param view - Which network, and how to print.
 */
export async function runStakingYield(context: ExplorerContext, view: StakingViewOptions): Promise<void> {
  const yieldRead = await context.withStakingInspector(view, inspector => inspector.yield())
  context.write(ExplorerRenderer.yieldOf(view.output.format, yieldRead, view.output.render))
}

/**
 * The `staking yield` command.
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createStakingYieldCommand(context: ExplorerContext): CommandModule<object, StakingViewArgs> {
  return {
    command: StakingCommand.yield,
    describe:
      "A pool's yield: the validators' yield over every finalized round and its average a round, then for the last round, 7 days, 30 days and since the start: the validators' APR on their stake, the holders' APR from their index, the value shifted to the holders (the subsidy) and the deposit fees",
    builder: builder => applyStakingViewArgs(builder).example(StakingYieldCommandExamples) as Argv<StakingViewArgs>,
    handler: args =>
      context.run(`staking ${StakingCommand.yield}`, () => runStakingYield(context, toStakingViewOptions(args, context.config.stdoutIsTTY)))
  }
}
