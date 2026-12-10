import {
  CallKind,
  DecodedEvent,
  DecodedTransaction,
  StateEntry,
  StateEntryKind,
  TransactionStatus,
  type DecodedCall
} from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"

import { createCall, createTransaction } from "../platform/platformFixtures.js"

/** `call` with a reverted or undecoded error. */
function withError(call: DecodedCall): DecodedCall {
  return { ...call, error: { name: "Error", arguments: [] } }
}

/** The function names of a call tree, parents before children. */
function functionsOf(calls: DecodedCall[]): string[] {
  return calls.flatMap(call => [call.function, ...functionsOf(call.calls)])
}

describe("decoded transaction model", () => {
  it("spells every enum member as its value", () => {
    ;[CallKind, TransactionStatus, StateEntryKind].forEach(enumeration =>
      Object.entries(enumeration).forEach(([key, value]) => expect(value).toBe(key))
    )
  })

  it("covers the call kinds of all three chains", () => {
    expect(Object.values(CallKind)).toEqual(
      expect.arrayContaining([
        CallKind.call,
        CallKind.delegatecall,
        CallKind.instruction,
        CallKind.innerInstruction,
        CallKind.action,
        CallKind.inlineAction,
        CallKind.notification
      ])
    )
  })

  it("names an event no interface decodes", () => {
    expect(DecodedEvent.UnknownName).toBe("<unknown event>")
  })

  it("finds an event's argument by name, and nothing for a name it lacks", () => {
    const event: DecodedEvent = {
      emitter: { address: "0x01" },
      name: "Finalized",
      arguments: [
        { name: "ts", type: "uint64", value: 7n },
        { name: "winner", type: "address", value: "0x02" }
      ]
    }
    expect(DecodedEvent.argument(event, "winner")).toBe("0x02")
    expect(DecodedEvent.argument(event, "yieldDelta")).toBeUndefined()
  })

  it("keeps the calls that took effect: not a reverted one, nor anything inside it", () => {
    const inner = { ...createCall("outer"), calls: [createCall("kept"), withError({ ...createCall("caught"), calls: [createCall("undone")] })] },
      calls = [inner, withError(createCall("alone"))]
    expect(functionsOf(DecodedTransaction.effectiveCalls(createTransaction(ChainKind.EVM, "0x1", 0, calls)))).toEqual(["outer", "kept"])
    expect(functionsOf(calls)).toEqual(["outer", "kept", "caught", "undone", "alone"])
  })

  it("keeps none of a failed transaction's calls", () => {
    const failed = { ...createTransaction(ChainKind.SVM, "sig", 0, [createCall("epoch_in")]), status: TransactionStatus.failed }
    expect(DecodedTransaction.effectiveCalls(failed)).toEqual([])
  })

  it("keeps a WIRE action whose data does not decode, with the actions it sent", () => {
    const calls = [withError({ ...createCall("sysio.msgch::deliver"), calls: [createCall("sysio.msgch::evalcons")] })]
    expect(DecodedTransaction.effectiveCalls(createTransaction(ChainKind.WIRE, "id", 0, calls))).toBe(calls)
  })

  it("reads a state entry as a whole number, and nothing for a missing, failed or non-numeric entry", () => {
    expect(StateEntry.bigintOf({ kind: StateEntryKind.view, name: "GENESIS_TIME", value: 1_742_213_400n })).toBe(1_742_213_400n)
    expect(StateEntry.bigintOf(undefined)).toBeUndefined()
    expect(StateEntry.bigintOf({ kind: StateEntryKind.view, name: "x", error: { name: "Panic", arguments: [] } })).toBeUndefined()
    expect(StateEntry.bigintOf({ kind: StateEntryKind.view, name: "x", value: "not a number" })).toBeUndefined()
  })
})
