import Assert from "node:assert"

import { ExplorerRenderer, StakingBalanceRecord } from "@wireio/explorer-shared"
import type { Argv, CommandModule } from "yargs"

import { applyStakingViewArgs, toStakingViewOptions, type StakingViewArgs, type StakingViewOptions } from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { StakingCommand } from "./StakingCommand.js"

/** `wex staking record --help` examples: each a command line and what it does. */
export const StakingRecordCommandExamples: [string, string][] = [
  [
    "$0 staking record -n hoodi-bdj5",
    "store the bdj5 validators' balances at the finalized epoch, and import the crank snapshots the chain confirms"
  ],
  ["$0 staking record -n mainnet --json", "the same for mainnet, printed as JSON"]
]

/**
 * Record a pool's validator balances ({@link StakingInspector.record}), then
 * print what became of each slot wanted. A run that did not keep the finalized
 * epoch's balances fails once it is printed, so whatever scheduled it can tell:
 * beacon nodes stop serving them when the next epoch is finalized.
 * @param context - The run.
 * @param view - Which network, and how to print.
 * @throws When the finalized epoch's balances are not kept ({@link StakingBalanceRecord.failure}).
 */
export async function runStakingRecord(context: ExplorerContext, view: StakingViewOptions): Promise<void> {
  const list = await context.withStakingInspector(view, inspector => inspector.record())
  context.write(ExplorerRenderer.balances(view.output.format, list, view.output.render))
  const failure = StakingBalanceRecord.failure(list)
  Assert.ok(failure == null, `the finalized epoch's balances were not recorded: ${failure}`)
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
      "Store the validators' balances beacon nodes still serve (the finalized epoch's), and import the yield crank's snapshots the chain confirms; run it every couple of minutes so no epoch's balances are missed",
    builder: builder => applyStakingViewArgs(builder).example(StakingRecordCommandExamples) as Argv<StakingViewArgs>,
    handler: args =>
      context.run(`staking ${StakingCommand.record}`, () =>
        runStakingRecord(context, toStakingViewOptions(args, context.config.stdoutIsTTY))
      )
  }
}
