import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import {
  BeaconBalanceSource,
  BeaconBalanceStore,
  BeaconClient,
  BeaconTime,
  BeaconUnavailableError,
  LiqEthBalanceRecorder,
  LiqEthYieldRounds,
  StakingBalanceRecordOutcome,
  StakingBalanceRecordReason,
  type LiqEthYieldSnapshot,
  type LiqEthYieldSnapshots
} from "@wireio/explorer-shared"
import type { ChainInspectorEVM } from "@wireio/explorer-shared/inspectors/evm"
import { Logger } from "@wireio/shared"
import { ethers } from "ethers"

import { Bdj5Snapshot } from "./stakingFixtures.js"

const Genesis = { genesis_time: "1742213400", genesis_validators_root: `0x${"00".repeat(32)}`, genesis_fork_version: "0x10000910" },
  Spec = { SECONDS_PER_SLOT: "12", SLOTS_PER_EPOCH: "32" },
  Time = BeaconTime.fromBeacon(Genesis, Spec),
  Indexes = ["1657045", "1657046", "1657047"],
  Balances = ["32082923579", "32177591923", "32082725999"],
  /** bdj5's first round targeted slot 4545470, the finalized block when the crank ran. */
  RoundSlot = 4_545_470n,
  RoundTarget = 1_796_759_040n,
  Deployer = ethers.getAddress("0x8950f8c02fc146068f05c795b6bc313a90290800"),
  Nodes = "lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com",
  StoredAt = new Date("2026-12-08T20:10:00.000Z")

/** The target, in seconds, of a round at a slot. */
function targetOf(slot: bigint): bigint {
  return BigInt(Time.slotTime(slot).getTime() / 1_000)
}

/** A beacon node whose newest finalized block is at `finalizedSlot`, answering balances for `known` validators. */
function createBeacon(finalizedSlot: bigint, known = Indexes): BeaconClient {
  return {
    configured: true,
    describe: jest.fn(() => Nodes),
    genesis: jest.fn(async () => Genesis),
    spec: jest.fn(async () => Spec),
    header: jest.fn(async () => ({ header: { message: { slot: String(finalizedSlot) } } })),
    balances: jest.fn(async (_slot: number, ids: string[]) =>
      ids.filter(id => known.includes(id)).map(id => ({ index: id, balance: Balances[Indexes.indexOf(id)] }))
    )
  } as unknown as BeaconClient
}

/** An inspector whose every transaction is a submission committing `root`. */
function createInspector(root: string | Error): ChainInspectorEVM {
  return {
    transactionCall: jest.fn(async () => {
      if (root instanceof Error) throw root
      return {
        function: "submitDailyYield",
        arguments: [
          { name: "ts", type: "uint64", value: RoundTarget },
          { name: LiqEthYieldRounds.RootArgument, type: "bytes32", value: root }
        ],
        accounts: []
      }
    })
  } as unknown as ChainInspectorEVM
}

/** A snapshot directory holding `files`. */
function directoryOf(...files: Array<[string, LiqEthYieldSnapshot]>): LiqEthYieldSnapshots.Directory {
  return { files: files.map(([name, snapshot]) => ({ name, snapshot })), unreadable: [] }
}

