import { BeaconBalanceReading, BeaconBalanceReadingCodec, BeaconBalanceSource, type NetworkProfileEthereum } from "@wireio/explorer-shared"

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

  describe("isFromProfile", () => {
    const profile: NetworkProfileEthereum = {
      chainId: 560_048,
      rpc: { url: "https://rpc.example" },
      beacon: [{ url: "https://lodestar.example/key/secret" }, { env: "WEX_BEACON" }],
      addressBook: "/book.json",
      deployBlock: 0,
      yieldSnapshotsPath: "/runs/yield_snapshots",
      labels: {}
    }

    it.each([
      ["lodestar.example", true],
      ["other.example, $WEX_BEACON", true],
      ["other.example", false],
      ["lodestar.example.org", false],
      ["no beacon node", false]
    ])("takes a beacon reading from %s: %s", (from, expected) => {
      expect(BeaconBalanceReading.isFromProfile({ ...reading, from }, profile)).toBe(expected)
    })

    it.each([
      ["/runs/yield_snapshots/snapshot_1796759040.json", true],
      ["/runs/yield_snapshots/older/snapshot_1796759040.json", false],
      ["/runs/yield_snapshots-2/snapshot_1796759040.json", false],
      ["lodestar.example", false]
    ])("takes a snapshot reading from %s: %s", (from, expected) => {
      const snapshot = { ...reading, source: BeaconBalanceSource.snapshot, from }
      expect(BeaconBalanceReading.isFromProfile(snapshot, profile)).toBe(expected)
      expect(BeaconBalanceReading.isFromProfile(snapshot, { ...profile, yieldSnapshotsPath: undefined })).toBe(false)
    })

    it("takes no beacon reading for a profile without beacon nodes", () => {
      expect(BeaconBalanceReading.isFromProfile(reading, { ...profile, beacon: [] })).toBe(false)
    })
  })
})
