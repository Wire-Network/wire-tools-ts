import type { Argv, CommandModule } from "yargs"

import type { ExplorerContext } from "../context/index.js"
import { ExplorerCommand } from "./ExplorerCommand.js"
import { createStakingCaptureCommand } from "./StakingCaptureCommand.js"
import { createStakingOperatorsCommand } from "./StakingOperatorsCommand.js"
import { createStakingRecordCommand } from "./StakingRecordCommand.js"
import { createStakingValidatorsCommand } from "./StakingValidatorsCommand.js"

/** The `wex staking` views. */
export enum StakingCommand {
  /** Every key of a pool and its stage. */
  validators = "validators",
  /** Every operator of a pool, its bond, and whether it can add a key. */
  operators = "operators",
  /** Copy a deployment into a directory. */
  capture = "capture",
  /** Store the validators' balances beacon nodes still serve, and import confirmed crank snapshots. */
  record = "record"
}

/** The `staking` group's usage line: the group, then one of its views. */
export const StakingCommandUsage = `${ExplorerCommand.staking} <view>`

/**
 * The `staking` command group: each view is a sub-command, and the group
 * itself requires one.
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createStakingCommand(context: ExplorerContext): CommandModule {
  return {
    command: StakingCommandUsage,
    describe: "Staking views of a network's liqETH deployment (-n <profile>): validators, operators, capture, record",
    builder: (builder: Argv) =>
      builder
        .command(createStakingValidatorsCommand(context))
        .command(createStakingOperatorsCommand(context))
        .command(createStakingCaptureCommand(context))
        .command(createStakingRecordCommand(context))
        .demandCommand(1),
    handler: () => undefined
  }
}
