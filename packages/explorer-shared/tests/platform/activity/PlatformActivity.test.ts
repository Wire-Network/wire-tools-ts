import { setImmediate as nextTurn } from "node:timers/promises"

import { collectAsyncIterable, OppValue, PlatformActivity, type ChainInspector, type DecodedTransaction } from "@wireio/explorer-shared"
import { ChainKind, Envelope } from "@wireio/opp-typescript-models"

import { createEnvelope, toHex } from "../opp/oppFixtures.js"
import {
  createCall,
  createFakeInspector,
  createFakeRegistry,
  createTransaction,
  createWindow,
  failActivity
} from "../platformFixtures.js"

describe("PlatformActivity", () => {
  const registry = createFakeRegistry()

  describe("select", () => {
    it("reads every contract of each chain by default", () => {
      expect(PlatformActivity.select(registry, [ChainKind.EVM, ChainKind.SVM, ChainKind.WIRE])).toEqual([
        { chain: ChainKind.EVM, targets: ["0x01", "0x02"] },
        { chain: ChainKind.SVM, targets: ["Program1111"] },
        { chain: ChainKind.WIRE, targets: ["sysio.msgch"] }
      ])
    })

    it("reads only the named contracts, leaving out chains with none", () => {
      expect(PlatformActivity.select(registry, [ChainKind.EVM, ChainKind.WIRE], ["SyndicationPool", "liqsol_core"])).toEqual([
        { chain: ChainKind.EVM, targets: ["0x02"] }
      ])
    })

    it("refuses a name that refers to no contract", () => {
      expect(() => PlatformActivity.select(registry, [ChainKind.EVM], ["Nothing"])).toThrow('no contract named "Nothing"')
    })
  })

  describe("stream", () => {
    const envelope = toHex(Envelope.toBinary(createEnvelope())),
      inspectors = new Map<ChainKind, jest.Mocked<ChainInspector>>(),
      createInspector = jest.fn((chain: ChainKind) => inspectors.get(chain))

    beforeEach(() => {
      inspectors.clear()
      createInspector.mockClear()
      inspectors.set(
        ChainKind.EVM,
        createFakeInspector(ChainKind.EVM, [
          createTransaction(ChainKind.EVM, "evm-1", 1, [
            createCall("epochIn", [{ name: "envelopeData", type: "bytes", value: envelope }])
          ]),
          createTransaction(ChainKind.EVM, "evm-5", 5)
        ])
      )
      inspectors.set(ChainKind.WIRE, createFakeInspector(ChainKind.WIRE, [createTransaction(ChainKind.WIRE, "wire-3", 3)]))
      inspectors.set(ChainKind.SVM, createFakeInspector(ChainKind.SVM, []))
    })

    it("sorts a past window by time, decodes OPP payloads and closes every inspector", async () => {
      const transactions = await collectAsyncIterable(
        PlatformActivity.stream(registry, createWindow(), { createInspector, activity: { directOnly: true } })
      )
      expect(transactions.map(({ id }) => id)).toEqual(["evm-1", "wire-3", "evm-5"])
      expect(transactions[0].calls[0].arguments[0].enrichment?.kind).toBe(OppValue.EnvelopeKind)
      expect(createInspector).toHaveBeenCalledWith(ChainKind.WIRE, { endpoint: "WIRE-endpoint", interfaces: registry.interfaces })
      expect(inspectors.get(ChainKind.EVM).activity).toHaveBeenCalledWith(createWindow(), {
        directOnly: true,
        targets: ["0x01", "0x02"],
        signal: expect.any(AbortSignal)
      })
      inspectors.forEach(inspector => expect(inspector.close).toHaveBeenCalledTimes(1))
      expect(inspectors.get(ChainKind.EVM).activity.mock.calls[0][1].signal.aborted).toBe(true)
    })

    it("passes the caller's abort through to every chain", async () => {
      const caller = new AbortController()
      caller.abort()
      await collectAsyncIterable(PlatformActivity.stream(registry, createWindow(), { createInspector, activity: { signal: caller.signal } }))
      expect(inspectors.get(ChainKind.WIRE).activity.mock.calls[0][1].signal.aborted).toBe(true)
    })

    it("streams a followed window as each chain reports it", async () => {
      const transactions = await collectAsyncIterable(
        PlatformActivity.stream(registry, createWindow(true), { createInspector, chains: [ChainKind.EVM, ChainKind.WIRE] })
      )
      expect(transactions.map(({ id }) => id).sort()).toEqual(["evm-1", "evm-5", "wire-3"])
      expect(inspectors.get(ChainKind.SVM).activity).not.toHaveBeenCalled()
    })

    it("fails with a chain's error met while a followed transaction is shown, and closes the inspectors", async () => {
      const shown: string[] = [],
        show = async (stream: AsyncIterable<DecodedTransaction>): Promise<void> => {
          for await (const { id } of stream) {
            shown.push(id)
            await nextTurn()
          }
        }
      inspectors.get(ChainKind.WIRE).activity.mockImplementation(async function* () {
        yield createTransaction(ChainKind.WIRE, "wire-3", 3)
        yield* failActivity("node down")
      })
      await expect(show(PlatformActivity.stream(registry, createWindow(true), { createInspector, chains: [ChainKind.WIRE] }))).rejects.toThrow(
        "node down"
      )
      expect(shown).toEqual(["wire-3"])
      expect(inspectors.get(ChainKind.WIRE).close).toHaveBeenCalledTimes(1)
    })

    it("closes the inspectors when a chain fails", async () => {
      inspectors.get(ChainKind.WIRE).activity.mockImplementation(() => failActivity("node down"))
      await expect(collectAsyncIterable(PlatformActivity.stream(registry, createWindow(), { createInspector }))).rejects.toThrow(
        "node down"
      )
      inspectors.forEach(inspector => expect(inspector.close).toHaveBeenCalledTimes(1))
    })
  })
})
