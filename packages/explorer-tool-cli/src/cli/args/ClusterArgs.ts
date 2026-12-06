import Path from "node:path"

import { ClusterContractRegistry } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import type { Argv } from "yargs"

import { ExplorerUsageError } from "../exit/index.js"

/** Parsed flags of a platform command: the cluster it reads. */
export interface ClusterArgs {
  /** `-d` / `--cluster-path`: the cluster directory (default `$WIRE_CLUSTER_PATH`). */
  clusterPath?: string
}

/** Parsed `--chain` of a platform command that reads several chains. */
export interface ChainSelectionArgs {
  /** `--chain`: the chains to read, by `ChainKind` name, repeatable (default every chain). */
  chain?: (keyof typeof ChainKind)[]
}

/** The environment variable a platform command's cluster path falls back to (the harness's own). */
export const ClusterPathEnvironmentVariable = "WIRE_CLUSTER_PATH"

/** The names `--chain` accepts on a platform command. */
export const PlatformChainNames = ClusterContractRegistry.Chains.map(chain => ChainKind[chain])

/**
 * Register the cluster flag every platform command takes.
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyClusterArgs(builder: Argv): Argv {
  return builder.option("cluster-path", {
    alias: "d",
    type: "string",
    describe: `the cluster directory, which holds cluster-config.json (default $${ClusterPathEnvironmentVariable})`
  })
}

/**
 * Register a repeatable `--chain` that narrows a platform command to some chains.
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyChainSelectionArgs(builder: Argv): Argv {
  return builder.option("chain", {
    type: "string",
    array: true,
    choices: PlatformChainNames,
    describe: "only this chain, repeatable (default every chain of the cluster)"
  })
}

/**
 * The cluster directory the flags name, absolute.
 * @param args - The parsed flags.
 * @param environment - Where `$WIRE_CLUSTER_PATH` is read (default the process's).
 * @returns The directory.
 * @throws {@link ExplorerUsageError} when neither the flag nor the variable names one.
 */
export function toClusterPath(args: ClusterArgs, environment: NodeJS.ProcessEnv = process.env): string {
  const { clusterPath = environment[ClusterPathEnvironmentVariable] } = args
  if (clusterPath == null || clusterPath === "")
    throw new ExplorerUsageError(`name the cluster with -d <cluster-path> or $${ClusterPathEnvironmentVariable}`)
  return Path.resolve(clusterPath)
}

/**
 * The chains a `--chain` selection names.
 * @param args - The parsed flags.
 * @returns The chains, in the registry's order; every chain when none is named.
 */
export function toChainSelection(args: ChainSelectionArgs): ChainKind[] {
  const { chain: names = [] } = args,
    named = names.map(name => ChainKind[name])
  return ClusterContractRegistry.Chains.filter(chain => named.length === 0 || named.includes(chain))
}
