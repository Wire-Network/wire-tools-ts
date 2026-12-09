import type { Argv, CommandModule } from "yargs"

import type { ExplorerContext } from "../context/index.js"
import { ExplorerCommand } from "./ExplorerCommand.js"
import { createStakingCaptureCommand } from "./StakingCaptureCommand.js"
import { createStakingFlowsCommand } from "./StakingFlowsCommand.js"
import { createStakingOperatorsCommand } from "./StakingOperatorsCommand.js"
import { createStakingRecordCommand } from "./StakingRecordCommand.js"
import { createStakingRoundsCommand } from "./StakingRoundsCommand.js"
import { createStakingValidatorsCommand } from "./StakingValidatorsCommand.js"
import { createStakingYieldCommand } from "./StakingYieldCommand.js"

/** The `wex staking` views. */
export enum StakingCommand {
  /** Every key of a pool and its stage. */
  validators = "validators",
  /** Every operator of a pool, its bond, and whether it can add a key. */
  operators = "operators",
  /** Funds coming into a pool and going out of it. */
  flows = "flows",
  /** A pool's yield rounds and its validators' earnings in them. */
  rounds = "rounds",
  /** A pool's yield and its annual rates. */
  yield = "yield",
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
    describe: "Staking views of a network's liqETH deployment (-n <profile>): validators, operators, flows, rounds, yield, capture, record",
    builder: (builder: Argv) =>
      builder
        .command(createStakingValidatorsCommand(context))
        .command(createStakingOperatorsCommand(context))
        .command(createStakingFlowsCommand(context))
        .command(createStakingRoundsCommand(context))
        .command(createStakingYieldCommand(context))
        .command(createStakingCaptureCommand(context))
        .command(createStakingRecordCommand(context))
        .demandCommand(1),
    handler: () => undefined
  }
}
