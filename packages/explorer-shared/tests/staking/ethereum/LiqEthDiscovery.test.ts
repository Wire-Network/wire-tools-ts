import { LiqEthDiscovery, StateEntryKind, type DecodedValue, type LiqEthEvents } from "@wireio/explorer-shared"
import type { ChainInspectorEVM } from "@wireio/explorer-shared/inspectors/evm"
import { Logger, NestedError } from "@wireio/shared"
import { ethers } from "ethers"
import { identity } from "lodash"

import { createEvent } from "./stakingFixtures.js"

const Operator = ethers.getAddress("0x00000000000000000000000000000000000000e1"),
  KeyOperator = ethers.getAddress("0x00000000000000000000000000000000000000e2"),
  Known = ethers.getAddress("0x00000000000000000000000000000000000000e3"),
  PendingKey = `0x${"11".repeat(32)}`,
  DepositedDigest = 2n ** 200n + 5n,
  MetaDigest = 2n ** 201n,
  Pubkey = `0x${"aa".repeat(48)}`,
  // keccak256(abi.encode(bytes Pubkey)), computed with `cast keccak $(cast abi-encode "f(bytes)" 0xaa…aa)`.
  PubkeyDigest = "0x85b99105d6375b2902774e8d6eb1ee2abcaa9bf4d1a422c2ebde886accefc7d2",
  UploadHash = `0x${"01".repeat(32)}`,
  OtherUploadHash = `0x${"02".repeat(32)}`,
  ForwardedHash = `0x${"03".repeat(32)}`

/** A decoded event, located in transaction `hash`. */
function located(name: string, args: Array<[string, string, DecodedValue]>, hash: string): LiqEthEvents.Located {
  return { ...createEvent(name, args), block: 1, transactionHash: hash, logIndex: 0 }
}

/** A V1 `KeyUploaded` event naming its key by sequence number `id`. */
function uploaded(id: bigint, hash: string): LiqEthEvents.Located {
  return located(LiqEthDiscovery.KeyUploadedEvent, [["id", "uint256", id], ["operator", "address", Operator]], hash)
}

/** An inspector whose `transactionCall` answers from `calls` (a missing hash rejects). */
function createCallInspector(calls: Map<string, ChainInspectorEVM.DecodedInputCall>): ChainInspectorEVM {
  return {
    transactionCall: jest.fn(async (hash: string) => {
      const call = calls.get(hash)
      if (call == null) throw new Error(`no transaction ${hash}`)
      return call
    })
  } as unknown as ChainInspectorEVM
}

/** A decoded `uploadKey(pubkey, signature, depositDataRoot)` call. */
function uploadKeyCall(pubkey: string): ChainInspectorEVM.DecodedInputCall {
  return {
    function: LiqEthDiscovery.UploadKeyFunction,
    selector: "0xf6c8c47f",
    arguments: [
      { name: LiqEthDiscovery.PubkeyMember, type: "bytes", value: pubkey },
      { name: "signature", type: "bytes", value: "0x" },
      { name: "depositDataRoot", type: "bytes32", value: `0x${"00".repeat(32)}` }
    ],
    accounts: []
  }
}

