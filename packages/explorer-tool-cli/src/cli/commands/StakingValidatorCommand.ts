import { ExplorerRenderer, StakingValidatorDetail, type StakingValidatorDetailOptions } from "@wireio/explorer-shared"
import type { Argv, CommandModule } from "yargs"

import { applyStakingViewArgs, toStakingViewOptions, type StakingViewArgs, type StakingViewOptions } from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { ExplorerUsageError } from "../exit/index.js"
import { StakingCommand } from "./StakingCommand.js"

/** Parsed `staking validator` arguments. */
export interface StakingValidatorArgs extends StakingViewArgs {
  /** The validator: its index, its public key, or its key's id. */
  id?: string
  /** `--readings`: how many of its latest stored balances to list. */
  readings?: number
}

/** A `staking validator` run. */
export interface StakingValidatorCommandOptions {
  /** The network, chain, read and output. */
  view: StakingViewOptions
  /** The validator: its index, its public key, or its key's id. */
  id: string
  /** How many stored balances to list. */
  detail: StakingValidatorDetailOptions
}

/**
 * The `staking validator` positional, after the view's name. (The command line
 * is put together inside {@link createStakingValidatorCommand}: the staking
 * group imports this module, so its view names are not read while it loads.)
 */
export const StakingValidatorIdPositional = "<id>"

/** `wex staking validator --help` examples: each a command line and what it does. */
export const StakingValidatorCommandExamples: [string, string][] = [
  [
    "$0 staking validator 1657046 -n hoodi-bdj5",
    "validator 1657046 of the bdj5 pool: its key, operator and stage, when its epochs fall, every event the pool emitted about it, its latest stored balances and its earnings in each yield round"
  ],
  ["$0 staking validator 0xa31da8…9183 -n hoodi-shared", "a validator by its public key (one without an index yet)"],
  ["$0 staking validator 1657046 -n hoodi-bdj5 --readings 30", "the same, listing its last 30 stored balances"],
  ["$0 staking validator 1657046 -n hoodi-bdj5 --json", "the same, printed as JSON"]
]

/**
 * Register the `staking validator` arguments.
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyStakingValidatorArgs(builder: Argv): Argv {
  return applyStakingViewArgs(builder)
    .positional("id", {
      type: "string",
      describe: "the validator: its index (decimal), its public key (0x + 96 hex digits), or its key's id (0x + 64 hex digits)"
    })
    .option("readings", {
      type: "number",
      describe: `how many of its latest stored balances to list (default ${StakingValidatorDetail.DefaultReadings})`
    })
}

/**
 * The run the `staking validator` arguments describe.
 * @param args - The parsed arguments.
 * @param stdoutIsTTY - Whether stdout is a terminal.
 * @param environment - Where the profiles file's variable is read.
 * @returns The run's options.
 * @throws {@link ExplorerUsageError} when no network or no validator is named, or `--readings` is not a whole number of at least 0.
 */
export function toStakingValidatorCommandOptions(
  args: StakingValidatorArgs,
  stdoutIsTTY: boolean,
  environment: NodeJS.ProcessEnv = process.env
): StakingValidatorCommandOptions {
  const { id = "", readings = StakingValidatorDetail.DefaultReadings } = args
  if (id.trim() === "") throw new ExplorerUsageError("name the validator: its index, its public key, or its key's id")
  if (!Number.isInteger(readings) || readings < 0) throw new ExplorerUsageError(`--readings must be a whole number of at least 0, got ${readings}`)
  return { view: toStakingViewOptions(args, stdoutIsTTY, environment), id: id.trim(), detail: { readings } }
}

/**
 * Print one validator in depth ({@link StakingInspector.validator}).
 * @param context - The run.
 * @param options - Which network and validator, and how to print.
 */
export async function runStakingValidator(context: ExplorerContext, options: StakingValidatorCommandOptions): Promise<void> {
  const { view, id, detail } = options,
    read = await context.withStakingInspector(view, inspector => inspector.validator(id, detail))
  context.write(ExplorerRenderer.validator(view.output.format, read, view.output.render))
}

/**
 * The `staking validator` command.
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createStakingValidatorCommand(context: ExplorerContext): CommandModule<object, StakingValidatorArgs> {
  return {
    command: `${StakingCommand.validator} ${StakingValidatorIdPositional}`,
    describe:
      "One validator of a pool in depth: its key, key id, index, operator and stage, when its activation, exit and withdrawable epochs fall, its beacon record, every event the pool emitted about it (KeyBondManager V2 and later emit none at registration), its latest balances `wex staking record` stored, and what it earned in each finalized yield round",
    builder: builder => applyStakingValidatorArgs(builder).example(StakingValidatorCommandExamples) as Argv<StakingValidatorArgs>,
    handler: args =>
      context.run(`staking ${StakingCommand.validator}`, () =>
        runStakingValidator(context, toStakingValidatorCommandOptions(args, context.config.stdoutIsTTY))
      )
  }
}
