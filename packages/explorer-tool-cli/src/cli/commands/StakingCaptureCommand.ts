import Path from "node:path"

import {
  BeaconClient,
  EthereumLogCache,
  ExplorerPaths,
  ExplorerRenderer,
  LiqEthCapture,
  type LiqEthCaptureOptions,
  type NetworkProfile
} from "@wireio/explorer-shared"
import type { Argv, CommandModule } from "yargs"

import {
  applyNetworkArgs,
  applyOutputArgs,
  toNetwork,
  toOutputOptions,
  type NetworkArgs,
  type OutputArgs,
  type OutputOptions
} from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { ExplorerUsageError } from "../exit/index.js"
import { StakingCommand } from "./StakingCommand.js"

/** Parsed `staking capture` flags. */
export interface StakingCaptureArgs extends NetworkArgs, OutputArgs {
  /** `--out`: the directory the copy is written to. */
  out?: string
  /** `--block`: the block to read at (default a few below the latest). */
  block?: number
  /** `--refresh`: rebuild the profile's event cache from the deploy block. */
  refresh?: boolean
  /** `--concurrency`: reads in flight at once. */
  concurrency?: number
}

/** A `staking capture` run. */
export interface StakingCaptureCommandOptions {
  /** The network profile. */
  network: NetworkProfile.Named
  /** The directory the copy is written to, absolute. */
  outputPath: string
  /** The capture's own options (block, concurrency). */
  capture: LiqEthCaptureOptions
  /** Whether to rebuild the event cache first. */
  refresh: boolean
  /** How to print the summary. */
  output: OutputOptions
  /** Where the profile's endpoint variables and the cache directory's base are read. */
  environment: NodeJS.ProcessEnv
}

/** `wex staking capture --help` examples: each a command line and what it does. */
export const StakingCaptureCommandExamples: [string, string][] = [
  ["$0 staking capture -n hoodi-bdj4 --out ~/dev/testing/bdj4-capture/wex", "copy the bdj4 deployment's state, events and beacon records"],
  ["$0 staking capture -n mainnet --out /tmp/mainnet --block 24600000", "copy mainnet as of block 24,600,000"],
  ["$0 staking capture -n hoodi-bdj4 --out /tmp/bdj4 --refresh --json", "scan every event again, and print the manifest as JSON"]
]

/**
 * Register the `staking capture` flags.
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyStakingCaptureArgs(builder: Argv): Argv {
  return applyOutputArgs(applyNetworkArgs(builder))
    .option("out", { type: "string", describe: "the directory the copy is written to (created; its files are replaced)" })
    .option("block", { type: "number", describe: `the block to read at (default ${LiqEthCapture.PinDepth} below the latest)` })
    .option("refresh", { type: "boolean", describe: "rebuild the profile's event cache from the deploy block" })
    .option("concurrency", { type: "number", describe: "reads in flight at once (default 4)" })
}

/**
 * The run the `staking capture` flags describe.
 * @param args - The parsed flags.
 * @param stdoutIsTTY - Whether stdout is a terminal.
 * @param environment - Where the profiles file's variable is read.
 * @returns The run's options.
 * @throws {@link ExplorerUsageError} when no network or no output directory is named.
 */
export function toStakingCaptureCommandOptions(
  args: StakingCaptureArgs,
  stdoutIsTTY: boolean,
  environment: NodeJS.ProcessEnv = process.env
): StakingCaptureCommandOptions {
  const { out, block, concurrency, refresh = false } = args
  if (out == null || out === "") throw new ExplorerUsageError("name the output directory with --out <dir>")
  return {
    network: toNetwork(args, environment),
    outputPath: Path.resolve(out),
    capture: { block, concurrency },
    refresh,
    output: toOutputOptions(args, stdoutIsTTY),
    environment
  }
}

/**
 * Copy a network's liqETH deployment into a directory ({@link LiqEthCapture.run}),
 * then print what was written.
 * @param context - The run.
 * @param options - Which network, where to, and how to print.
 */
export async function runStakingCapture(context: ExplorerContext, options: StakingCaptureCommandOptions): Promise<void> {
  const { network, output, environment } = options,
    registry = await context.createNetworkRegistry(network, environment),
    logs = new EthereumLogCache(
      Path.join(ExplorerPaths.profileCachePath(network.name, { environment }), EthereumLogCache.LogsSubpath)
    )
  if (options.refresh) logs.clear()
  const manifest = await LiqEthCapture.run(
    { network, registry, beacon: BeaconClient.create(network.profile.ethereum.beacon, { environment }), logs, environment },
    options.outputPath,
    options.capture
  )
  context.write(ExplorerRenderer.capture(output.format, manifest, output.render))
}

/**
 * The `staking capture` command.
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createStakingCaptureCommand(context: ExplorerContext): CommandModule<object, StakingCaptureArgs> {
  return {
    command: StakingCommand.capture,
    describe: "Copy a liqETH deployment into a directory: views, per-key / validator / operator / round / request reads, events, transactions, pending keys and beacon records",
    builder: builder => applyStakingCaptureArgs(builder).example(StakingCaptureCommandExamples) as Argv<StakingCaptureArgs>,
    handler: args =>
      context.run(`staking ${StakingCommand.capture}`, () =>
        runStakingCapture(context, toStakingCaptureCommandOptions(args, context.config.stdoutIsTTY))
      )
  }
}
