import { getLogger } from "@wireio/cluster-tool"
import { ExplorerRenderer, TimeWindow, type ActivityOptions, type TimeWindowOptions } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import type { Argv, CommandModule } from "yargs"

import {
  applyGenericArgs,
  applyOutputArgs,
  applyScanArgs,
  applyWindowArgs,
  toGenericOptions,
  toScanOptions,
  toStreamOutputOptions,
  toStreamText,
  toTimeWindowOptions,
  type GenericArgs,
  type GenericOptions,
  type OutputArgs,
  type OutputOptions,
  type ScanArgs,
  type WindowArgs
} from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { ExplorerCommand } from "./ExplorerCommand.js"

const log = getLogger(__filename)

/** Parsed `history` flags. */
export interface HistoryArgs extends GenericArgs, OutputArgs, WindowArgs, ScanArgs {
  /** `--address`: the contracts to show, repeatable (required on SVM); with `-n`, also contract names. */
  address?: string[]
}

/** A `history` run. */
export interface HistoryCommandOptions {
  /** The chain, node and interfaces. */
  connection: GenericOptions
  /** How to print; JSON is one document per line. */
  output: OutputOptions
  /** The window, unresolved. */
  window: TimeWindowOptions
  /**
   * What to scan (the signal comes from the run). Through a network profile the
   * targets may be contract names, and none means every contract of its deployment.
   */
  activity: ActivityOptions
}

/** `wex history --help` examples: each a command line and what it shows. */
export const HistoryCommandExamples: [string, string][] = [
  [
    "$0 history --chain EVM --rpc http://127.0.0.1:8545 --address 0x5FbD… --abi OPPInbound.json --from 18:35 --to 18:45",
    "what reached an Ethereum contract between 18:35 and 18:45 today, inner calls included"
  ],
  ["$0 history --chain WIRE --rpc http://127.0.0.1:8888 --address sysio.msgch --for 5m", "the next 5 minutes of a WIRE contract, live"],
  [
    "$0 history --chain SVM --rpc http://127.0.0.1:8899 --address <program id> --abi liqsol_core.json --from -10m --to now --json",
    "the last 10 minutes of a Solana program as JSON Lines"
  ],
  [
    "$0 history -n mainnet --address LiqEthToken --from -1h --to now",
    "the last hour of a network profile's contract, by name, decoded and labelled with the profile's deployment"
  ],
  ["$0 history -n hoodi-bdj5 --from -10m --to now", "the last 10 minutes of every contract of a network profile's deployment"]
]

/**
 * Register the `history` flags.
 *
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyHistoryArgs(builder: Argv): Argv {
  return applyScanArgs(applyWindowArgs(applyOutputArgs(applyGenericArgs(builder)))).option("address", {
    type: "string",
    array: true,
    describe:
      "a contract to show transactions of, repeatable (EVM: also reached through an inner call or event; SVM: required); " +
      "with -n, also a contract's name, and by default every contract of the profile's deployment"
  })
}

/**
 * The run the `history` flags describe.
 *
 * @param args - The parsed flags.
 * @param stdoutIsTTY - Whether stdout is a terminal.
 * @param environment - Where a network profile's variables are read (default the process's).
 * @returns The run's options.
 * @throws {@link ExplorerUsageError} when the flags name no node or profile, or both.
 */
export function toHistoryCommandOptions(
  args: HistoryArgs,
  stdoutIsTTY: boolean,
  environment: NodeJS.ProcessEnv = process.env
): HistoryCommandOptions {
  const { address: targets = [] } = args
  return {
    connection: toGenericOptions(args, environment),
    output: toStreamOutputOptions(args, stdoutIsTTY),
    window: toTimeWindowOptions(args),
    activity: { targets, ...toScanOptions(args) }
  }
}

/**
 * Write every transaction in the window as it is decoded; a window that ends in
 * the future is followed until it ends or the run is interrupted. Through a
 * network profile with no `--address`, the window is that of every contract of
 * the profile's deployment; a deployment without contracts has none to show,
 * which is logged, and the chain is not read.
 *
 * @param context - The run.
 * @param options - Where, when, what and how to print.
 * @param now - The current time the window's spellings resolve against.
 * @throws When an `--address` names no contract of the profile's deployment.
 */
export async function runHistory(
  context: ExplorerContext,
  options: HistoryCommandOptions,
  now: Date = new Date()
): Promise<void> {
  const { connection, output } = options,
    window = TimeWindow.resolve(options.window, now),
    { targets: queries = [] } = options.activity
  log.info(
    `[wex] ${ChainKind[connection.chain]} history ${window.from.toLocaleString()} → ${window.to.toLocaleString()}` +
      (window.follow ? ` (following until then; Ctrl-C stops)` : "")
  )
  let count = 0
  await context.withGenericInspector(connection, queries, async ({ inspector, targets, registry }) => {
    const scanned = targets.length > 0 || registry == null ? targets : registry.contracts.map(({ address }) => address)
    // An empty target list reads every transaction: a deployment's none must not.
    if (registry != null && scanned.length === 0) {
      log.warn(`[wex] network profile ${registry.network.name}'s deployment lists no contracts; there is no history to show`)
      return
    }
    for await (const transaction of inspector.activity(window, { ...options.activity, targets: scanned, signal: context.signal })) {
      context.write(toStreamText(output.format, ExplorerRenderer.transaction(output.format, transaction, output.render)))
      count++
    }
  })
  log.info(`[wex] ${count} transaction(s)`)
}

/**
 * The `history` command.
 *
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createHistoryCommand(context: ExplorerContext): CommandModule<object, HistoryArgs> {
  return {
    command: ExplorerCommand.history,
    describe:
      "Show the decoded transactions in a time window (--from/--to, or --for to follow the next stretch live)",
    builder: builder => applyHistoryArgs(builder).example(HistoryCommandExamples) as Argv<HistoryArgs>,
    handler: args =>
      context.run(ExplorerCommand.history, () =>
        runHistory(context, toHistoryCommandOptions(args, context.config.stdoutIsTTY))
      )
  }
}
