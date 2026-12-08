import { ExplorerRenderer } from "@wireio/explorer-shared"
import type { Argv, CommandModule } from "yargs"

import { applyStakingViewArgs, toStakingViewOptions, type StakingViewArgs, type StakingViewOptions } from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { StakingCommand } from "./StakingCommand.js"

/** `wex staking record --help` examples: each a command line and what it does. */
export const StakingRecordCommandExamples: [string, string][] = [
  [
    "$0 staking record -n hoodi-bdj5",
    "store the bdj5 validators' balances at the finalized slot, and import the crank snapshots the chain confirms"
  ],
  ["$0 staking record -n mainnet --json", "the same for mainnet, printed as JSON"]
]

/**
 * Record a pool's validator balances ({@link StakingInspector.record}), then
 * print what became of each slot wanted.
 * @param context - The run.
 * @param view - Which network, and how to print.
 */
export async function runStakingRecord(context: ExplorerContext, view: StakingViewOptions): Promise<void> {
  const list = await context.withStakingInspector(view, inspector => inspector.record())
  context.write(ExplorerRenderer.balances(view.output.format, list, view.output.render))
}

/**
 * The `staking record` command.
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createStakingRecordCommand(context: ExplorerContext): CommandModule<object, StakingViewArgs> {
  return {
    command: StakingCommand.record,
    describe:
      "Store the validators' balances beacon nodes still serve (the finalized slot), and import the yield crank's snapshots the chain confirms; run it every few minutes so each yield round's balances are kept",
    builder: builder => applyStakingViewArgs(builder).example(StakingRecordCommandExamples) as Argv<StakingViewArgs>,
    handler: args =>
      context.run(`staking ${StakingCommand.record}`, () =>
        runStakingRecord(context, toStakingViewOptions(args, context.config.stdoutIsTTY))
      )
  }
}
