import { ExplorerRenderer, TimeWindow, type StakingSubmittalOptions } from "@wireio/explorer-shared"
import type { Argv, CommandModule } from "yargs"

import { applyStakingViewArgs, InstantFlag, toStakingViewOptions, UtcInstantSpellings, type StakingViewArgs, type StakingViewOptions } from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { ExplorerUsageError } from "../exit/index.js"
import { StakingCommand } from "./StakingCommand.js"

/** Parsed `staking submittal` flags. */
export interface StakingSubmittalArgs extends StakingViewArgs {
  /** `--at`: the moment whose round to show (default now). */
  at?: string
}

/** A `staking submittal` run. */
export interface StakingSubmittalCommandOptions {
  /** The network, chain, read and output. */
  view: StakingViewOptions
  /** Which round. */
  select: StakingSubmittalOptions
}

/** `wex staking submittal --help` examples: each a command line and what it does. */
export const StakingSubmittalCommandExamples: [string, string][] = [
  ["$0 staking submittal -n hoodi-bdj5", "the bdj5 pool's open yield round, or its last one: reports, reveals, disproofs, bonds, resolves and windows, in UTC"],
  ["$0 staking submittal -n mainnet --at \"2026-12-13 06:30\"", "the mainnet round open at 06:30 UTC on 13 December 2026, or the last to end before it"],
  ["$0 staking submittal -n hoodi-shared --at -2h --json", "the round open two hours ago, printed as JSON"]
]

/**
 * Register the `staking submittal` flags.
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyStakingSubmittalArgs(builder: Argv): Argv {
  return applyStakingViewArgs(builder).option(InstantFlag.At, {
    type: "string",
    describe: `the moment whose round to show — the round open then, else the last to end before it: ${UtcInstantSpellings} (default now)`
  })
}

/**
 * The run the `staking submittal` flags describe.
 * @param args - The parsed flags.
 * @param stdoutIsTTY - Whether stdout is a terminal.
 * @param environment - Where the profiles file's variable is read.
 * @param now - The current time, which `now` and a relative `--at` count from.
 * @returns The run's options.
 * @throws {@link ExplorerUsageError} when no network is named, or `--at` is not an instant.
 */
export function toStakingSubmittalCommandOptions(
  args: StakingSubmittalArgs,
  stdoutIsTTY: boolean,
  environment: NodeJS.ProcessEnv = process.env,
  now: Date = new Date()
): StakingSubmittalCommandOptions {
  const { at } = args,
    select: StakingSubmittalOptions = { at: at == null ? now : parseAt(at, now) }
  return { view: toStakingViewOptions(args, stdoutIsTTY, environment), select }
}

/**
 * Print one round of a pool's yield oracle.
 * @param context - The run.
 * @param options - Which network and round, and how to print.
 */
export async function runStakingSubmittal(context: ExplorerContext, options: StakingSubmittalCommandOptions): Promise<void> {
  const { view } = options,
    submittal = await context.withStakingInspector(view, inspector => inspector.submittal(options.select))
  context.write(ExplorerRenderer.submittal(view.output.format, submittal, view.output.render))
}

/**
 * The `staking submittal` command.
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createStakingSubmittalCommand(context: ExplorerContext): CommandModule<object, StakingSubmittalArgs> {
  return {
    command: StakingCommand.submittal,
    describe:
      "One round of a pool's yield oracle, all times in UTC — the round open at --at (default now), else the last to end before it: its number and target, start and end, windows, every report with its sums, reveal, disproof and bond, and every resolve call",
    builder: builder => applyStakingSubmittalArgs(builder).example(StakingSubmittalCommandExamples) as Argv<StakingSubmittalArgs>,
    handler: args =>
      context.run(`staking ${StakingCommand.submittal}`, () =>
        runStakingSubmittal(context, toStakingSubmittalCommandOptions(args, context.config.stdoutIsTTY))
      )
  }
}

/** `--at` as an instant, a spelling without a zone read as UTC. */
function parseAt(text: string, now: Date): Date {
  try {
    return TimeWindow.parseInstant(text, now, TimeWindow.Zone.utc)
  } catch (error) {
    throw new ExplorerUsageError(`--${InstantFlag.At} must be an instant: ${UtcInstantSpellings}`, { cause: error, context: { at: text } })
  }
}
