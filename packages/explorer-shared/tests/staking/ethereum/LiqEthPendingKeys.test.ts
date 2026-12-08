import { LiqEthPendingKeys } from "@wireio/explorer-shared"
import { ethers } from "ethers"

import { createStorageNode, PendingKeysStorageLayout, word } from "./stakingFixtures.js"

describe("LiqEthPendingKeys", () => {
  const address = ethers.getAddress("0x0a93e95f22d493fa3ec9f19b9767bf384291c5ea"),
    layout = LiqEthPendingKeys.layoutOf(PendingKeysStorageLayout),
    [first, second, third] = ["11", "22", "33"].map(byte => `0x${byte.repeat(32)}`)

  /** Storage holding a list of `hashes` (front first), recording `length`. */
  function listStorage(hashes: string[], length = hashes.length): Map<bigint, string> {
    const slots = new Map<bigint, string>([[layout.lengthSlot, word(BigInt(length))]])
    if (hashes.length > 0) slots.set(layout.headSlot, hashes[0])
    hashes.forEach((hash, index) => {
      if (index + 1 < hashes.length) slots.set(LiqEthPendingKeys.nodeSlot(layout, hash) + layout.nextOffset, hashes[index + 1])
    })
    return slots
  }

  it("finds the queue's slots in KeyBondManager's storage layout", () => {
    expect(layout).toEqual({ nodesSlot: 8n, headSlot: 9n, lengthSlot: 11n, nextOffset: 1n })
  })

  it("refuses a layout without the queue or with another shape", () => {
    expect(() => LiqEthPendingKeys.layoutOf({ storage: [], types: {} })).toThrow("the storage layout has no pendingKeys")
    const withoutHead = structuredClone(PendingKeysStorageLayout)
    withoutHead.types["t_struct(List)_storage"].members.splice(1, 1)
    expect(() => LiqEthPendingKeys.layoutOf(withoutHead)).toThrow("struct Bytes32DoublyLinkedList.List has no member _head")
  })

  it("computes a node's slot as Solidity's mapping slot", () => {
    expect(LiqEthPendingKeys.nodeSlot(layout, first)).toBe(
      BigInt(ethers.solidityPackedKeccak256(["bytes32", "uint256"], [first, 8n]))
    )
  })

  it("walks the queue front first at one block, with the recorded length", async () => {
    const { provider, reads } = createStorageNode(listStorage([first, second, third]))
    await expect(LiqEthPendingKeys.read(provider, address, layout, 4_173_006)).resolves.toEqual({
      pubkeyHashes: [first, second, third],
      length: 3
    })
    expect(reads.every(([target, , block]) => target === address && block === 4_173_006)).toBe(true)
  })

  it("reads an empty queue and reports a length the walk disagrees with", async () => {
    await expect(LiqEthPendingKeys.read(createStorageNode(listStorage([])).provider, address, layout, 1)).resolves.toEqual({
      pubkeyHashes: [],
      length: 0
    })
    await expect(LiqEthPendingKeys.read(createStorageNode(listStorage([first], 2)).provider, address, layout, 1)).resolves.toEqual({
      pubkeyHashes: [first],
      length: 2
    })
  })

  it("refuses a list that loops", async () => {
    const slots = listStorage([first, second])
    slots.set(LiqEthPendingKeys.nodeSlot(layout, second) + layout.nextOffset, first)
    await expect(LiqEthPendingKeys.read(createStorageNode(slots).provider, address, layout, 1)).rejects.toThrow(`loops at ${first}`)
  })
})
