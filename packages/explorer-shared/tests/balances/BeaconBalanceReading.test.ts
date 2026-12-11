import { BeaconBalanceReadingCodec, BeaconBalanceSource, type BeaconBalanceReading } from "@wireio/explorer-shared"

describe("BeaconBalanceReading", () => {
  const reading: BeaconBalanceReading = {
    slot: 4_545_470,
    source: BeaconBalanceSource.beacon,
    from: "lodestar.dev.wire-dev.com",
    storedAt: "2026-12-08T20:04:00.000Z",
    balances: { "1657045": "32082923579", "1657046": "32177591923" }
  }

  it("names each source by itself", () => {
    Object.entries(BeaconBalanceSource).forEach(([key, value]) => expect(value).toBe(key))
  })

  it("round-trips a reading through one JSON line", () => {
    const line = BeaconBalanceReadingCodec.serializeCompact(reading)
    expect(line).not.toContain("\n")
    expect(BeaconBalanceReadingCodec.deserialize(line)).toEqual(reading)
  })

  it("refuses a balance that is not a decimal integer, an unknown source and an unknown member", () => {
    expect(() => BeaconBalanceReadingCodec.deserialize(JSON.stringify({ ...reading, balances: { "1657045": "32.5" } }))).toThrow()
    expect(() => BeaconBalanceReadingCodec.deserialize(JSON.stringify({ ...reading, source: "archive" }))).toThrow()
    expect(() => BeaconBalanceReadingCodec.deserialize(JSON.stringify({ ...reading, extra: 1 }))).toThrow()
    expect(() => BeaconBalanceReadingCodec.deserialize(JSON.stringify({ ...reading, storedAt: "yesterday" }))).toThrow()
  })
})
