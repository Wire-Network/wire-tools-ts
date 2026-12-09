import { ExplorerRenderer } from "@wireio/explorer-shared"
import type { Argv, CommandModule } from "yargs"

import { applyStakingViewArgs, toStakingViewOptions, type StakingViewArgs, type StakingViewOptions } from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { StakingCommand } from "./StakingCommand.js"

/** `wex staking flows --help` examples: each a command line and what it does. */
export const StakingFlowsCommandExamples: [string, string][] = [
  [
    "$0 staking flows -n hoodi-bdj5",
    "funds coming into the bdj5 pool (reserve, buffer, deposits on the way) and going out (top-ups, exits, withdrawal requests)"
  ],
  ["$0 staking flows -n mainnet --json", "the same for mainnet, printed as JSON"]
]

/**
 * Print a pool's flows of funds ({@link StakingInspector.flows}).
 * @param context - The run.
 * @param view - Which network, and how to print.
 */
export async function runStakingFlows(context: ExplorerContext, view: StakingViewOptions): Promise<void> {
  const flows = await context.withStakingInspector(view, inspector => inspector.flows())
  context.write(ExplorerRenderer.flows(view.output.format, flows, view.output.render))
}

/**
 * The `staking flows` command.
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createStakingFlowsCommand(context: ExplorerContext): CommandModule<object, StakingViewArgs> {
  return {
    command: StakingCommand.flows,
    describe:
      "Funds coming into a pool (the deposit reserve, the stake buffer, keys the reserve can deposit now, deposits on their way to the beacon chain) and going out (top-ups, exit requests, validators leaving, ETH received back, the users' withdrawal requests)",
    builder: builder => applyStakingViewArgs(builder).example(StakingFlowsCommandExamples) as Argv<StakingViewArgs>,
    handler: args =>
      context.run(`staking ${StakingCommand.flows}`, () => runStakingFlows(context, toStakingViewOptions(args, context.config.stdoutIsTTY)))
  }
}
