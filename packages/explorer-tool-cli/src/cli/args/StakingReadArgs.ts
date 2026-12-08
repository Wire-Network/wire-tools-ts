import { LiqEthReader, type StakingInspector } from "@wireio/explorer-shared"
import type { Argv } from "yargs"

/** Parsed flags of a command that reads a staking deployment at one block. */
export interface StakingReadArgs {
  /** `--block`: the block to read at (default a few below the latest). */
  block?: number
  /** `--refresh`: rebuild the profile's event cache from the deploy block. */
  refresh?: boolean
  /** `--concurrency`: reads in flight at once. */
  concurrency?: number
}

/** How a staking deployment is read. */
export interface StakingReadOptions {
  /** The block and the reads in flight. */
  read: StakingInspector.ReadOptions
  /** Whether to rebuild the event cache first. */
  refresh: boolean
}

/**
 * Register the flags of a staking read: `--block`, `--refresh`, `--concurrency`.
 *
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyStakingReadArgs(builder: Argv): Argv {
  return builder
    .option("block", { type: "number", describe: `the block to read at (default ${LiqEthReader.PinDepth} below the latest)` })
    .option("refresh", { type: "boolean", describe: "rebuild the profile's event cache from the deploy block" })
    .option("concurrency", { type: "number", describe: `reads in flight at once (default ${LiqEthReader.DefaultConcurrency})` })
}

/**
 * The read the flags describe.
 *
 * @param args - The parsed flags.
 * @returns The block, the reads in flight, and whether to refresh the cache.
 */
export function toStakingReadOptions(args: StakingReadArgs): StakingReadOptions {
  const { block, concurrency, refresh = false } = args
  return { read: { block, concurrency }, refresh }
}
