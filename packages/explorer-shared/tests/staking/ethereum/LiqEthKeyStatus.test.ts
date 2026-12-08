import { LiqEthKeyStatus } from "@wireio/explorer-shared"

describe("LiqEthKeyStatus", () => {
  it("lists every status KeyBondManager stores, in its numbering", () => {
    expect(LiqEthKeyStatus.All).toEqual([0, 1, 2, 3, 4, 5])
    expect(LiqEthKeyStatus[LiqEthKeyStatus.INVALID]).toBe("INVALID")
  })

  it("reads a stored status from a bigint or a number", () => {
    expect(LiqEthKeyStatus.of(1n)).toBe(LiqEthKeyStatus.ACTIVE)
    expect(LiqEthKeyStatus.of(4)).toBe(LiqEthKeyStatus.UNREGISTERED)
  })

  it("refuses a status no version stores", () => {
    expect(() => LiqEthKeyStatus.of(6n)).toThrow("unknown KeyBondManager key status 6")
    expect(() => LiqEthKeyStatus.of(undefined)).toThrow(RangeError)
  })
})
