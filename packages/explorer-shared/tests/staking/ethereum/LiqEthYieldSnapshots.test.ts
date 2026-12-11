import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { BeaconTime, LiqEthYieldSnapshotCodec, LiqEthYieldSnapshots } from "@wireio/explorer-shared"

import { Bdj5Snapshot } from "./stakingFixtures.js"

/** bdj4's round 1792068504 on the YieldOracle V2 crank, which writes the same fields among its exit and top-up arrays. */
const Bdj4Snapshot = {
  ts: 1_792_068_504,
  slot: 4_154_592,
  yieldRoot: "0xd4893dd0a64aeb931085bd7ea4f50ce81075cf796e680c92d9c871c8edac7399",
  indexes: ["1657045", "1657046", "1657047"],
  curBalances: ["32003386196", "32003427256", "32003393865"],
  prevBalances: ["32000000000", "32000000000", "32000000000"],
  exitIndexes: [],
  exitRoot: `0x${"00".repeat(32)}`
}

describe("LiqEthYieldSnapshots", () => {
  let directory: string

  beforeEach(() => {
    directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-snapshots-"))
  })

  afterEach(() => {
    jest.restoreAllMocks()
    Fs.rmSync(directory, { recursive: true, force: true })
  })

  it("reads the snapshots oldest target first, reporting the files that are not valid ones and ignoring other files", () => {
    Fs.writeFileSync(Path.join(directory, "snapshot_1796759040.json"), JSON.stringify(Bdj5Snapshot))
    Fs.writeFileSync(Path.join(directory, "snapshot_1792068504.json"), JSON.stringify(Bdj4Snapshot))
    Fs.writeFileSync(Path.join(directory, "snapshot_1.json"), "{")
    Fs.writeFileSync(Path.join(directory, "proofs_1796759040"), "")
    Fs.mkdirSync(Path.join(directory, "proofs_1792068504"))
    const read = LiqEthYieldSnapshots.read(directory)
    expect(read.files.map(file => [file.name, file.snapshot.ts])).toEqual([
      ["snapshot_1792068504.json", 1_792_068_504],
      ["snapshot_1796759040.json", 1_796_759_040]
    ])
    expect(read.files[1].snapshot).toEqual(Bdj5Snapshot)
    expect(read.unreadable).toEqual([{ name: "snapshot_1.json", error: expect.any(String) }])
  })

  it("reads no snapshots from a missing directory", () => {
    expect(LiqEthYieldSnapshots.read(Path.join(directory, "absent"))).toEqual({ files: [], unreadable: [] })
  })

  it("fails on a directory it cannot read, rather than report no snapshots", () => {
    const file = Path.join(directory, "snapshots")
    Fs.writeFileSync(file, "")
    expect(() => LiqEthYieldSnapshots.read(file)).toThrow(expect.objectContaining({ code: "ENOTDIR" }))
  })

  it("reads a directory's snapshots whatever a check for it says", () => {
    Fs.writeFileSync(Path.join(directory, "snapshot_1796759040.json"), JSON.stringify(Bdj5Snapshot))
    jest.spyOn(Fs, "existsSync").mockReturnValue(false)
    expect(LiqEthYieldSnapshots.read(directory).files).toHaveLength(1)
  })

  it("refuses a snapshot without its balances or with a malformed root", () => {
    expect(() => LiqEthYieldSnapshotCodec.deserialize(JSON.stringify({ ...Bdj5Snapshot, curBalances: undefined }))).toThrow()
    expect(() => LiqEthYieldSnapshotCodec.deserialize(JSON.stringify({ ...Bdj5Snapshot, yieldRoot: "0x12" }))).toThrow()
  })

  it("gives each validator its balance, and the root the balances give", () => {
    expect(LiqEthYieldSnapshots.balances(Bdj5Snapshot)).toEqual({ "1657045": "32082923579", "1657046": "32177591923", "1657047": "32082725999" })
    expect(LiqEthYieldSnapshots.root(Bdj5Snapshot)).toBe(Bdj5Snapshot.yieldRoot)
    expect(LiqEthYieldSnapshots.root(LiqEthYieldSnapshotCodec.deserialize(JSON.stringify(Bdj4Snapshot)))).toBe(Bdj4Snapshot.yieldRoot)
  })

  it("reads a round's balances at its target's slot, and at an epoch's first slot also at the one before, as the crank does", () => {
    const hoodi = new BeaconTime(1_742_213_400n, 12n, 32n)
    expect(LiqEthYieldSnapshots.slots(BigInt(Bdj5Snapshot.ts), hoodi)).toEqual([4_545_470n])
    expect(LiqEthYieldSnapshots.slots(BigInt(Bdj5Snapshot.ts) + 5n, hoodi)).toEqual([4_545_470n])
    expect(LiqEthYieldSnapshots.slots(BigInt(Bdj4Snapshot.ts), hoodi)).toEqual([4_154_592n, 4_154_591n])
    expect(LiqEthYieldSnapshots.slots(hoodi.genesisTime, hoodi)).toEqual([0n])
  })

  it("refuses a snapshot whose validators and balances do not pair up", () => {
    const unpaired = { ...Bdj5Snapshot, curBalances: Bdj5Snapshot.curBalances.slice(1) }
    expect(() => LiqEthYieldSnapshots.balances(unpaired)).toThrow("lists 3 validators but 2 balances")
    expect(() => LiqEthYieldSnapshots.root(unpaired)).toThrow("lists 3 validators but 2 balances")
  })
})
