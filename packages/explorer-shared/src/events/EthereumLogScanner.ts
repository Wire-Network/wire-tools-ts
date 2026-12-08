import { NestedError, getLogger } from "@wireio/shared"
import { chunk } from "lodash"
import type { ethers } from "ethers"

import { EthereumLog } from "./EthereumLog.js"

const log = getLogger(__filename)

/** What a caller may set on an {@link EthereumLogScanner}. */
export interface EthereumLogScannerOptions {
  /** The most addresses one request names (publicnode refuses more than 10). */
  maxAddresses?: number
  /** The widest block range one request asks for. */
  maxBlockRange?: number
  /** The narrowest range a refused request is split down to before the scan fails. */
  minBlockRange?: number
}

/** The resolved {@link EthereumLogScannerOptions}. */
export interface EthereumLogScannerConfig extends Required<EthereumLogScannerOptions> {}

/**
 * The defaults of an {@link EthereumLogScanner}.
 *
 * @returns The default options.
 */
export function createEthereumLogScannerDefaultOptions(): EthereumLogScannerOptions {
  return {
    maxAddresses: EthereumLogScanner.DefaultMaxAddresses,
    maxBlockRange: EthereumLogScanner.DefaultMaxBlockRange,
    minBlockRange: EthereumLogScanner.DefaultMinBlockRange
  }
}

/**
 * Reads event logs with `eth_getLogs` over a long block range, within what a
 * public node accepts: addresses in groups, ranges that halve when the node
 * refuses one (too many results, too wide) and double again after a success.
 */
export class EthereumLogScanner {
  /** The resolved options. */
  readonly config: EthereumLogScannerConfig

  /**
   * @param provider - The node.
   * @param options - Overrides of {@link createEthereumLogScannerDefaultOptions}.
   */
  constructor(
    private readonly provider: ethers.JsonRpcProvider,
    options: EthereumLogScannerOptions = {}
  ) {
    this.config = { ...createEthereumLogScannerDefaultOptions(), ...options } as EthereumLogScannerConfig
  }

  /**
   * Every log the addresses emitted in a block range, in chain order.
   *
   * @param addresses - The emitting contracts.
   * @param fromBlock - The first block.
   * @param toBlock - The last block (inclusive).
   * @returns The logs.
   * @throws When the node refuses even a {@link EthereumLogScannerConfig.minBlockRange}-block request; the refusal is the cause.
   */
  async scan(addresses: string[], fromBlock: number, toBlock: number): Promise<EthereumLog[]> {
    const groups = chunk([...new Set(addresses.map(address => address.toLowerCase()))], this.config.maxAddresses),
      logs: EthereumLog[] = []
    if (fromBlock > toBlock) return logs
    for (const group of groups) logs.push(...(await this.scanGroup(group, fromBlock, toBlock)))
    return EthereumLog.ordered(logs)
  }

  /** One address group's logs over the range, in adaptive slices. */
  private async scanGroup(addresses: string[], fromBlock: number, toBlock: number): Promise<EthereumLog[]> {
    const logs: EthereumLog[] = [],
      { maxBlockRange, minBlockRange } = this.config
    let from = fromBlock,
      range = maxBlockRange
    while (from <= toBlock) {
      const to = Math.min(from + range - 1, toBlock)
      try {
        logs.push(...(await this.request(addresses, from, to)))
        from = to + 1
        range = Math.min(range * 2, maxBlockRange)
      } catch (error) {
        if (range <= minBlockRange) {
          throw new NestedError(`eth_getLogs refused blocks ${from}-${to} even at ${range} blocks`, {
            cause: error,
            context: { addresses }
          })
        }
        range = Math.max(Math.floor(range / 2), minBlockRange)
        log.debug(`[explorer] eth_getLogs ${from}-${to} refused (${(error as Error).message}); retrying ${range} blocks at a time`)
      }
    }
    return logs
  }

  /** One `eth_getLogs` request. */
  private request(addresses: string[], from: number, to: number): Promise<EthereumLog[]> {
    return this.provider.send(EthereumLogScanner.GetLogsMethod, [
      { address: addresses, fromBlock: EthereumLogScanner.toQuantity(from), toBlock: EthereumLogScanner.toQuantity(to) }
    ]) as Promise<EthereumLog[]>
  }
}

export namespace EthereumLogScanner {
  /** The JSON-RPC method. */
  export const GetLogsMethod = "eth_getLogs"
  /** The most addresses one request names by default (publicnode's limit). */
  export const DefaultMaxAddresses = 10
  /** The widest range by default. */
  export const DefaultMaxBlockRange = 50_000
  /** The narrowest range by default. */
  export const DefaultMinBlockRange = 500

  /**
   * A block number as a JSON-RPC quantity.
   *
   * @param block - The block number.
   * @returns `0x…`.
   */
  export function toQuantity(block: number): string {
    return `0x${block.toString(16)}`
  }
}
