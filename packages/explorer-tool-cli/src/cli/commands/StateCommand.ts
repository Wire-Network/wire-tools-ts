import { ExplorerRenderer, type StateOptions } from "@wireio/explorer-shared"
import type { Argv, CommandModule } from "yargs"

import {
  applyGenericArgs,
  applyOutputArgs,
  applyStateOptionArgs,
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
  /** `--address`: the contract address, program id, account or WIRE account to read; with `-n`, also a contract's name. */
  address: string
}

/** A `state` run: what to read, where, and how to print it. */
export interface StateCommandOptions {
  /** The chain, node and interfaces. */
  connection: GenericOptions
  /** How to print. */
  output: OutputOptions
  /** The contract to read: its address, or through a network profile also its name. */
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
  ["$0 state --chain WIRE --rpc http://127.0.0.1:8888 --address sysio.epoch --table epochstate", "one WIRE table"],
  [
    "$0 state -n hoodi-bdj5 --address StakingModule",
    "a contract of a network profile's deployment, by name: the profile names the node and the ABI"
  ]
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
    describe:
      "the contract address (EVM), program id or account (SVM), or account (WIRE) to read; with -n, also a contract's name"
  })
}

/**
 * The run the `state` flags describe.
 *
 * @param args - The parsed flags.
 * @param stdoutIsTTY - Whether stdout is a terminal.
 * @param environment - Where a network profile's variables are read (default the process's).
 * @returns The run's options.
 * @throws {@link ExplorerUsageError} when the flags name no node or profile, or both.
 */
export function toStateCommandOptions(
  args: StateArgs,
  stdoutIsTTY: boolean,
  environment: NodeJS.ProcessEnv = process.env
): StateCommandOptions {
  return {
    connection: toGenericOptions(args, environment),
    output: toStateOutputOptions(toOutputOptions(args, stdoutIsTTY), args),
    target: args.address,
    state: toStateOptions(args)
  }
}

/**
 * Read a contract's current state and write it. Through a network profile the
 * state is read at the block the profile's deployment is resolved at, the one
 * each proxy's implementation, and so the ABI decoding it, was matched at.
 *
 * @param context - The run.
 * @param options - What to read, where, and how to print it.
 * @throws When the target names no contract, or several.
 */
export async function runState(context: ExplorerContext, options: StateCommandOptions): Promise<void> {
  const { connection, output, target } = options
  await context.withGenericInspector(connection, [target], async ({ inspector, targets, registry }) => {
    const state = { ...options.state, ...(registry != null && { block: registry.block }) }
    context.write(
      ExplorerRenderer.state(output.format, await inspector.state(assertStateTarget(target, targets), state), output.render)
    )
  })
}

/**
 * The one address a `state` target names.
 *
 * @param target - The `--address` value.
 * @param targets - The addresses it names.
 * @returns The address.
 * @throws When it names several contracts: an artifact alias several of a profile's contracts share.
 */
export function assertStateTarget(target: string, targets: string[]): string {
  if (targets.length !== 1) {
    throw new Error(`"${target}" names ${targets.length} contracts (${targets.join(", ")}); name one by its address`)
  }
  return targets[0]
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
