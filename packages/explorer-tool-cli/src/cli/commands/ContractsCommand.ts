import { ExplorerRenderer } from "@wireio/explorer-shared"
import type { ChainKind } from "@wireio/opp-typescript-models"
import type { Argv, CommandModule } from "yargs"

import {
  applyChainSelectionArgs,
  applyClusterArgs,
  applyOutputArgs,
  toChainSelection,
  toClusterPath,
  toOutputOptions,
  type ChainSelectionArgs,
  type ClusterArgs,
  type OutputArgs,
  type OutputOptions
} from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { ExplorerCommand } from "./ExplorerCommand.js"

/** Parsed `contracts` flags. */
export interface ContractsArgs extends ClusterArgs, ChainSelectionArgs, OutputArgs {}

/** A `contracts` run. */
export interface ContractsCommandOptions {
  /** The cluster directory. */
  clusterPath: string
  /** The chains to list. */
  chains: ChainKind[]
  /** How to print. */
  output: OutputOptions
}

/** `wex contracts --help` examples: each a command line and what it shows. */
export const ContractsCommandExamples: [string, string][] = [
  ["$0 contracts -d /tmp/wire-cluster", "every contract of the cluster on Ethereum, Solana and WIRE"],
  ["$0 contracts -d /tmp/wire-cluster --chain EVM --json", "the Ethereum contracts as JSON, with proxy implementations"]
]

/**
 * Register the `contracts` flags.
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyContractsArgs(builder: Argv): Argv {
  return applyOutputArgs(applyChainSelectionArgs(applyClusterArgs(builder)))
}

/**
 * The run the `contracts` flags describe.
 * @param args - The parsed flags.
 * @param stdoutIsTTY - Whether stdout is a terminal.
 * @returns The run's options.
 * @throws When no cluster is named.
 */
export function toContractsCommandOptions(args: ContractsArgs, stdoutIsTTY: boolean): ContractsCommandOptions {
  return {
    clusterPath: toClusterPath(args),
    chains: toChainSelection(args),
    output: toOutputOptions(args, stdoutIsTTY)
  }
}

/**
 * List the cluster's contracts: label, address, the interface that decodes it,
 * a proxy's implementation, and the other names it goes by.
 * @param context - The run.
 * @param options - Which cluster and chains, and how to print.
 */
export async function runContracts(context: ExplorerContext, options: ContractsCommandOptions): Promise<void> {
  const { output } = options,
    registry = await context.createRegistry(options.clusterPath)
  context.write(
    ExplorerRenderer.contracts(output.format, options.chains.flatMap(chain => registry.ofChain(chain)), output.render)
  )
}

/**
 * The `contracts` command.
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createContractsCommand(context: ExplorerContext): CommandModule<object, ContractsArgs> {
  return {
    command: ExplorerCommand.contracts,
    describe: "List a cluster's contracts on every chain: address, interface, proxy implementation and other names",
    builder: builder => applyContractsArgs(builder).example(ContractsCommandExamples) as Argv<ContractsArgs>,
    handler: args =>
      context.run(ExplorerCommand.contracts, () =>
        runContracts(context, toContractsCommandOptions(args, context.config.stdoutIsTTY))
      )
  }
}
