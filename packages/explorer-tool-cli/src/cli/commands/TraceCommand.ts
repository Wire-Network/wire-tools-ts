import { getLogger } from "@wireio/cluster-tool"
import { ExplorerRenderer, OppFollower, PlatformTrace } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import type { Argv, CommandModule } from "yargs"

import {
  applyClusterArgs,
  applyOutputArgs,
  PlatformChainNames,
  toClusterPath,
  toOutputOptions,
  type ClusterArgs,
  type OutputArgs,
  type OutputOptions
} from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { ExplorerUsageError } from "../exit/index.js"
import { ExplorerCommand } from "./ExplorerCommand.js"

const log = getLogger(__filename)

/** Parsed `trace` arguments. */
export interface TraceArgs extends ClusterArgs, OutputArgs {
  /** The transaction hash (Ethereum), signature (Solana) or id (WIRE). */
  id: string
  /** `--chain`: the chain, by `ChainKind` name, when the id's form does not say. */
  chain?: keyof typeof ChainKind
  /** `--follow`: follow the transaction's data through OPP to the next chain. */
  follow?: boolean
  /** `--hops`: with `--follow`, how many OPP hops to follow. */
  hops?: number
}

/** A `trace` run. */
export interface TraceCommandOptions {
  /** The cluster directory. */
  clusterPath: string
  /** The transaction hash, signature or id. */
  id: string
  /** The chain, when named; otherwise told from the id. */
  chain?: ChainKind
  /** Whether to follow the transaction's data through OPP. */
  follow: boolean
  /** When following, how many hops. */
  maxHops: number
  /** How to print. */
  output: OutputOptions
}

/** The `trace` command line, with its positional id. */
export const TraceCommandLine = `${ExplorerCommand.trace} <id>`

/** `wex trace --help` examples: each a command line and what it shows. */
export const TraceCommandExamples: [string, string][] = [
  [
    "$0 trace 0x9c1f… -d /tmp/wire-cluster",
    "an Ethereum transaction with every contract labelled and every OPP envelope decoded"
  ],
  ["$0 trace 3f2a… -d /tmp/wire-cluster", "a WIRE transaction (64 hex digits) with its inline actions"],
  ["$0 trace 5Kq3… -d /tmp/wire-cluster --json", "a Solana transaction (base58 signature) as JSON"],
  [
    "$0 trace 3f2a… -d /tmp/wire-cluster --follow",
    "then the OPP envelope that carried its data to another chain, and the transactions that delivered it there"
  ],
  ["$0 trace 0x9c1f… -d /tmp/wire-cluster --follow --hops 2", "two hops: there, and on to the chain the delivery sent to next"]
]

/**
 * Register the `trace` arguments.
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyTraceArgs(builder: Argv): Argv {
  return applyOutputArgs(applyClusterArgs(builder))
    .positional("id", {
      type: "string",
      describe: "the transaction: 0x + 64 hex digits (Ethereum), a base58 signature (Solana) or 64 hex digits (WIRE)"
    })
    .option("chain", {
      type: "string",
      choices: PlatformChainNames,
      describe: "the chain, when the id's form does not say (default: told from the id)"
    })
    .option("follow", {
      type: "boolean",
      describe:
        "follow the transaction's data through OPP: the envelope that carried it, and the transactions that delivered (and dispatched) it on the next chain"
    })
    .option("hops", {
      type: "number",
      implies: "follow",
      describe: `with --follow: how many OPP hops to follow (default ${OppFollower.DefaultMaxHops})`
    })
}

/**
 * The run the `trace` arguments describe.
 * @param args - The parsed arguments.
 * @param stdoutIsTTY - Whether stdout is a terminal.
 * @returns The run's options.
 * @throws When no cluster is named.
 */
export function toTraceCommandOptions(args: TraceArgs, stdoutIsTTY: boolean): TraceCommandOptions {
  const { id, chain, follow = false, hops: maxHops = OppFollower.DefaultMaxHops } = args
  if (!Number.isInteger(maxHops) || maxHops < 1) throw new ExplorerUsageError(`--hops must be a whole number of at least 1, got ${maxHops}`)
  return {
    clusterPath: toClusterPath(args),
    id,
    chain: chain == null ? undefined : ChainKind[chain],
    follow,
    maxHops,
    output: toOutputOptions(args, stdoutIsTTY)
  }
}

/**
 * Find one transaction on its chain, decode it with the cluster's interfaces
 * and labels, OPP envelopes included, and write it — or, when following, write
 * it with each OPP hop its data took: the envelope, and the transactions that
 * delivered and dispatched it on the next chain.
 * @param context - The run.
 * @param options - Which cluster and transaction, whether to follow, and how to print.
 */
export async function runTrace(context: ExplorerContext, options: TraceCommandOptions): Promise<void> {
  const { output, follow, maxHops } = options,
    registry = await context.createRegistry(options.clusterPath),
    { createInspector } = context.config,
    transaction = await PlatformTrace.transaction(registry, options.id, { chain: options.chain, createInspector })
  if (!follow) {
    context.write(ExplorerRenderer.transaction(output.format, transaction, output.render))
    return
  }
  log.info(`[wex] following ${transaction.id} through OPP, up to ${maxHops} hop(s)`)
  const trace = await OppFollower.follow(registry, transaction, { maxHops, createInspector, signal: context.signal })
  log.info(`[wex] ${trace.hops.length} hop(s), ${trace.unresolved.length} payload(s) not followed`)
  context.write(ExplorerRenderer.trace(output.format, trace, output.render))
}

/**
 * The `trace` command.
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createTraceCommand(context: ExplorerContext): CommandModule<object, TraceArgs> {
  return {
    command: TraceCommandLine,
    describe:
      "Decode one of a cluster's transactions on whichever chain it belongs to, contracts labelled and OPP envelopes decoded",
    builder: builder => applyTraceArgs(builder).example(TraceCommandExamples) as Argv<TraceArgs>,
    handler: args =>
      context.run(ExplorerCommand.trace, () => runTrace(context, toTraceCommandOptions(args, context.config.stdoutIsTTY)))
  }
}
