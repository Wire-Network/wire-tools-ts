import { DefaultConcurrency, MinimumConcurrency, type ActivityOptions } from "@wireio/explorer-shared"
import type { Argv } from "yargs"

import { assertWholeNumber } from "./wholeNumberUtils.js"

/** Parsed flags that tune how transactions in a window are found. */
export interface ScanArgs {
  /**
   * `--direct-only`: EVM, only transactions sent straight to a shown contract or creating it; the others are not
   * traced to find inner calls (each one shown is still traced, to decode it).
   */
  directOnly?: boolean
  /** `--include-onblock`: WIRE, keep the `onblock` transaction of every block. */
  includeOnblock?: boolean
  /** `--poll-ms`: how often a followed window checks for new blocks. */
  pollMs?: number
  /** `--concurrency`: EVM, requests in flight at once while scanning. */
  concurrency?: number
}

/**
 * Register the scan flags of every command that reads a window.
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyScanArgs(builder: Argv): Argv {
  return builder
    .option("direct-only", {
      type: "boolean",
      describe:
        "EVM: only transactions sent straight to a shown contract or creating it (skips tracing the others to find " +
        "inner calls; each one shown is still traced, to decode it)"
    })
    .option("include-onblock", { type: "boolean", describe: "WIRE: keep each block's onblock transaction" })
    .option("poll-ms", { type: "number", describe: "how often a followed window checks for new blocks (default 2000)" })
    .option("concurrency", {
      type: "number",
      describe: `EVM: requests in flight at once while scanning: blocks, receipts, traces (default ${DefaultConcurrency})`
    })
}

/**
 * How the scan flags read a window (the targets and the signal come from the command).
 * @param args - The parsed flags.
 * @returns The scan options.
 * @throws {@link ExplorerUsageError} when `--poll-ms` is not a whole number of at least 1, or
 *   `--concurrency` not one of at least {@link MinimumConcurrency}.
 */
export function toScanOptions(args: ScanArgs): ActivityOptions {
  const { directOnly, includeOnblock, pollMs, concurrency } = args
  return {
    directOnly,
    includeOnblock,
    pollIntervalMs: assertWholeNumber("poll-ms", pollMs, 1),
    concurrency: assertWholeNumber("concurrency", concurrency, MinimumConcurrency)
  }
}
