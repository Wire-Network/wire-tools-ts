import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { BeaconBalanceSource, BeaconBalanceStore, type BeaconBalanceReading } from "@wireio/explorer-shared"
import { Logger } from "@wireio/shared"

/** A beacon reading at a slot. */
function reading(slot: number, balances: Record<string, string>, from = "beacon.example"): BeaconBalanceReading {
  return { slot, source: BeaconBalanceSource.beacon, from, storedAt: "2026-12-08T20:00:00.000Z", balances }
}

describe("BeaconBalanceStore", () => {
  let directory: string, store: BeaconBalanceStore

  beforeEach(() => {
    directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-balances-"))
    store = new BeaconBalanceStore(Path.join(directory, BeaconBalanceStore.BalancesSubpath))
  })

  afterEach(() => {
    jest.restoreAllMocks()
    Fs.rmSync(directory, { recursive: true, force: true })
  })

  it("rounds a slot down to the first slot of its file", () => {
    expect(BeaconBalanceStore.shardStart(4_545_470)).toBe(4_500_000)
    expect(BeaconBalanceStore.shardStart(4_500_000)).toBe(4_500_000)
    expect(BeaconBalanceStore.shardStart(99_999)).toBe(0)
  })

  it("has nothing, and misses every validator, before anything is stored", () => {
    expect(store.balancesAt(100)).toEqual(new Map())
    expect(store.missing(100, ["1", "2"])).toEqual(["1", "2"])
    expect(Fs.existsSync(store.path)).toBe(false)
  })

  it("stores a reading in its slot range's file and reads it back", async () => {
    expect(await store.store(reading(4_545_470, { "1657045": "32082923579", "1657046": "32177591923" }))).toEqual(["1657045", "1657046"])
    expect(store.balancesAt(4_545_470)).toEqual(new Map([["1657045", 32_082_923_579n], ["1657046", 32_177_591_923n]]))
    expect(store.missing(4_545_470, ["1657045", "1657047"])).toEqual(["1657047"])
    expect(store.balancesAt(4_545_471)).toEqual(new Map())
    expect(Fs.readdirSync(store.path)).toEqual([`4500000${BeaconBalanceStore.ShardExtension}`])
  })

  it("stores only what is missing, so a second reading of the same slot adds one line with the new validators", async () => {
    await store.store(reading(200, { "1": "10" }))
    expect(await store.store(reading(200, { "1": "10", "2": "20" }))).toEqual(["2"])
    expect(await store.store(reading(200, { "1": "10", "2": "20" }))).toEqual([])
    const lines = Fs.readFileSync(Path.join(store.path, `0${BeaconBalanceStore.ShardExtension}`), "utf8").trim().split("\n")
    expect(lines).toHaveLength(2)
    expect(store.balancesAt(200)).toEqual(new Map([["1", 10n], ["2", 20n]]))
  })

  it("keeps the stored balance and warns when another source reports a different one", async () => {
    const record = jest.spyOn(Logger.prototype, "log")
    await store.store(reading(300, { "1": "10" }))
    expect(await store.store(reading(300, { "1": "11" }, "snapshot_1.json"))).toEqual([])
    expect(store.balancesAt(300).get("1")).toBe(10n)
    expect(
      record.mock.calls.filter(([level, message]) => level === "warn" && String(message).includes("snapshot_1.json reports 11 gwei, but 10 is stored"))
    ).toHaveLength(1)
  })

  it("stores each balance once when two stores of the same reading race", async () => {
    const other = new BeaconBalanceStore(store.path),
      results = await Promise.all([store.store(reading(400, { "1": "10", "2": "20" })), other.store(reading(400, { "1": "10", "2": "20" }))])
    expect(results.flat().sort()).toEqual(["1", "2"])
    expect(Fs.readFileSync(Path.join(store.path, `0${BeaconBalanceStore.ShardExtension}`), "utf8").trim().split("\n")).toHaveLength(1)
  })

  it("keeps readings of different slots apart in one file", async () => {
    await store.store(reading(500, { "1": "10" }))
    await store.store(reading(501, { "1": "12" }))
    expect(store.balancesAt(500).get("1")).toBe(10n)
    expect(store.balancesAt(501).get("1")).toBe(12n)
  })

  it("goes on after a run that died while it stored a reading", async () => {
    await store.store(reading(500, { "1": "10" }))
    Fs.appendFileSync(Path.join(store.path, `0${BeaconBalanceStore.ShardExtension}`), '{"slot":501,"sou')
    expect(store.balancesAt(500).get("1")).toBe(10n)
    expect(await store.store(reading(501, { "1": "12" }))).toEqual(["1"])
    expect(store.history("1").map(entry => entry.slot)).toEqual([500, 501])
  })

  it("stores no balance again when a check says its files are not there", async () => {
    await store.store(reading(500, { "1": "10" }))
    jest.spyOn(Fs, "existsSync").mockReturnValue(false)
    expect(await store.store(reading(500, { "1": "10" }))).toEqual([])
    expect(store.history("1").map(({ slot, gwei }) => [slot, gwei])).toEqual([[500, 10n]])
  })

  it("stores nothing beside a file it cannot read, rather than take it for an empty one", async () => {
    const file = Path.join(store.path, `0${BeaconBalanceStore.ShardExtension}`)
    Fs.mkdirSync(file, { recursive: true })
    await expect(store.store(reading(500, { "1": "10" }))).rejects.toThrow(expect.objectContaining({ code: "EISDIR" }))
    expect(() => store.missing(500, ["1"])).toThrow(expect.objectContaining({ code: "EISDIR" }))
    expect(() => store.history("1")).toThrow(expect.objectContaining({ code: "EISDIR" }))
  })

  it("fails on a whole line that is not a reading, rather than leave it out", async () => {
    await store.store(reading(500, { "1": "10" }))
    Fs.appendFileSync(Path.join(store.path, `0${BeaconBalanceStore.ShardExtension}`), '{"slot":501,"sou\n')
    expect(() => store.balancesAt(500)).toThrow()
  })

  describe("history", () => {
    it("gives one validator's balances across every file, oldest slot first, with where each came from", async () => {
      await store.store(reading(4_545_760, { "1657045": "32083000000", "1657046": "32178000000" }))
      await store.store({ ...reading(4_545_470, { "1657045": "32082923579" }, "snapshot_1796759040.json"), source: BeaconBalanceSource.snapshot })
      await store.store(reading(4_353_088, { "1657045": "32040000000" }))
      expect(store.history("1657045")).toEqual([
        { slot: 4_353_088, gwei: 32_040_000_000n, source: BeaconBalanceSource.beacon, from: "beacon.example" },
        { slot: 4_545_470, gwei: 32_082_923_579n, source: BeaconBalanceSource.snapshot, from: "snapshot_1796759040.json" },
        { slot: 4_545_760, gwei: 32_083_000_000n, source: BeaconBalanceSource.beacon, from: "beacon.example" }
      ])
      expect(store.history("1657046").map(entry => entry.slot)).toEqual([4_545_760])
    })

    it("keeps a slot's first stored balance, and gives nothing for a validator it never stored or an empty store", async () => {
      expect(store.history("1")).toEqual([])
      await store.store(reading(500, { "1": "10" }))
      await store.store(reading(500, { "1": "11", "2": "20" }))
      expect(store.history("1")).toEqual([{ slot: 500, gwei: 10n, source: BeaconBalanceSource.beacon, from: "beacon.example" }])
      expect(store.history("3")).toEqual([])
    })
  })

  describe("slots and firstSlot", () => {
    it("give a source's slots in a range, and its oldest, across every file", async () => {
      await store.store(reading(4_500_032, { "1": "14" }))
      await store.store(reading(4_499_968, { "1": "12" }))
      await store.store(reading(4_499_968, { "2": "13" }))
      await store.store({ ...reading(4_400_000, { "1": "9" }, "snapshot_1.json"), source: BeaconBalanceSource.snapshot })
      await store.store(reading(4_400_032, { "1": "10" }))
      expect(store.slots(BeaconBalanceSource.beacon, 4_400_000, 4_600_000)).toEqual([4_400_032, 4_499_968, 4_500_032])
      expect(store.slots(BeaconBalanceSource.beacon, 4_499_968, 4_500_031)).toEqual([4_499_968])
      expect(store.slots(BeaconBalanceSource.snapshot, 0, 4_600_000)).toEqual([4_400_000])
      expect(store.firstSlot(BeaconBalanceSource.beacon)).toBe(4_400_032)
      expect(store.firstSlot(BeaconBalanceSource.snapshot)).toBe(4_400_000)
    })

    it("pass over files without the source, and give nothing from an empty store", async () => {
      expect(store.slots(BeaconBalanceSource.beacon, 0, 4_600_000)).toEqual([])
      expect(store.firstSlot(BeaconBalanceSource.beacon)).toBeUndefined()
      await store.store({ ...reading(100, { "1": "9" }, "snapshot_1.json"), source: BeaconBalanceSource.snapshot })
      expect(store.firstSlot(BeaconBalanceSource.beacon)).toBeUndefined()
      await store.store(reading(4_500_032, { "1": "14" }))
      expect(store.firstSlot(BeaconBalanceSource.beacon)).toBe(4_500_032)
    })
  })
})