describe("LiqEthBalanceRecorder", () => {
  let directory: string, store: BeaconBalanceStore

  beforeEach(() => {
    directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-recorder-"))
    store = new BeaconBalanceStore(Path.join(directory, BeaconBalanceStore.BalancesSubpath))
  })

  afterEach(() => {
    jest.restoreAllMocks()
    Fs.rmSync(directory, { recursive: true, force: true })
  })

  describe("wantedSlots", () => {
    it("wants the finalized block and each round's target slot, by slot, the finalized block first at a shared slot", () => {
      expect(
        LiqEthBalanceRecorder.wantedSlots(RoundSlot + 100n, { open: targetOf(RoundSlot + 200n), last: targetOf(RoundSlot) }, Time)
      ).toEqual([
        { slot: RoundSlot, reason: StakingBalanceRecordReason.lastRound },
        { slot: RoundSlot + 100n, reason: StakingBalanceRecordReason.finalizedBlock },
        { slot: RoundSlot + 200n, reason: StakingBalanceRecordReason.openRound }
      ])
      expect(LiqEthBalanceRecorder.wantedSlots(RoundSlot, { open: targetOf(RoundSlot) }, Time)).toEqual([
        { slot: RoundSlot, reason: StakingBalanceRecordReason.finalizedBlock },
        { slot: RoundSlot, reason: StakingBalanceRecordReason.openRound }
      ])
    })

    it("places a target between slots in the slot holding it", () => {
      expect(LiqEthBalanceRecorder.wantedSlots(RoundSlot, { last: targetOf(RoundSlot) + 5n }, Time)[0]).toEqual({
        slot: RoundSlot,
        reason: StakingBalanceRecordReason.finalizedBlock
      })
    })
  })

  describe("record", () => {
    it("stores the finalized slot's balances once, and finds the round that targeted it already stored", async () => {
      const beacon = createBeacon(RoundSlot),
        result = await LiqEthBalanceRecorder.record(
          { beacon, store },
          { indexes: Indexes, targets: { last: RoundTarget }, storedAt: StoredAt }
        )
      expect(result).toEqual({
        beacon: { read: true },
        records: [
          {
            slot: Number(RoundSlot),
            time: Time.slotTime(RoundSlot),
            reason: StakingBalanceRecordReason.finalizedBlock,
            validators: 3,
            stored: 3,
            from: Nodes,
            outcome: StakingBalanceRecordOutcome.stored
          },
          {
            slot: Number(RoundSlot),
            time: Time.slotTime(RoundSlot),
            reason: StakingBalanceRecordReason.lastRound,
            validators: 3,
            stored: 0,
            outcome: StakingBalanceRecordOutcome.alreadyStored
          }
        ]
      })
      expect(beacon.header).toHaveBeenCalledWith(BeaconClient.NamedState.finalized)
      expect(beacon.balances).toHaveBeenCalledTimes(1)
      expect(beacon.balances).toHaveBeenCalledWith(Number(RoundSlot), Indexes)
      expect(store.balancesAt(Number(RoundSlot))).toEqual(new Map(Indexes.map((index, position) => [index, BigInt(Balances[position])])))
    })

    it("reads nothing again once the finalized slot is stored", async () => {
      await LiqEthBalanceRecorder.record({ beacon: createBeacon(RoundSlot), store }, { indexes: Indexes, targets: {}, storedAt: StoredAt })
      const beacon = createBeacon(RoundSlot),
        { records } = await LiqEthBalanceRecorder.record({ beacon, store }, { indexes: Indexes, targets: {}, storedAt: StoredAt })
      expect(records.map(record => record.outcome)).toEqual([StakingBalanceRecordOutcome.alreadyStored])
      expect(beacon.balances).not.toHaveBeenCalled()
    })

    it("asks for no state older or newer than the finalized one: an old target is unavailable, a new one not finalized", async () => {
      const beacon = createBeacon(RoundSlot),
        { records } = await LiqEthBalanceRecorder.record(
          { beacon, store },
          { indexes: Indexes, targets: { open: targetOf(RoundSlot + 7n), last: targetOf(RoundSlot - 7_200n) }, storedAt: StoredAt }
        )
      expect(records.map(record => [record.reason, record.outcome, record.detail])).toEqual([
        [
          StakingBalanceRecordReason.lastRound,
          StakingBalanceRecordOutcome.unavailable,
          `older than the finalized slot ${RoundSlot}, the oldest state beacon nodes serve; 3 balance(s) missing`
        ],
        [StakingBalanceRecordReason.finalizedBlock, StakingBalanceRecordOutcome.stored, undefined],
        [StakingBalanceRecordReason.openRound, StakingBalanceRecordOutcome.notFinalized, `the finalized slot is ${RoundSlot}`]
      ])
      expect(beacon.balances).toHaveBeenCalledTimes(1)
    })

    it("stores what the beacon state has and names the validators it lacks", async () => {
      const partial = await LiqEthBalanceRecorder.record(
          { beacon: createBeacon(RoundSlot, Indexes.slice(0, 2)), store },
          { indexes: Indexes, targets: {}, storedAt: StoredAt }
        ),
        none = await LiqEthBalanceRecorder.record(
          { beacon: createBeacon(RoundSlot + 1n, []), store },
          { indexes: Indexes, targets: {}, storedAt: StoredAt }
        )
      expect(partial.records[0]).toMatchObject({
        stored: 2,
        outcome: StakingBalanceRecordOutcome.stored,
        detail: "the beacon state has no balance for validator(s) 1657047"
      })
      expect(none.records[0]).toMatchObject({ stored: 0, outcome: StakingBalanceRecordOutcome.unavailable })
    })

    it("writes where and when the balances came from", async () => {
      await LiqEthBalanceRecorder.record({ beacon: createBeacon(RoundSlot), store }, { indexes: Indexes, targets: {}, storedAt: StoredAt })
      const line = JSON.parse(Fs.readFileSync(Path.join(store.path, `4500000${BeaconBalanceStore.ShardExtension}`), "utf8"))
      expect(line).toEqual({
        slot: Number(RoundSlot),
        source: BeaconBalanceSource.beacon,
        from: Nodes,
        storedAt: StoredAt.toISOString(),
        balances: Object.fromEntries(Indexes.map((index, position) => [index, Balances[position]]))
      })
    })

    it("reads no beacon without a node, nor for a pool without validators", async () => {
      const unconfigured = { configured: false, header: jest.fn() } as unknown as BeaconClient,
        beacon = createBeacon(RoundSlot)
      expect(await LiqEthBalanceRecorder.record({ beacon: unconfigured, store }, { indexes: Indexes, targets: {}, storedAt: StoredAt })).toEqual({
        beacon: { read: false },
        records: []
      })
      expect(await LiqEthBalanceRecorder.record({ beacon, store }, { indexes: [], targets: {}, storedAt: StoredAt })).toEqual({
        beacon: { read: false },
        records: []
      })
      expect(beacon.header).not.toHaveBeenCalled()
    })

    it("says why and warns when no beacon node answers, and fails on any other error", async () => {
      const record = jest.spyOn(Logger.prototype, "log"),
        beacon = createBeacon(RoundSlot)
      jest.mocked(beacon.header).mockRejectedValueOnce(new BeaconUnavailableError("beacon unavailable: no node answered /eth/v1/beacon/headers"))
      expect(await LiqEthBalanceRecorder.record({ beacon, store }, { indexes: Indexes, targets: {}, storedAt: StoredAt })).toEqual({
        beacon: { read: false, error: "beacon unavailable: no node answered /eth/v1/beacon/headers" },
        records: []
      })
      expect(record.mock.calls.some(([level, message]) => level === "warn" && String(message).includes("no balances recorded"))).toBe(true)
      jest.mocked(beacon.header).mockRejectedValueOnce(new Error("malformed header"))
      await expect(LiqEthBalanceRecorder.record({ beacon, store }, { indexes: Indexes, targets: {}, storedAt: StoredAt })).rejects.toThrow(
        "malformed header"
      )
    })
  })

  describe("record, importing crank snapshots", () => {
    const snapshotsPath = "/snapshots",
      round = { target: RoundTarget, winner: Deployer, submission: "0x03" },
      unconfigured = { configured: false } as unknown as BeaconClient

    /** Import `files` with the given rounds and committed root. */
    function importing(
      directoryRead: LiqEthYieldSnapshots.Directory,
      rounds: LiqEthYieldRounds.FinalizedRound[] = [round],
      root: string | Error = Bdj5Snapshot.yieldRoot,
      targets: LiqEthYieldRounds.Targets = {}
    ): Promise<LiqEthBalanceRecorder.Result> {
      return LiqEthBalanceRecorder.record(
        { beacon: unconfigured, store },
        {
          indexes: Indexes,
          targets,
          storedAt: StoredAt,
          snapshots: { path: snapshotsPath, directory: directoryRead, rounds, inspector: createInspector(root) }
        }
      )
    }

    it("stores a snapshot whose balances give the root its round's winner committed", async () => {
      const result = await importing(directoryOf(["snapshot_1796759040.json", Bdj5Snapshot]))
      expect(result).toEqual({
        beacon: { read: false },
        records: [
          {
            slot: Bdj5Snapshot.slot,
            time: new Date(Bdj5Snapshot.ts * 1_000),
            reason: StakingBalanceRecordReason.snapshot,
            validators: 3,
            stored: 3,
            from: Path.join(snapshotsPath, "snapshot_1796759040.json"),
            outcome: StakingBalanceRecordOutcome.stored,
            detail: `round ${RoundTarget}, won by ${Deployer}`
          }
        ],
        snapshots: { path: snapshotsPath, files: 1, unreadable: 0 }
      })
      expect(store.balancesAt(Bdj5Snapshot.slot).get("1657046")).toBe(32_177_591_923n)
      expect(JSON.parse(Fs.readFileSync(Path.join(store.path, `4500000${BeaconBalanceStore.ShardExtension}`), "utf8"))).toMatchObject({
        source: BeaconBalanceSource.snapshot,
        from: Path.join(snapshotsPath, "snapshot_1796759040.json")
      })
    })

    it("does not list, or check again, a snapshot whose balances are stored", async () => {
      await importing(directoryOf(["snapshot_1796759040.json", Bdj5Snapshot]))
      const inspector = createInspector(Bdj5Snapshot.yieldRoot),
        result = await LiqEthBalanceRecorder.record(
          { beacon: unconfigured, store },
          {
            indexes: Indexes,
            targets: {},
            storedAt: StoredAt,
            snapshots: { path: snapshotsPath, directory: directoryOf(["snapshot_1796759040.json", Bdj5Snapshot]), rounds: [round], inspector }
          }
        )
      expect(result.records).toEqual([])
      expect(inspector.transactionCall).not.toHaveBeenCalled()
    })

    it("rejects a snapshot the committed root contradicts, and one whose balances do not give its own root", async () => {
      const contradicted = await importing(directoryOf(["snapshot_1796759040.json", Bdj5Snapshot]), [round], `0x${"11".repeat(32)}`),
        inconsistent = await importing(directoryOf(["snapshot_1796759040.json", { ...Bdj5Snapshot, curBalances: ["1", "2", "3"] }])),
        unpaired = await importing(directoryOf(["snapshot_1796759040.json", { ...Bdj5Snapshot, curBalances: ["1"] }]))
      expect(contradicted.records[0]).toMatchObject({
        outcome: StakingBalanceRecordOutcome.rejected,
        stored: 0,
        detail: `round ${RoundTarget} committed 0x${"11".repeat(32)} (won by ${Deployer}); its balances give ${Bdj5Snapshot.yieldRoot}`
      })
      expect(inconsistent.records[0]).toMatchObject({
        outcome: StakingBalanceRecordOutcome.rejected,
        detail: expect.stringContaining(`not the yieldRoot ${Bdj5Snapshot.yieldRoot} it records`)
      })
      expect(unpaired.records[0]).toMatchObject({ outcome: StakingBalanceRecordOutcome.rejected, detail: "snapshot 1796759040 lists 3 validators but 1 balances" })
      expect(store.balancesAt(Bdj5Snapshot.slot)).toEqual(new Map())
    })

    it("leaves unconfirmed a snapshot of a round never finalized, or whose root cannot be read, and waits for an open one", async () => {
      const record = jest.spyOn(Logger.prototype, "log"),
        noRound = await importing(directoryOf(["snapshot_1796759040.json", Bdj5Snapshot]), []),
        open = await importing(directoryOf(["snapshot_1796759040.json", Bdj5Snapshot]), [], Bdj5Snapshot.yieldRoot, { open: RoundTarget }),
        unreadable = await importing(directoryOf(["snapshot_1796759040.json", Bdj5Snapshot]), [round], new Error("node down"))
      expect(noRound.records[0]).toMatchObject({ outcome: StakingBalanceRecordOutcome.unconfirmed, detail: `no finalized round has target ${RoundTarget}` })
      expect(open.records[0]).toMatchObject({ outcome: StakingBalanceRecordOutcome.notFinalized, detail: `round ${RoundTarget} is not finalized yet` })
      expect(unreadable.records[0]).toMatchObject({
        outcome: StakingBalanceRecordOutcome.unconfirmed,
        detail: `round ${RoundTarget}'s committed root could not be read: node down`
      })
      expect(record.mock.calls.some(([level, message]) => level === "warn" && String(message).includes("node down"))).toBe(true)
      expect(store.balancesAt(Bdj5Snapshot.slot)).toEqual(new Map())
    })

    it("imports the last round's snapshot before judging its target, so the target is already stored", async () => {
      const result = await LiqEthBalanceRecorder.record(
        { beacon: createBeacon(RoundSlot + 290n), store },
        {
          indexes: Indexes,
          targets: { last: RoundTarget },
          storedAt: StoredAt,
          snapshots: {
            path: snapshotsPath,
            directory: directoryOf(["snapshot_1796759040.json", Bdj5Snapshot]),
            rounds: [round],
            inspector: createInspector(Bdj5Snapshot.yieldRoot)
          }
        }
      )
      expect(result.records.map(entry => [entry.slot, entry.reason, entry.outcome])).toEqual([
        [Number(RoundSlot), StakingBalanceRecordReason.snapshot, StakingBalanceRecordOutcome.stored],
        [Number(RoundSlot), StakingBalanceRecordReason.lastRound, StakingBalanceRecordOutcome.alreadyStored],
        [Number(RoundSlot + 290n), StakingBalanceRecordReason.finalizedBlock, StakingBalanceRecordOutcome.stored]
      ])
    })

    it("counts and warns about files that are not snapshots, and orders snapshots among the beacon's slots", async () => {
      const record = jest.spyOn(Logger.prototype, "log"),
        result = await LiqEthBalanceRecorder.record(
          { beacon: createBeacon(RoundSlot + 10n), store },
          {
            indexes: Indexes,
            targets: {},
            storedAt: StoredAt,
            snapshots: {
              path: snapshotsPath,
              directory: { files: [{ name: "snapshot_1796759040.json", snapshot: Bdj5Snapshot }], unreadable: [{ name: "snapshot_1.json", error: "bad JSON" }] },
              rounds: [round],
              inspector: createInspector(Bdj5Snapshot.yieldRoot)
            }
          }
        )
      expect(result.records.map(entry => [entry.slot, entry.reason])).toEqual([
        [Bdj5Snapshot.slot, StakingBalanceRecordReason.snapshot],
        [Number(RoundSlot + 10n), StakingBalanceRecordReason.finalizedBlock]
      ])
      expect(result.snapshots).toEqual({ path: snapshotsPath, files: 1, unreadable: 1 })
      expect(
        record.mock.calls.some(([level, message]) => level === "warn" && String(message).includes(`${Path.join(snapshotsPath, "snapshot_1.json")} is not a yield snapshot: bad JSON`))
      ).toBe(true)
    })
  })
})
