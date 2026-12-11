import { eachSeries, getLogger } from "@wireio/cluster-tool"
import {
  ExplorerRenderer,
  PlatformActivity,
  TimeWindow,
  type ActivityOptions,
  type RegisteredContract,
  type ClusterContractRegistry,
  type StateOptions,
  type TimeWindowOptions
} from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import type { Argv, CommandModule } from "yargs"

import {
  applyClusterArgs,
  applyOutputArgs,
  applyScanArgs,
  applyStateOptionArgs,
  applyWindowArgs,
  toClusterPath,
  toScanOptions,
  toStateOptions,
  toStateOutputOptions,
  toStreamOutputOptions,
  toStreamText,
  toTimeWindowOptions,
  type ClusterArgs,
  type OutputArgs,
  type OutputOptions,
  type ScanArgs,
  type StateOptionArgs,
  type WindowArgs
} from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { ExplorerCommand } from "./ExplorerCommand.js"

const log = getLogger(__filename)

/** Parsed `inspect` arguments. */
export interface InspectArgs extends ClusterArgs, OutputArgs, StateOptionArgs, WindowArgs, ScanArgs {
  /** The contract: a name, alias or address from `wex contracts`. */
  contract: string
}

/** An `inspect` run. */
export interface InspectCommandOptions {
  /** The cluster directory. */
  clusterPath: string
  /** The contract's name, alias or address. */
  contract: string
  /** How to print; JSON is one document per line. */
  output: OutputOptions
  /** What of the state to read. */
  state: StateOptions
  /** The window of transactions to show after the state, unresolved; none shows the state alone. */
  window?: TimeWindowOptions
  /** How the window is read (the targets and the signal come from the run). */
  activity: ActivityOptions
}

/** The `inspect` command line, with its positional contract. */
export const InspectCommandLine = `${ExplorerCommand.inspect} <contract>`

/** `wex inspect --help` examples: each a command line and what it shows. */
export const InspectCommandExamples: [string, string][] = [
  ["$0 inspect OPPInbound -d /tmp/wire-cluster", "an Ethereum contract's views, read through its proxy's ABI"],
  [
    "$0 inspect sysio.epoch -d /tmp/wire-cluster --table epochstate --from -10m --to now",
    "a WIRE table, then the contract's transactions in the last 10 minutes"
  ],
  ["$0 inspect liqsol_core -d /tmp/wire-cluster --limit 3 --for 2m", "a Solana program's accounts, then 2 minutes of its activity, live"]
]

/**
 * Register the `inspect` arguments.
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyInspectArgs(builder: Argv): Argv {
  return applyScanArgs(applyWindowArgs(applyStateOptionArgs(applyOutputArgs(applyClusterArgs(builder))))).positional(
    "contract",
    { type: "string", describe: "the contract: a name, alias or address (wex contracts lists them)" }
  )
}

/**
 * The run the `inspect` arguments describe.
 * @param args - The parsed arguments.
 * @param stdoutIsTTY - Whether stdout is a terminal.
 * @returns The run's options.
 * @throws When no cluster is named.
 */
export function toInspectCommandOptions(args: InspectArgs, stdoutIsTTY: boolean): InspectCommandOptions {
  const window = toTimeWindowOptions(args)
  return {
    clusterPath: toClusterPath(args),
    contract: args.contract,
    output: toStateOutputOptions(toStreamOutputOptions(args, stdoutIsTTY), args),
    state: toStateOptions(args),
    window: Object.values(window).some(spelling => spelling != null) ? window : undefined,
    activity: toScanOptions(args)
  }
}

/**
 * Write the current state of every contract the name refers to, then, when a
 * window is given, the decoded transactions of those contracts in it.
 * @param context - The run.
 * @param options - Which cluster and contract, what to read, and how to print.
 * @param now - The current time the window's spellings resolve against.
 * @throws When the name refers to no contract of the cluster, or its chain's node did not answer.
 */
export async function runInspect(
  context: ExplorerContext,
  options: InspectCommandOptions,
  now: Date = new Date()
): Promise<void> {
  const registry = await context.createRegistry(options.clusterPath),
    contracts = PlatformActivity.assertContracts(registry, [options.contract])
  await eachSeries(contracts, contract => writeState(context, registry, contract, options))
  if (options.window == null) return
  const window = TimeWindow.resolve(options.window, now)
  log.info(
    `[wex] ${options.contract} activity ${window.from.toLocaleString()} → ${window.to.toLocaleString()}` +
      (window.follow ? ` (following until then; Ctrl-C stops)` : "")
  )
  let count = 0
  for await (const transaction of PlatformActivity.stream(registry, window, {
    contracts: [options.contract],
    activity: { ...options.activity, signal: context.signal },
    createInspector: context.config.createInspector
  })) {
    context.write(
      toStreamText(options.output.format, ExplorerRenderer.transaction(options.output.format, transaction, options.output.render))
    )
    count++
  }
  log.info(`[wex] ${count} transaction(s)`)
}

/**
 * Read one contract's state through its chain's node and write it.
 * @param context - The run.
 * @param registry - The cluster's contracts, interfaces and endpoints.
 * @param contract - The contract.
 * @param options - What to read and how to print.
 */
async function writeState(
  context: ExplorerContext,
  registry: ClusterContractRegistry,
  contract: RegisteredContract,
  options: InspectCommandOptions
): Promise<void> {
  const { output } = options,
    inspector = context.createInspector(contract.chain, registry.assertEndpoint(contract.chain), registry.interfaces)
  log.debug(`[wex] reading ${ChainKind[contract.chain]} ${contract.label} (${contract.address})`)
  try {
    context.write(
      toStreamText(output.format, ExplorerRenderer.state(output.format, await inspector.state(contract.address, options.state), output.render))
    )
  } finally {
    inspector.close()
  }
}

/**
 * The `inspect` command.
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createInspectCommand(context: ExplorerContext): CommandModule<object, InspectArgs> {
  return {
    command: InspectCommandLine,
    describe:
      "Show one of a cluster's contracts by name: its current state, then its decoded transactions when a window is given",
    builder: builder => applyInspectArgs(builder).example(InspectCommandExamples) as Argv<InspectArgs>,
    handler: args =>
      context.run(ExplorerCommand.inspect, () =>
        runInspect(context, toInspectCommandOptions(args, context.config.stdoutIsTTY))
      )
  }
}
