import { PlatformTrace } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"

import { createCall, createFakeInspector, createFakeRegistry, createTransaction } from "../platformFixtures.js"

const EthereumHash = `0x${"ab".repeat(32)}`,
  WireId = "cd".repeat(32),
  SolanaSignature = "5".repeat(88)

describe("PlatformTrace", () => {
  describe("chainOf", () => {
    it("tells the chain from the id's spelling", () => {
      expect(PlatformTrace.chainOf(EthereumHash)).toBe(ChainKind.EVM)
      expect(PlatformTrace.chainOf(WireId)).toBe(ChainKind.WIRE)
      expect(PlatformTrace.chainOf(SolanaSignature)).toBe(ChainKind.SVM)
    })

    it("refuses an id of no known shape", () => {
      expect(() => PlatformTrace.chainOf("0x1234")).toThrow("name its chain")
    })
  })

  describe("transaction", () => {
    const registry = createFakeRegistry()

    it("reads the transaction from its chain, decoded, and closes the inspector", async () => {
      const inspector = createFakeInspector(ChainKind.WIRE, [createTransaction(ChainKind.WIRE, WireId, 1, [createCall("sysio.msgch::chkcons")])]),
        createInspector = jest.fn(() => inspector),
        transaction = await PlatformTrace.transaction(registry, WireId, { createInspector })
      expect(transaction.id).toBe(WireId)
      expect(createInspector).toHaveBeenCalledWith(ChainKind.WIRE, { endpoint: "WIRE-endpoint", interfaces: registry.interfaces })
      expect(inspector.transaction).toHaveBeenCalledWith(WireId)
      expect(inspector.close).toHaveBeenCalled()
    })

    it("takes the chain when given, and closes the inspector when the node fails", async () => {
      const inspector = createFakeInspector(ChainKind.SVM, []),
        createInspector = jest.fn(() => inspector)
      inspector.transaction.mockRejectedValue(new Error("no transaction"))
      await expect(PlatformTrace.transaction(registry, "abc", { chain: ChainKind.SVM, createInspector })).rejects.toThrow(
        "no transaction"
      )
      expect(createInspector).toHaveBeenCalledWith(ChainKind.SVM, expect.anything())
      expect(inspector.close).toHaveBeenCalled()
    })
  })
})