describe("LiqEthDiscovery", () => {
  afterEach(() => jest.restoreAllMocks())

  describe("keyDigests", () => {
    it("gathers the queue's, the recorded validators', the deposited and V1's uploaded keys, each once, in that order", () => {
      expect(
        LiqEthDiscovery.keyDigests({
          pendingKeyHashes: [PendingKey],
          keyMetas: [
            { kind: StateEntryKind.view, name: "getKeyMetaByindex", value: { exists: true, id: MetaDigest } },
            { kind: StateEntryKind.view, name: "getKeyMetaByindex", error: { name: "Panic", arguments: [] } }
          ],
          events: [
            createEvent(LiqEthDiscovery.DepositedEvent, [["id", "uint256", DepositedDigest]]),
            createEvent(LiqEthDiscovery.DepositedEvent, [["id", "uint256", 7n]]),
            createEvent(LiqEthDiscovery.DepositedEvent, [["id", "uint256", BigInt(PendingKey)]])
          ],
          uploadedPubkeys: [Pubkey, Pubkey]
        })
      ).toEqual([PendingKey, LiqEthDiscovery.toWord(MetaDigest), LiqEthDiscovery.toWord(DepositedDigest), PubkeyDigest])
    })

    it("takes no uploaded keys when none are given", () => {
      expect(LiqEthDiscovery.keyDigests({ pendingKeyHashes: [], keyMetas: [], events: [] })).toEqual([])
    })
  })

  describe("isDigest", () => {
    it("reads an id at or above the threshold as a digest, and a smaller one or a non-number as not", () => {
      expect(LiqEthDiscovery.isDigest(LiqEthDiscovery.DigestThreshold)).toBe(true)
      expect(LiqEthDiscovery.isDigest(LiqEthDiscovery.DigestThreshold - 1n)).toBe(false)
      expect(LiqEthDiscovery.isDigest(11)).toBe(false)
      expect(LiqEthDiscovery.isDigest("0x01")).toBe(false)
    })
  })

  describe("uploadTransactions", () => {
    it("names the transactions of V1 uploads by sequence number, each once, skipping uploads that name a digest", () => {
      expect(
        LiqEthDiscovery.uploadTransactions([
          uploaded(1n, UploadHash),
          uploaded(2n, OtherUploadHash),
          uploaded(3n, UploadHash),
          uploaded(DepositedDigest, ForwardedHash),
          located(LiqEthDiscovery.DepositedEvent, [["id", "uint256", 1n]], ForwardedHash)
        ])
      ).toEqual([UploadHash, OtherUploadHash])
    })
  })

  describe("uploadedPubkey", () => {
    it("reads the public key an uploadKey call took", () => {
      expect(LiqEthDiscovery.uploadedPubkey(uploadKeyCall(Pubkey))).toBe(Pubkey)
    })

    it("gives undefined for another call, or an uploadKey call without a hex key", () => {
      expect(LiqEthDiscovery.uploadedPubkey({ ...uploadKeyCall(Pubkey), function: "0xf6c8c47f" })).toBeUndefined()
      expect(
        LiqEthDiscovery.uploadedPubkey({ ...uploadKeyCall(Pubkey), arguments: [{ name: LiqEthDiscovery.PubkeyMember, type: "bytes", value: 1n }] })
      ).toBeUndefined()
    })
  })

  describe("pubkeyDigest", () => {
    it("hashes the ABI-encoded key, not its raw bytes, as KeyBondManager keys it", () => {
      expect(LiqEthDiscovery.pubkeyDigest(Pubkey)).toBe(PubkeyDigest)
      expect(LiqEthDiscovery.pubkeyDigest(Pubkey)).not.toBe(ethers.keccak256(Pubkey))
    })
  })

  describe("readUploads", () => {
    it("reads each V1 upload's call and keeps the keys uploadKey took with their transactions, in the events' order", async () => {
      const inspector = createCallInspector(
          new Map([
            [UploadHash, uploadKeyCall(Pubkey)],
            [OtherUploadHash, uploadKeyCall(`0x${"bb".repeat(48)}`)]
          ])
        ),
        uploads = await LiqEthDiscovery.readUploads(inspector, [uploaded(1n, UploadHash), uploaded(2n, OtherUploadHash)], 2)
      expect(uploads).toEqual([
        { pubkey: Pubkey, transactionHash: UploadHash },
        { pubkey: `0x${"bb".repeat(48)}`, transactionHash: OtherUploadHash }
      ])
      expect(inspector.transactionCall).toHaveBeenCalledTimes(2)
    })

    it("skips an upload made through another call, with a warning naming the transaction", async () => {
      const record = jest.spyOn(Logger.prototype, "log"),
        inspector = createCallInspector(new Map([[UploadHash, { ...uploadKeyCall(Pubkey), function: "execute" }]]))
      expect(await LiqEthDiscovery.readUploads(inspector, [uploaded(1n, UploadHash)], 1)).toEqual([])
      expect(
        record.mock.calls.filter(([level, message]) => level === "warn" && String(message).includes(`${UploadHash} took a key with execute`))
      ).toHaveLength(1)
    })

    it("reads nothing when no event names a V1 upload", async () => {
      const inspector = createCallInspector(new Map())
      expect(await LiqEthDiscovery.readUploads(inspector, [], 4)).toEqual([])
      expect(inspector.transactionCall).not.toHaveBeenCalled()
    })

    it("fails with the transaction and the node's error when a transaction cannot be read", async () => {
      const failure = (await LiqEthDiscovery.readUploads(createCallInspector(new Map()), [uploaded(1n, UploadHash)], 1).catch(
        identity<NestedError>
      )) as NestedError
      expect(failure).toBeInstanceOf(NestedError)
      expect(failure.message).toContain(UploadHash)
      expect(failure.causes.map(({ message }) => message)).toEqual([`no transaction ${UploadHash}`])
    })
  })

  describe("operators", () => {
    it("lists the known wallets, the events' operators and the keys' operators, each once, checksummed", () => {
      expect(
        LiqEthDiscovery.operators(
          [
            createEvent("BondLocked", [["op", "address", Operator.toLowerCase()], ["tokenAmt", "uint256", 1n]]),
            createEvent("Transfer", [["to", "address", ethers.getAddress("0x00000000000000000000000000000000000000f1")]])
          ],
          [KeyOperator, Operator, "not an address"],
          [Known.toLowerCase()]
        )
      ).toEqual([Known, Operator, KeyOperator])
    })
  })

  describe("value helpers", () => {
    it("spells a key digest as a 32-byte word whatever form a contract gave it in", () => {
      expect(LiqEthDiscovery.toWord(5n)).toBe(`0x${"0".repeat(63)}5`)
      expect(LiqEthDiscovery.toWord(5)).toBe(`0x${"0".repeat(63)}5`)
      expect(LiqEthDiscovery.toWord(`0x${"AB".repeat(32)}`)).toBe(`0x${"ab".repeat(32)}`)
      expect(LiqEthDiscovery.toWord("0x05")).toBe(`0x${"0".repeat(63)}5`)
      expect(ethers.dataLength(LiqEthDiscovery.toWord(5n))).toBe(LiqEthDiscovery.WordBytes)
      expect(() => LiqEthDiscovery.toWord(`0x${"ab".repeat(LiqEthDiscovery.WordBytes + 1)}`)).toThrow()
    })

    it("reads the arguments of each event with a name", () => {
      const events = [createEvent("Deposited", [["id", "uint256", 7n]]), createEvent("Other", [["id", "uint256", 8n]])]
      expect(LiqEthDiscovery.eventRecords(events, "Deposited")).toEqual([{ id: 7n }])
      expect(LiqEthDiscovery.argumentValues(events, ["Deposited", "Other"], "id")).toEqual([7n, 8n])
    })

    it("collects the address arguments of the named events", () => {
      const events = [createEvent("BondLocked", [["op", "address", Operator], ["amount", "uint256", 1n]])]
      expect(LiqEthDiscovery.addressArguments(events, ["BondLocked"])).toEqual([Operator])
      expect(LiqEthDiscovery.addressArguments(events, ["Other"])).toEqual([])
    })

    it("reads a record's member, and only a record's", () => {
      expect(LiqEthDiscovery.member({ id: 1n }, "id")).toBe(1n)
      expect(LiqEthDiscovery.member([1n], "id")).toBeUndefined()
      expect(LiqEthDiscovery.isRecord({ id: 1n })).toBe(true)
      expect(LiqEthDiscovery.isRecord([1n])).toBe(false)
      expect(LiqEthDiscovery.isRecord(undefined)).toBe(false)
    })

    it("keeps each string once, and each address once checksummed", () => {
      expect(LiqEthDiscovery.unique(["a", "b", "a"])).toEqual(["a", "b"])
      expect(LiqEthDiscovery.uniqueAddresses([Operator.toLowerCase(), Operator, undefined, "x"])).toEqual([Operator])
    })
  })
})
