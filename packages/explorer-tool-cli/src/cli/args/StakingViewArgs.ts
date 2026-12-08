import type { NetworkProfile } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import type { Argv } from "yargs"

import { applyNetworkArgs, toNetwork, type NetworkArgs } from "./NetworkArgs.js"
import { applyOutputArgs, toOutputOptions, type OutputArgs, type OutputOptions } from "./OutputArgs.js"
import { applyStakingReadArgs, toStakingReadOptions, type StakingReadArgs, type StakingReadOptions } from "./StakingReadArgs.js"

/** The chains a staking view takes (only Ethereum's views exist; Solana's say so). */
export const StakingChainKinds = [ChainKind.EVM, ChainKind.SVM] as const

/** Parsed flags every staking view takes. */
export interface StakingViewArgs extends NetworkArgs, OutputArgs, StakingReadArgs {
  /** `--chain`: the pool's chain, by its `ChainKind` name (default `EVM`). */
  chain?: keyof typeof ChainKind
}

/** A staking view's run: the network, the chain, the read, and the output. */
export interface StakingViewOptions extends StakingReadOptions {
  /** The network profile. */
  network: NetworkProfile.Named
  /** The pool's chain. */
  chain: ChainKind
  /** How to print. */
  output: OutputOptions
  /** Where the profile's endpoint variables and the cache directory's base are read. */
  environment: NodeJS.ProcessEnv
}

/**
 * Register the flags every staking view takes: the network, the output, the
 * read, and `--chain`.
 *
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyStakingViewArgs(builder: Argv): Argv {
  return applyStakingReadArgs(applyOutputArgs(applyNetworkArgs(builder))).option("chain", {
    type: "string",
    choices: StakingChainKinds.map(kind => ChainKind[kind]),
    describe: `the pool's chain (default ${ChainKind[ChainKind.EVM]}; ${ChainKind[ChainKind.SVM]} is not supported yet)`
  })
}

/**
 * The run the flags describe.
 *
 * @param args - The parsed flags.
 * @param stdoutIsTTY - Whether stdout is a terminal (the colour default).
 * @param environment - Where the profiles file's variable is read.
 * @returns The run's options.
 * @throws {@link ExplorerUsageError} when no network is named.
 */
export function toStakingViewOptions(
  args: StakingViewArgs,
  stdoutIsTTY: boolean,
  environment: NodeJS.ProcessEnv = process.env
): StakingViewOptions {
  const { chain = ChainKind[ChainKind.EVM] as keyof typeof ChainKind } = args
  return {
    ...toStakingReadOptions(args),
    network: toNetwork(args, environment),
    chain: ChainKind[chain],
    output: toOutputOptions(args, stdoutIsTTY),
    environment
  }
}
