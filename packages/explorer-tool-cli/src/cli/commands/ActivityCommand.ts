import { getLogger } from "@wireio/cluster-tool"
import {
  ExplorerRenderer,
  PlatformActivity,
  TimeWindow,
  type ActivityOptions,
  type TimeWindowOptions
} from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import type { Argv, CommandModule } from "yargs"

import {
  applyChainSelectionArgs,
  applyClusterArgs,
  applyOutputArgs,
  applyScanArgs,
  applyWindowArgs,
  toChainSelection,
  toClusterPath,
  toScanOptions,
  toStreamOutputOptions,
  toStreamText,
  toTimeWindowOptions,
  type ChainSelectionArgs,
  type ClusterArgs,
  type OutputArgs,
  type OutputOptions,
  type ScanArgs,
  type WindowArgs
} from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { ExplorerCommand } from "./ExplorerCommand.js"

const log = getLogger(__filename)

/** Parsed `activity` flags. */
export interface ActivityArgs extends ClusterArgs, ChainSelectionArgs, OutputArgs, WindowArgs, ScanArgs {
  /** `--contract`: a contract to show, by name, alias or address, repeatable (default every contract). */
  contract?: string[]
}

/** An `activity` run. */
export interface ActivityCommandOptions {
  /** The cluster directory. */
  clusterPath: string
  /** The chains to read. */
  chains: ChainKind[]
  /** The contracts to show (empty: every contract of each chain). */
  contracts: string[]
  /** How to print; JSON is one document per line. */
  output: OutputOptions
  /** The window, unresolved. */
  window: TimeWindowOptions
  /** How each chain is read (the targets and the signal come from the run). */
  activity: ActivityOptions
}

/** `wex activity --help` examples: each a command line and what it shows. */
export const ActivityCommandExamples: [string, string][] = [
  ["$0 activity -d /tmp/wire-cluster --for 5m", "the next 5 minutes on all three chains, live, OPP envelopes decoded"],
  ["$0 activity -d /tmp/wire-cluster --from 18:35 --to 18:45", "everything the cluster's contracts did between 18:35 and 18:45"],
  [
    "$0 activity -d /tmp/wire-cluster --contract OPPInbound --contract sysio.msgch --from -10m --to now --json",
    "the last 10 minutes of two contracts as JSON Lines"
  ]
]

/**
 * Register the `activity` flags.
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyActivityArgs(builder: Argv): Argv {
  return applyScanArgs(applyWindowArgs(applyOutputArgs(applyChainSelectionArgs(applyClusterArgs(builder))))).option(
    "contract",
    {
      type: "string",
      array: true,
      describe: "only this contract, by name, alias or address, repeatable (wex contracts lists them)"
    }
  )
}

/**
 * The run the `activity` flags describe.
 * @param args - The parsed flags.
 * @param stdoutIsTTY - Whether stdout is a terminal.
 * @returns The run's options.
 * @throws When no cluster is named.
 */
export function toActivityCommandOptions(args: ActivityArgs, stdoutIsTTY: boolean): ActivityCommandOptions {
  const { contract: contracts = [] } = args
  return {
    clusterPath: toClusterPath(args),
    chains: toChainSelection(args),
    contracts,
    output: toStreamOutputOptions(args, stdoutIsTTY),
    window: toTimeWindowOptions(args),
    activity: toScanOptions(args)
  }
}

/**
 * Write every transaction of the cluster's contracts in the window, decoded,
 * across the chains: a past window in time order, a followed one as each chain
 * reports it until the window ends or the run is interrupted.
 * @param context - The run.
 * @param options - Which cluster, chains, contracts and window, and how to print.
 * @param now - The current time the window's spellings resolve against.
 */
export async function runActivity(
  context: ExplorerContext,
  options: ActivityCommandOptions,
  now: Date = new Date()
): Promise<void> {
  const { output, chains, contracts } = options,
    window = TimeWindow.resolve(options.window, now),
    registry = await context.createRegistry(options.clusterPath)
  log.info(
    `[wex] ${chains.map(chain => ChainKind[chain]).join(", ")} activity ${window.from.toLocaleString()} → ${window.to.toLocaleString()}` +
      (window.follow ? ` (following until then; Ctrl-C stops)` : "")
  )
  let count = 0
  for await (const transaction of PlatformActivity.stream(registry, window, {
    chains,
    contracts,
    activity: { ...options.activity, signal: context.signal },
    createInspector: context.config.createInspector
  })) {
    context.write(toStreamText(output.format, ExplorerRenderer.transaction(output.format, transaction, output.render)))
    count++
  }
  log.info(`[wex] ${count} transaction(s)`)
}

/**
 * The `activity` command.
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createActivityCommand(context: ExplorerContext): CommandModule<object, ActivityArgs> {
  return {
    command: ExplorerCommand.activity,
    describe:
      "Show one decoded timeline of a cluster's contracts across Ethereum, Solana and WIRE in a time window, OPP envelopes included",
    builder: builder => applyActivityArgs(builder).example(ActivityCommandExamples) as Argv<ActivityArgs>,
    handler: args =>
      context.run(ExplorerCommand.activity, () =>
        runActivity(context, toActivityCommandOptions(args, context.config.stdoutIsTTY))
      )
  }
}
