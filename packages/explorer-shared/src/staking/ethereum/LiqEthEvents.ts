import { ChainKind } from "@wireio/opp-typescript-models"

import { EthereumLog, EthereumLogScanner, type EthereumLogCache } from "../../events/index.js"
import type { ChainInspectorEVM } from "../../inspectors/evm/index.js"
import type { DecodedEvent } from "../../model/index.js"
import type { ContractRegistry } from "../../platform/index.js"
import type { NetworkProfile } from "../../profiles/index.js"

/** Every event a network profile's Ethereum contracts emitted, read through the profile's cache. */
export namespace LiqEthEvents {
  /** Where the events are read from. */
  export interface Source {
    /** The network profile (its deploy block is the first block read). */
    network: NetworkProfile.Named
    /** Its contracts. */
    registry: ContractRegistry
    /** The profile's event cache. */
    logs: EthereumLogCache
  }

  /** One decoded event, with where it was emitted. */
  export interface Located extends DecodedEvent {
    /** The block it was emitted in. */
    block: number
    /** The transaction that emitted it. */
    transactionHash: string
    /** Its position in the block. */
    logIndex: number
  }

  /** The events read: as the node returned them, and decoded. */
  export interface Read {
    /** The raw logs, in block order. */
    raw: EthereumLog[]
    /** The same logs, decoded, in the same order. */
    decoded: Located[]
  }

  /**
   * Every log the registry's Ethereum contracts emitted from the profile's
   * deploy block to `block`, from the cache (blocks up to `finalizedBlock`
   * are cached; later ones are read every time), each decoded.
   *
   * @param source - The profile, its contracts and its cache.
   * @param inspector - Reads the logs and decodes them.
   * @param block - The last block.
   * @param finalizedBlock - The last finalized block.
   * @returns The logs, raw and decoded.
   */
  export async function read(source: Source, inspector: ChainInspectorEVM, block: number, finalizedBlock: number): Promise<Read> {
    const addresses = source.registry.ofChain(ChainKind.EVM).map(contract => contract.address),
      raw = await source.logs.logs(
        new EthereumLogScanner(inspector.provider),
        addresses,
        source.network.profile.ethereum.deployBlock,
        block,
        finalizedBlock
      )
    return {
      raw,
      decoded: raw.map(entry => ({
        ...inspector.decodeLog(entry),
        block: EthereumLog.blockOf(entry),
        transactionHash: entry.transactionHash,
        logIndex: Number(entry.logIndex)
      }))
    }
  }
}
