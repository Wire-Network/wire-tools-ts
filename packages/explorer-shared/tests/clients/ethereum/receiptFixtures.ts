import { ethers } from "ethers"

/** One log a receipt carries, before the node adds where it sits. */
export interface ReceiptLogFields {
  /** The emitter. */
  address: string
  /** The topics. */
  topics: ReadonlyArray<string>
  /** The data. */
  data: string
}

/** What a receipt's JSON is made from. */
export interface ReceiptFields {
  /** The transaction's hash. */
  hash: string
  /** The block's number. */
  block: number
  /** The block's hash; {@link FixtureBlockHash} when it is left out. */
  blockHash?: string
  /** The transaction's position in its block. */
  index?: number
  /** The sender. */
  from: string
  /** The target; `null` for a creation. */
  to: string
  /** The contract a creation deployed. */
  contractAddress?: string
  /** Gas used. */
  gasUsed?: bigint
  /** The effective gas price; the receipt names none when it is left out. */
  gasPrice?: bigint
  /** 1 when it succeeded, 0 when it reverted. */
  status?: number
  /** Its logs. */
  logs?: ReceiptLogFields[]
  /** The blob gas a blob-carrying transaction used. */
  blobGasUsed?: bigint
  /** The blob gas price it paid. */
  blobGasPrice?: bigint
}

/** The hash of every block the fixtures make. */
export const FixtureBlockHash = `0x${"cd".repeat(32)}`
/** An empty logs bloom. */
const EmptyBloom = `0x${"00".repeat(256)}`
/** The type of an EIP-1559 transaction, as hex. */
const DynamicFeeType = "0x2"

/**
 * A receipt as a node sends it in JSON (`eth_getBlockReceipts` answers a list of them).
 *
 * @param fields - What the receipt says.
 * @returns The JSON.
 */
export function receiptJson(fields: ReceiptFields): Record<string, unknown> {
  const {
      hash,
      block,
      blockHash = FixtureBlockHash,
      index = 0,
      from,
      to,
      contractAddress = null,
      gasUsed = 21_000n,
      gasPrice,
      status = 1,
      logs = [],
      blobGasUsed,
      blobGasPrice
    } = fields,
    where = {
      transactionHash: hash,
      transactionIndex: ethers.toQuantity(index),
      blockHash,
      blockNumber: ethers.toQuantity(block)
    }
  return {
    ...where,
    from,
    to,
    contractAddress,
    cumulativeGasUsed: ethers.toQuantity(gasUsed),
    gasUsed: ethers.toQuantity(gasUsed),
    ...(gasPrice != null && { effectiveGasPrice: ethers.toQuantity(gasPrice) }),
    ...(blobGasUsed != null && { blobGasUsed: ethers.toQuantity(blobGasUsed) }),
    ...(blobGasPrice != null && { blobGasPrice: ethers.toQuantity(blobGasPrice) }),
    logs: logs.map((entry, position) => ({
      ...where,
      address: entry.address,
      topics: [...entry.topics],
      data: entry.data,
      logIndex: ethers.toQuantity(position)
    })),
    logsBloom: EmptyBloom,
    status: ethers.toQuantity(status),
    type: DynamicFeeType
  }
}
