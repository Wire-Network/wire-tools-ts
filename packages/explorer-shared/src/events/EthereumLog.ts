import { SchemaCodec } from "@wireio/cluster-tool-shared"
import { z } from "zod"

/** A `0x`-prefixed hex quantity or data string, as JSON-RPC spells them. */
const HexPattern = /^0x[0-9a-fA-F]*$/

/** One event log exactly as `eth_getLogs` returns it (the cache stores it unchanged). */
export const EthereumLogSchema = z.object({
  /** The emitting contract. */
  address: z.string().regex(HexPattern),
  /** The topics: the event signature hash first, then the indexed arguments. */
  topics: z.array(z.string().regex(HexPattern)),
  /** The non-indexed arguments, ABI-encoded. */
  data: z.string().regex(HexPattern),
  /** The block number, hex. */
  blockNumber: z.string().regex(HexPattern),
  /** The block hash. */
  blockHash: z.string().regex(HexPattern),
  /** The transaction hash. */
  transactionHash: z.string().regex(HexPattern),
  /** The transaction's position in its block, hex. */
  transactionIndex: z.string().regex(HexPattern),
  /** The log's position in its block, hex. */
  logIndex: z.string().regex(HexPattern),
  /** Whether a reorganization removed the log. */
  removed: z.boolean().optional()
})

/** One event log as `eth_getLogs` returns it. */
export type EthereumLog = z.infer<typeof EthereumLogSchema>

/** Validating codec for {@link EthereumLogSchema} (one JSON line per log in the cache). */
export const EthereumLogCodec = SchemaCodec.create<EthereumLog>(EthereumLogSchema)

/** Ordering and identity of {@link EthereumLog}s. */
export namespace EthereumLog {
  /**
   * A log's block number.
   *
   * @param log - The log.
   * @returns Its block number.
   */
  export function blockOf(log: EthereumLog): number {
    return Number(log.blockNumber)
  }

  /**
   * A log's identity: its transaction and position.
   *
   * @param log - The log.
   * @returns `<transaction hash>:<log index>`.
   */
  export function keyOf(log: EthereumLog): string {
    return `${log.transactionHash.toLowerCase()}:${Number(log.logIndex)}`
  }

  /**
   * Logs in chain order (block, then position), each once.
   *
   * @param logs - Logs in any order, possibly repeated.
   * @returns The sorted, unique logs.
   */
  export function ordered(logs: EthereumLog[]): EthereumLog[] {
    const unique = new Map(logs.map(log => [keyOf(log), log]))
    return [...unique.values()].sort(
      (left, right) => blockOf(left) - blockOf(right) || Number(left.logIndex) - Number(right.logIndex)
    )
  }
}
