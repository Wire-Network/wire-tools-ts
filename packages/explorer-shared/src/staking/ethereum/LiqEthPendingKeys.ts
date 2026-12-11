import Assert from "node:assert"

import { getLogger } from "@wireio/shared"
import { ethers } from "ethers"

import { EthereumArtifactIndex, type EthereumStorageLayout, type EthereumStorageType } from "../../platform/index.js"
import { LiqEthContract } from "./LiqEthContract.js"
import type { LiqEthDeployment } from "./LiqEthDeployment.js"

const log = getLogger(__filename)

/**
 * KeyBondManager's pending-key queue: the `keccak256(pubkey)` digests of the
 * registered keys waiting for a deposit, in deposit order. The contract keeps
 * them in a `Bytes32DoublyLinkedList` and exposes only its length, so the
 * queue is read from storage, at the slots the contract's compiled storage
 * layout gives.
 */
export namespace LiqEthPendingKeys {
  /** The state variable holding the queue. */
  export const ListVariable = "pendingKeys"
  /** The list's member mapping each digest to its node. */
  export const NodesMember = "_nodes"
  /** The list's first digest. */
  export const HeadMember = "_head"
  /** The list's length. */
  export const LengthMember = "_length"
  /** A node's member holding the next digest. */
  export const NextMember = "_next"
  /** The most digests a walk follows before deciding the list is corrupt. */
  export const MaxWalk = 100_000

  /** Where the queue lives in storage. */
  export interface Layout {
    /** The base slot of the `_nodes` mapping. */
    nodesSlot: bigint
    /** The slot of `_head`. */
    headSlot: bigint
    /** The slot of `_length`. */
    lengthSlot: bigint
    /** `_next`'s slot within a node. */
    nextOffset: bigint
  }

  /** A deployment's queue: the snapshot, the slots it was read at, and the artifact that gave them. */
  export interface DeploymentRead {
    /** The queue. */
    snapshot: Snapshot
    /** The slots read. */
    layout: Layout
    /** The KeyBondManager artifact whose storage layout gave the slots. */
    interfaceName: string
  }

  /** The queue as read at one block. */
  export interface Snapshot {
    /** The digests, front first. */
    pubkeyHashes: string[]
    /** The length the list records (equal to `pubkeyHashes.length` for a sound list). */
    length: number
  }

  /**
   * The queue's slots, from KeyBondManager's storage layout.
   *
   * @param storageLayout - The layout (`EthereumArtifactIndex.readStorageLayout`).
   * @returns The slots.
   * @throws When the layout has no `pendingKeys` list of the expected shape.
   */
  export function layoutOf(storageLayout: EthereumStorageLayout): Layout {
    const variable = storageLayout.storage.find(entry => entry.label === ListVariable)
    Assert.ok(variable != null, `the storage layout has no ${ListVariable}`)
    const list = storageLayout.types[variable.type],
      base = BigInt(variable.slot),
      nodes = assertMember(list, NodesMember),
      node = storageLayout.types[storageLayout.types[nodes.type]?.value ?? ""]
    return {
      nodesSlot: base + BigInt(nodes.slot),
      headSlot: base + BigInt(assertMember(list, HeadMember).slot),
      lengthSlot: base + BigInt(assertMember(list, LengthMember).slot),
      nextOffset: BigInt(assertMember(node, NextMember).slot)
    }
  }

  /**
   * The queue at a block: `_head`, then each node's `_next`, until the zero digest.
   *
   * @param provider - The node.
   * @param address - KeyBondManager.
   * @param layout - Its slots ({@link layoutOf}).
   * @param block - The block to read at.
   * @returns The digests, front first, and the recorded length.
   * @throws When the walk passes {@link MaxWalk} digests or revisits one (a corrupt list).
   */
  export async function read(
    provider: ethers.JsonRpcProvider,
    address: string,
    layout: Layout,
    block: number
  ): Promise<Snapshot> {
    const slot = (index: bigint) => provider.getStorage(address, index, block),
      length = Number(BigInt(await slot(layout.lengthSlot))),
      pubkeyHashes: string[] = [],
      seen = new Set<string>()
    let current = await slot(layout.headSlot)
    while (BigInt(current) !== 0n) {
      Assert.ok(!seen.has(current) && pubkeyHashes.length < MaxWalk, `${ListVariable} at ${address} loops at ${current}`)
      seen.add(current)
      pubkeyHashes.push(current)
      current = await slot(nodeSlot(layout, current) + layout.nextOffset)
    }
    return { pubkeyHashes, length }
  }

  /**
   * A deployment's queue at a block, from KeyBondManager's storage at the slots
   * its artifact's storage layout gives. A length that disagrees with the
   * digests the links hold is logged.
   *
   * @param provider - The node.
   * @param deployment - The deployment.
   * @param block - The block to read at.
   * @returns The queue; `undefined` when the deployment has no KeyBondManager.
   */
  export async function readDeployment(
    provider: ethers.JsonRpcProvider,
    deployment: LiqEthDeployment,
    block: number
  ): Promise<DeploymentRead> {
    if (!deployment.has(LiqEthContract.KeyBondManager)) return undefined
    const { registered } = deployment.assert(LiqEthContract.KeyBondManager),
      layout = layoutOf(EthereumArtifactIndex.readStorageLayout(registered.interfaceSource)),
      snapshot = await read(provider, registered.address, layout, block)
    if (snapshot.length !== snapshot.pubkeyHashes.length)
      log.warn(`[explorer] ${ListVariable} records ${snapshot.length} keys but its links hold ${snapshot.pubkeyHashes.length}`)
    return { snapshot, layout, interfaceName: registered.interfaceName }
  }

  /**
   * A node's base slot: `keccak256(digest . nodesSlot)`, Solidity's mapping slot.
   *
   * @param layout - The queue's slots.
   * @param pubkeyHash - The node's digest.
   * @returns The slot of the node's first member.
   */
  export function nodeSlot(layout: Layout, pubkeyHash: string): bigint {
    return BigInt(
      ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["bytes32", "uint256"], [pubkeyHash, layout.nodesSlot]))
    )
  }

  /** A struct type's member. */
  function assertMember(type: EthereumStorageType, label: string) {
    const member = type?.members?.find(entry => entry.label === label)
    Assert.ok(member != null, `${type?.label ?? ListVariable} has no member ${label}`)
    return member
  }
}
