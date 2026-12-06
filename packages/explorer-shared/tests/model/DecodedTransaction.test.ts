import { CallKind, DecodedEvent, StateEntryKind, TransactionStatus } from "@wireio/explorer-shared"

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
})
