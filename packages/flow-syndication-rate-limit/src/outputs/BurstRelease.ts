import type { SysioContracts } from "@wireio/sdk-core"

/** One transaction's releases from the scenario pair's syndication bucket, read from the trace API. */
export interface BurstRelease {
  /** The block holding the transaction. */
  readonly block: number
  /** Its block time in whole seconds: the `last_refill` its bucket tick stamps. */
  readonly lastRefill: SysioContracts.SysioSyndBucketRowType["last_refill"]
  /** Its `logrelease` receipts for the pair, in execution order. */
  readonly receipts: readonly SysioContracts.SysioSyndReleaseReceiptType[]
}
