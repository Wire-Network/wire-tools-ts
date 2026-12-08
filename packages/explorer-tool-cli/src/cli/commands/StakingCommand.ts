import type { Argv, CommandModule } from "yargs"

import type { ExplorerContext } from "../context/index.js"
import { ExplorerCommand } from "./ExplorerCommand.js"
import { createStakingCaptureCommand } from "./StakingCaptureCommand.js"

/** The `wex staking` views. */
export enum StakingCommand {
  /** Copy a deployment into a directory. */
  capture = "capture"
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
    describe: "Staking views of a network's liqETH deployment (-n <profile>): capture",
    builder: (builder: Argv) => builder.command(createStakingCaptureCommand(context)).demandCommand(1),
    handler: () => undefined
  }
}
