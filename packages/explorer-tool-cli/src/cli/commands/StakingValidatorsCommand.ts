import { ExplorerRenderer, StakingValidatorStage, type StakingValidatorsOptions } from "@wireio/explorer-shared"
import type { Argv, CommandModule } from "yargs"

import { applyStakingViewArgs, toStakingViewOptions, type StakingViewArgs, type StakingViewOptions } from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { StakingCommand } from "./StakingCommand.js"

/** Parsed `staking validators` flags. */
export interface StakingValidatorsArgs extends StakingViewArgs {
  /** `--state`: keep only validators in these stages. */
  state?: StakingValidatorStage[]
  /** `--operator`: keep only these operators' validators (addresses or labels). */
  operator?: string[]
}

/** A `staking validators` run. */
export interface StakingValidatorsCommandOptions {
  /** The network, chain, read and output. */
  view: StakingViewOptions
  /** Which validators to keep. */
  select: StakingValidatorsOptions
}

/** `wex staking validators --help` examples: each a command line and what it does. */
export const StakingValidatorsCommandExamples: [string, string][] = [
  ["$0 staking validators -n hoodi-bdj5", "every key of the bdj5 pool: its stage, operator, queue place, and beacon balance"],
  ["$0 staking validators -n hoodi-bdj5 --state registered deposited", "only the keys still waiting: in the pool's queue, or in the beacon chain's"],
  ["$0 staking validators -n mainnet --operator deployer --json", "one operator's validators on mainnet, as JSON"]
]

/**
 * Register the `staking validators` flags.
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyStakingValidatorsArgs(builder: Argv): Argv {
  return applyStakingViewArgs(builder)
    .option("state", {
      type: "string",
      array: true,
      choices: Object.values(StakingValidatorStage),
      describe: "keep only validators in these stages"
    })
    .option("operator", {
      type: "string",
      array: true,
      describe: "keep only these operators' validators (addresses or labels)"
    })
}

/**
 * The run the `staking validators` flags describe.
 * @param args - The parsed flags.
 * @param stdoutIsTTY - Whether stdout is a terminal.
 * @param environment - Where the profiles file's variable is read.
 * @returns The run's options.
 * @throws {@link ExplorerUsageError} when no network is named.
 */
export function toStakingValidatorsCommandOptions(
  args: StakingValidatorsArgs,
  stdoutIsTTY: boolean,
  environment: NodeJS.ProcessEnv = process.env
): StakingValidatorsCommandOptions {
  const { state = [], operator = [] } = args
  return { view: toStakingViewOptions(args, stdoutIsTTY, environment), select: { stages: state, operators: operator } }
}

/**
 * Print a pool's validators, each in its stage.
 * @param context - The run.
 * @param options - Which network and validators, and how to print.
 */
export async function runStakingValidators(context: ExplorerContext, options: StakingValidatorsCommandOptions): Promise<void> {
  const { view } = options,
    list = await context.withStakingInspector(view, inspector => inspector.validators(options.select))
  context.write(ExplorerRenderer.validators(view.output.format, list, view.output.render))
}

/**
 * The `staking validators` command.
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createStakingValidatorsCommand(context: ExplorerContext): CommandModule<object, StakingValidatorsArgs> {
  return {
    command: StakingCommand.validators,
    describe:
      "Every key of a pool and its stage: registered (in the pool's queue), deposited (in the beacon chain's queue), active, exiting, withdrawn; with a beacon node, its status and balance",
    builder: builder =>
      applyStakingValidatorsArgs(builder).example(StakingValidatorsCommandExamples) as Argv<StakingValidatorsArgs>,
    handler: args =>
      context.run(`staking ${StakingCommand.validators}`, () =>
        runStakingValidators(context, toStakingValidatorsCommandOptions(args, context.config.stdoutIsTTY))
      )
  }
}
