import type { EthereumLog } from "@wireio/explorer-shared"

/** A raw log of `address` at `block`, position `index`, in a transaction derived from both. */
export function createLog(address: string, block: number, index = 0): EthereumLog {
  const hex = (value: number) => `0x${value.toString(16)}`
  return {
    address,
    topics: [`0x${"11".repeat(32)}`],
    data: "0x",
    blockNumber: hex(block),
    blockHash: `0x${block.toString(16).padStart(64, "0")}`,
    transactionHash: `0x${(block * 1_000 + index).toString(16).padStart(64, "0")}`,
    transactionIndex: hex(0),
    logIndex: hex(index),
    removed: false
  }
}

/** Twenty-byte addresses, distinct per number. */
export function createAddress(number: number): string {
  return `0x${number.toString(16).padStart(40, "0")}`
}

/** The filter of an `eth_getLogs` request, as a node receives it. */
export interface GetLogsFilter {
  /** The emitters asked for. */
  address: string[]
  /** The first block, a hex quantity. */
  fromBlock: string
  /** The last block, a hex quantity. */
  toBlock: string
}
