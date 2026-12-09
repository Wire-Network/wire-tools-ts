import { CallKind, DecodedEvent, StateEntry, StateEntryKind, TransactionStatus } from "@wireio/explorer-shared"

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

  it("reads a state entry as a whole number, and nothing for a missing, failed or non-numeric entry", () => {
    expect(StateEntry.bigintOf({ kind: StateEntryKind.view, name: "GENESIS_TIME", value: 1_742_213_400n })).toBe(1_742_213_400n)
    expect(StateEntry.bigintOf(undefined)).toBeUndefined()
    expect(StateEntry.bigintOf({ kind: StateEntryKind.view, name: "x", error: { name: "Panic", arguments: [] } })).toBeUndefined()
    expect(StateEntry.bigintOf({ kind: StateEntryKind.view, name: "x", value: "not a number" })).toBeUndefined()
  })
})
