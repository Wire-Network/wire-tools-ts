import { ExplorerRenderer, type StateOptions } from "@wireio/explorer-shared"
import type { Argv, CommandModule } from "yargs"

import {
  applyGenericArgs,
  applyOutputArgs,
  applyStateOptionArgs,
  loadInterfaces,
  toGenericOptions,
  toOutputOptions,
  toStateOptions,
  toStateOutputOptions,
  type GenericArgs,
  type GenericOptions,
  type OutputArgs,
  type OutputOptions,
  type StateOptionArgs
} from "../args/index.js"
import type { ExplorerContext } from "../context/index.js"
import { ExplorerCommand } from "./ExplorerCommand.js"

/** Parsed `state` flags. */
export interface StateArgs extends GenericArgs, OutputArgs, StateOptionArgs {
  /** `--address`: the contract address, program id, account or WIRE account to read. */
  address: string
}

/** A `state` run: what to read, where, and how to print it. */
export interface StateCommandOptions {
  /** The chain, node and interfaces. */
  connection: GenericOptions
  /** How to print. */
  output: OutputOptions
  /** The contract to read. */
  target: string
  /** What to read of it. */
  state: StateOptions
}

/** `wex state --help` examples: each a command line and what it shows. */
export const StateCommandExamples: [string, string][] = [
  [
    "$0 state --chain EVM --rpc http://127.0.0.1:8545 --address 0x5FbD… --abi OPPInbound.json",
    "every argument-less view function of an Ethereum contract"
  ],
  [
    "$0 state --chain EVM --rpc http://127.0.0.1:8545 --address 0x5FbD… --abi LiqEthToken.json --call 'balanceOf(0xf39F…)'",
    "one view call with arguments"
  ],
  [
    "$0 state --chain SVM --rpc http://127.0.0.1:8899 --address <program id> --abi liqsol_core.json --limit 5",
    "the accounts a Solana program owns, at most 5 of each type"
  ],
  ["$0 state --chain WIRE --rpc http://127.0.0.1:8888 --address sysio.epoch --table epochstate", "one WIRE table"]
]

/**
 * Register the `state` flags.
 *
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyStateArgs(builder: Argv): Argv {
  return applyStateOptionArgs(applyOutputArgs(applyGenericArgs(builder))).option("address", {
    type: "string",
    demandOption: true,
    describe: "the contract address (EVM), program id or account (SVM), or account (WIRE) to read"
  })
}

/**
 * The run the `state` flags describe.
 *
 * @param args - The parsed flags.
 * @param stdoutIsTTY - Whether stdout is a terminal.
 * @returns The run's options.
 */
export function toStateCommandOptions(args: StateArgs, stdoutIsTTY: boolean): StateCommandOptions {
  return {
    connection: toGenericOptions(args),
    output: toStateOutputOptions(toOutputOptions(args, stdoutIsTTY), args),
    target: args.address,
    state: toStateOptions(args)
  }
}

/**
 * Read a contract's current state and write it.
 *
 * @param context - The run.
 * @param options - What to read, where, and how to print it.
 */
export async function runState(context: ExplorerContext, options: StateCommandOptions): Promise<void> {
  const { connection, output, target } = options,
    inspector = context.createInspector(connection.chain, connection.endpoint, loadInterfaces(connection, target))
  try {
    context.write(ExplorerRenderer.state(output.format, await inspector.state(target, options.state), output.render))
  } finally {
    inspector.close()
  }
}

/**
 * The `state` command.
 *
 * @param context - The run.
 * @returns The yargs command module.
 */
export function createStateCommand(context: ExplorerContext): CommandModule<object, StateArgs> {
  return {
    command: ExplorerCommand.state,
    describe: "Read a contract's current state: EVM view functions, SVM program accounts, or WIRE tables",
    builder: builder => applyStateArgs(builder).example(StateCommandExamples) as Argv<StateArgs>,
    handler: args =>
      context.run(ExplorerCommand.state, () =>
        runState(context, toStateCommandOptions(args, context.config.stdoutIsTTY))
      )
  }
}
