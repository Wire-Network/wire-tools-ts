import { ExplorerRenderer } from "@wireio/explorer-shared"
import type { Argv, CommandModule } from "yargs"

import {
  applyGenericArgs,
  applyOutputArgs,
  toGenericOptions,
  toOutputOptions,
  type GenericArgs,
  type GenericOptions,
  type OutputArgs,
  type OutputOptions
} from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { ExplorerCommand } from "./ExplorerCommand.js"

/** Parsed `tx` arguments. */
export interface TransactionArgs extends GenericArgs, OutputArgs {
  /** The transaction hash (EVM), signature (SVM) or id (WIRE). */
  id: string
}

/** A `tx` run. */
export interface TransactionCommandOptions {
  /** The chain, node and interfaces. */
  connection: GenericOptions
  /** How to print. */
  output: OutputOptions
  /** The transaction hash, signature or id. */
  id: string
}

/** The `tx` command line, with its positional id. */
export const TransactionCommandLine = `${ExplorerCommand.tx} <id>`

/** `wex tx --help` examples: each a command line and what it shows. */
export const TransactionCommandExamples: [string, string][] = [
  [
    "$0 tx 0x9c1f… --chain EVM --rpc http://127.0.0.1:8545 --abi OPPInbound.json --abi SyndicationPool.json",
    "an Ethereum transaction: calls, events and errors decoded with every ABI given"
  ],
  ["$0 tx 5Kq3… --chain SVM --rpc http://127.0.0.1:8899 --abi liqsol_core.json", "a Solana transaction by signature"],
  ["$0 tx 3f2a… --chain WIRE --rpc http://127.0.0.1:8888 --json", "a WIRE transaction as JSON"],
  ["$0 tx 0x9c1f… -n hoodi-bdj5", "an Ethereum transaction decoded and labelled with a network profile's deployment"]
]

/**
 * Register the `tx` arguments.
 *
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyTransactionArgs(builder: Argv): Argv {
  return applyOutputArgs(applyGenericArgs(builder)).positional("id", {
    type: "string",
    describe: "the transaction hash (EVM), signature (SVM) or id (WIRE)"
  })
}

/**
 * The run the `tx` arguments describe.
 *
 * @param args - The parsed arguments.
 * @param stdoutIsTTY - Whether stdout is a terminal.
 * @param environment - Where a network profile's variables are read (default the process's).
 * @returns The run's options.
 * @throws {@link ExplorerUsageError} when the arguments name no node or profile, or both.
 */
export function toTransactionCommandOptions(
  args: TransactionArgs,
  stdoutIsTTY: boolean,
  environment: NodeJS.ProcessEnv = process.env
): TransactionCommandOptions {
  return {
    connection: toGenericOptions(args, environment),
    output: toOutputOptions(args, stdoutIsTTY),
    id: args.id
  }
}

/**
 * Decode one transaction and write it.
 *
 * @param context - The run.
 * @param options - Which transaction, where, and how to print it.
 */
export async function runTransaction(context: ExplorerContext, options: TransactionCommandOptions): Promise<void> {
  const { connection, output } = options
  await context.withGenericInspector(connection, [], async ({ inspector }) =>
    context.write(ExplorerRenderer.transaction(output.format, await inspector.transaction(options.id), output.render))
  )
}

/**
 * The `tx` command.
 *
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createTransactionCommand(context: ExplorerContext): CommandModule<object, TransactionArgs> {
  return {
    command: TransactionCommandLine,
    describe:
      "Decode one transaction: calls and their arguments, sender, value, fee, events, errors and the inner call tree",
    builder: builder => applyTransactionArgs(builder).example(TransactionCommandExamples) as Argv<TransactionArgs>,
    handler: args =>
      context.run(ExplorerCommand.tx, () =>
        runTransaction(context, toTransactionCommandOptions(args, context.config.stdoutIsTTY))
      )
  }
}
