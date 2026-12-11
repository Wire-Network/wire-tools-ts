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
  /** The slot bdj5's first round targeted, two before its finalized epoch's first. */
  RoundSlot = 4_545_470n,
  /** The epoch finalized then, whose first slot had no block. */
  FinalizedEpoch = 142_046n,
  FinalizedSlot = Time.epochSlot(FinalizedEpoch),
  RoundTarget = 1_796_759_040n,
  Deployer = ethers.getAddress("0x8950f8c02fc146068f05c795b6bc313a90290800"),
  Nodes = "lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com",
  StoredAt = new Date("2026-12-08T20:10:00.000Z")

/** The target, in seconds, of a round at a slot. */
function targetOf(slot: bigint): bigint {
  return BigInt(Time.slotTime(slot).getTime() / 1_000)
}

/**
 * A beacon node as hoodi's behave, answering balances for `known` validators:
 * of the states a pass may ask for it serves only the finalized epoch's first
 * slot's. That slot has no block here, so the finalized block is at an earlier
 * one ({@link RoundSlot} in {@link FinalizedEpoch}), whose state it refuses.
 */
function createBeacon(finalizedEpoch = FinalizedEpoch, known = Indexes): BeaconClient {
  const servedSlot = Number(Time.epochSlot(finalizedEpoch)),
    checkpoint = { epoch: String(finalizedEpoch), root: `0x${"ab".repeat(32)}` }
  return {
    configured: true,
    describe: jest.fn(() => Nodes),
    genesis: jest.fn(async () => Genesis),
    spec: jest.fn(async () => Spec),
    header: jest.fn(async () => ({ header: { message: { slot: String(servedSlot - 2) } } })),
    finalityCheckpoints: jest.fn(async () => ({ previous_justified: checkpoint, current_justified: checkpoint, finalized: checkpoint })),
    balances: jest.fn(async (slot: number, ids: string[]) => {
      if (slot !== servedSlot) {
        throw new BeaconUnavailableError(`beacon unavailable: no node answered /eth/v1/beacon/states/${slot}/validator_balances (${Nodes})`)
      }
      return ids.filter(id => known.includes(id)).map(id => ({ index: id, balance: Balances[Indexes.indexOf(id)] }))
    })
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
    it("wants the finalized epoch's slot and each round's target slot, by slot, the finalized epoch first at a shared slot", () => {
      expect(
        LiqEthBalanceRecorder.wantedSlots(RoundSlot + 100n, { open: targetOf(RoundSlot + 200n), last: targetOf(RoundSlot) }, Time)
      ).toEqual([
        { slot: RoundSlot, reason: StakingBalanceRecordReason.lastRound },
        { slot: RoundSlot + 100n, reason: StakingBalanceRecordReason.finalizedEpoch },
        { slot: RoundSlot + 200n, reason: StakingBalanceRecordReason.openRound }
      ])
      expect(LiqEthBalanceRecorder.wantedSlots(RoundSlot, { open: targetOf(RoundSlot) }, Time)).toEqual([
        { slot: RoundSlot, reason: StakingBalanceRecordReason.finalizedEpoch },
        { slot: RoundSlot, reason: StakingBalanceRecordReason.openRound }
      ])
    })

    it("places a target between slots in the slot holding it", () => {
      expect(LiqEthBalanceRecorder.wantedSlots(RoundSlot, { last: targetOf(RoundSlot) + 5n }, Time)[0]).toEqual({
        slot: RoundSlot,
        reason: StakingBalanceRecordReason.finalizedEpoch
      })
    })
  })

  describe("record", () => {
    it("stores the finalized epoch's balances once, though its first slot has no block, and finds the round that targeted it already stored", async () => {
      const beacon = createBeacon(),
        result = await LiqEthBalanceRecorder.record(
          { beacon, store },
          { indexes: Indexes, targets: { last: targetOf(FinalizedSlot) }, storedAt: StoredAt }
        )
      expect(result).toEqual({
        beacon: { read: true },
        recent: { epochs: 0, missed: [] },
        records: [
          {
            slot: Number(FinalizedSlot),
            time: Time.slotTime(FinalizedSlot),
            reason: StakingBalanceRecordReason.finalizedEpoch,
            validators: 3,
            stored: 3,
            from: Nodes,
            outcome: StakingBalanceRecordOutcome.stored
          },
          {
            slot: Number(FinalizedSlot),
            time: Time.slotTime(FinalizedSlot),
            reason: StakingBalanceRecordReason.lastRound,
            validators: 3,
            stored: 0,
            outcome: StakingBalanceRecordOutcome.alreadyStored
          }
        ]
      })
      expect(beacon.finalityCheckpoints).toHaveBeenCalledWith(BeaconClient.NamedState.head)
      expect(beacon.balances).toHaveBeenCalledTimes(1)
      expect(beacon.balances).toHaveBeenCalledWith(Number(FinalizedSlot), Indexes)
      expect(store.balancesAt(Number(FinalizedSlot))).toEqual(new Map(Indexes.map((index, position) => [index, BigInt(Balances[position])])))
    })

    it("reads nothing again once the finalized epoch is stored", async () => {
      await LiqEthBalanceRecorder.record({ beacon: createBeacon(), store }, { indexes: Indexes, targets: {}, storedAt: StoredAt })
      const beacon = createBeacon(),
        { records } = await LiqEthBalanceRecorder.record({ beacon, store }, { indexes: Indexes, targets: {}, storedAt: StoredAt })
      expect(records.map(record => record.outcome)).toEqual([StakingBalanceRecordOutcome.alreadyStored])
      expect(beacon.balances).not.toHaveBeenCalled()
    })

    it("asks for no state older or newer than the finalized one: an old target is unavailable, a new one not finalized", async () => {
      const beacon = createBeacon(),
        { records } = await LiqEthBalanceRecorder.record(
          { beacon, store },
          { indexes: Indexes, targets: { open: targetOf(FinalizedSlot + 7n), last: targetOf(RoundSlot) }, storedAt: StoredAt }
        )
      expect(records.map(record => [record.reason, record.outcome, record.detail])).toEqual([
        [
          StakingBalanceRecordReason.lastRound,
          StakingBalanceRecordOutcome.unavailable,
          `older than the finalized slot ${FinalizedSlot}, the oldest state beacon nodes serve; 3 balance(s) missing`
        ],
        [StakingBalanceRecordReason.finalizedEpoch, StakingBalanceRecordOutcome.stored, undefined],
        [StakingBalanceRecordReason.openRound, StakingBalanceRecordOutcome.notFinalized, `the finalized slot is ${FinalizedSlot}`]
      ])
      expect(beacon.balances).toHaveBeenCalledTimes(1)
    })

    it("stores what the beacon state has, incomplete without the validators it lacks, which it names", async () => {
      const partial = await LiqEthBalanceRecorder.record(
          { beacon: createBeacon(FinalizedEpoch, Indexes.slice(0, 2)), store },
          { indexes: Indexes, targets: {}, storedAt: StoredAt }
        ),
        none = await LiqEthBalanceRecorder.record(
          { beacon: createBeacon(FinalizedEpoch + 1n, []), store },
          { indexes: Indexes, targets: {}, storedAt: StoredAt }
        )
      expect(partial.records[0]).toMatchObject({
        stored: 2,
        outcome: StakingBalanceRecordOutcome.incomplete,
        detail: "the beacon state has no balance for validator(s) 1657047"
      })
      expect(none.records[0]).toMatchObject({ stored: 0, outcome: StakingBalanceRecordOutcome.unavailable })
    })

    it("stays incomplete, asking for the rest only, until a later run reads them", async () => {
      const input: LiqEthBalanceRecorder.Input = { indexes: Indexes, targets: {}, storedAt: StoredAt },
        recordThrough = (beacon: BeaconClient) => LiqEthBalanceRecorder.record({ beacon, store }, input),
        short = createBeacon(FinalizedEpoch, Indexes.slice(0, 2)),
        whole = createBeacon()
      await recordThrough(short)
      expect((await recordThrough(short)).records[0]).toMatchObject({ stored: 0, outcome: StakingBalanceRecordOutcome.incomplete })
      expect((await recordThrough(whole)).records[0]).toMatchObject({ stored: 1, outcome: StakingBalanceRecordOutcome.stored })
      expect(whole.balances).toHaveBeenCalledWith(Number(FinalizedSlot), ["1657047"])
    })

    it("counts the balances another run stored while it read", async () => {
      const beacon = createBeacon(FinalizedEpoch, Indexes.slice(0, 2)),
        readShort = jest.mocked(beacon.balances).getMockImplementation()
      jest.mocked(beacon.balances).mockImplementationOnce(async (slot, ids) => {
        await LiqEthBalanceRecorder.record(
          { beacon: createBeacon(FinalizedEpoch, Indexes.slice(2)), store },
          { indexes: Indexes, targets: {}, storedAt: StoredAt }
        )
        return readShort(slot, ids)
      })
      const { records } = await LiqEthBalanceRecorder.record({ beacon, store }, { indexes: Indexes, targets: {}, storedAt: StoredAt })
      expect(records[0]).toMatchObject({ stored: 2, outcome: StakingBalanceRecordOutcome.stored })
      expect(records[0].detail).toBeUndefined()
    })

    it("finds the balances already stored when another run stores them between its look and its own write", async () => {
      const beacon = createBeacon(),
        readAll = jest.mocked(beacon.balances).getMockImplementation()
      jest.mocked(beacon.balances).mockImplementationOnce(async (slot, ids) => {
        await LiqEthBalanceRecorder.record({ beacon: createBeacon(), store }, { indexes: Indexes, targets: {}, storedAt: StoredAt })
        return readAll(slot, ids)
      })
      const { records } = await LiqEthBalanceRecorder.record({ beacon, store }, { indexes: Indexes, targets: {}, storedAt: StoredAt })
      expect(records).toMatchObject([{ stored: 0, outcome: StakingBalanceRecordOutcome.alreadyStored }])
    })

    it("keeps nothing, saying why, when finality moves on before the balances are read", async () => {
      const beacon = createBeacon()
      jest.mocked(beacon.finalityCheckpoints).mockImplementationOnce(() => createBeacon(FinalizedEpoch - 1n).finalityCheckpoints(BeaconClient.NamedState.head))
      const result = await LiqEthBalanceRecorder.record({ beacon, store }, { indexes: Indexes, targets: {}, storedAt: StoredAt })
      expect(result).toEqual({
        beacon: { read: false, error: expect.stringContaining(`no node answered /eth/v1/beacon/states/${FinalizedSlot - 32n}/validator_balances`) },
        records: []
      })
    })

    it("writes where and when the balances came from", async () => {
      await LiqEthBalanceRecorder.record({ beacon: createBeacon(), store }, { indexes: Indexes, targets: {}, storedAt: StoredAt })
      const line = JSON.parse(Fs.readFileSync(Path.join(store.path, `4500000${BeaconBalanceStore.ShardExtension}`), "utf8"))
      expect(line).toEqual({
        slot: Number(FinalizedSlot),
        source: BeaconBalanceSource.beacon,
        from: Nodes,
        storedAt: StoredAt.toISOString(),
        balances: Object.fromEntries(Indexes.map((index, position) => [index, Balances[position]]))
      })
    })

    it("reads no beacon without a node, nor for a pool without validators", async () => {
      const unconfigured = { configured: false } as unknown as BeaconClient,
        beacon = createBeacon()
      expect(await LiqEthBalanceRecorder.record({ beacon: unconfigured, store }, { indexes: Indexes, targets: {}, storedAt: StoredAt })).toEqual({
        beacon: { read: false },
        records: []
      })
      expect(await LiqEthBalanceRecorder.record({ beacon, store }, { indexes: [], targets: {}, storedAt: StoredAt })).toEqual({
        beacon: { read: false },
        records: []
      })
      expect(beacon.finalityCheckpoints).not.toHaveBeenCalled()
    })

    it("says why and warns when no beacon node answers, and fails on any other error", async () => {
      const record = jest.spyOn(Logger.prototype, "log"),
        beacon = createBeacon()
      jest.mocked(beacon.finalityCheckpoints).mockRejectedValueOnce(new BeaconUnavailableError("beacon unavailable: no node answered /eth/v1/beacon/states/head/finality_checkpoints"))
      expect(await LiqEthBalanceRecorder.record({ beacon, store }, { indexes: Indexes, targets: {}, storedAt: StoredAt })).toEqual({
        beacon: { read: false, error: "beacon unavailable: no node answered /eth/v1/beacon/states/head/finality_checkpoints" },
        records: []
      })
      expect(record.mock.calls.some(([level, message]) => level === "warn" && String(message).includes("no balances recorded"))).toBe(true)
      jest.mocked(beacon.finalityCheckpoints).mockRejectedValueOnce(new Error("malformed checkpoints"))
      await expect(LiqEthBalanceRecorder.record({ beacon, store }, { indexes: Indexes, targets: {}, storedAt: StoredAt })).rejects.toThrow(
        "malformed checkpoints"
      )
    })
  })

  describe("recentEpochs", () => {
    /** A day's epochs, at 384 seconds each. */
    const EpochsPerDay = 225n

    /** Store a beacon reading at each epoch's first slot. */
    async function storeEpochs(...epochs: bigint[]): Promise<void> {
      for (const epoch of epochs) {
        await store.store({
          slot: Number(Time.epochSlot(epoch)),
          source: BeaconBalanceSource.beacon,
          from: Nodes,
          storedAt: StoredAt.toISOString(),
          balances: { [Indexes[0]]: Balances[0] }
        })
      }
    }

    it("looks back over nothing before the first reading", () => {
      expect(LiqEthBalanceRecorder.recentEpochs(store, FinalizedEpoch, Time)).toEqual({ epochs: 0, missed: [] })
    })

    it("names the epochs not stored since the first reading, leaving the finalized one to the pass that records it", async () => {
      await storeEpochs(FinalizedEpoch - 5n, FinalizedEpoch - 4n, FinalizedEpoch - 1n)
      expect(LiqEthBalanceRecorder.recentEpochs(store, FinalizedEpoch, Time)).toEqual({
        epochs: 5,
        missed: [FinalizedEpoch - 3n, FinalizedEpoch - 2n].map(epoch => ({ slot: Number(Time.epochSlot(epoch)), time: Time.epochTime(epoch) }))
      })
    })

    it("looks back a day and no further", async () => {
      await storeEpochs(FinalizedEpoch - EpochsPerDay - 1n, FinalizedEpoch - 1n)
      const { epochs, missed } = LiqEthBalanceRecorder.recentEpochs(store, FinalizedEpoch, Time)
      expect(epochs).toBe(Number(EpochsPerDay))
      expect(missed).toHaveLength(Number(EpochsPerDay) - 1)
      expect(missed[0].slot).toBe(Number(Time.epochSlot(FinalizedEpoch - EpochsPerDay)))
    })

    it("counts no crank snapshot as a recording", async () => {
      await store.store({
        slot: Number(Time.epochSlot(FinalizedEpoch - 1n)),
        source: BeaconBalanceSource.snapshot,
        from: "snapshot_1.json",
        storedAt: StoredAt.toISOString(),
        balances: { [Indexes[0]]: Balances[0] }
      })
      expect(LiqEthBalanceRecorder.recentEpochs(store, FinalizedEpoch, Time).epochs).toBe(0)
      await storeEpochs(FinalizedEpoch - 2n)
      expect(LiqEthBalanceRecorder.recentEpochs(store, FinalizedEpoch, Time).missed.map(({ slot }) => slot)).toEqual([
        Number(Time.epochSlot(FinalizedEpoch - 1n))
      ])
    })

    it("is part of a pass that reads the beacon chain", async () => {
      await storeEpochs(FinalizedEpoch - 2n)
      const { recent } = await LiqEthBalanceRecorder.record(
        { beacon: createBeacon(), store },
        { indexes: Indexes, targets: {}, storedAt: StoredAt }
      )
      expect(recent).toMatchObject({ epochs: 2, missed: [{ slot: Number(Time.epochSlot(FinalizedEpoch - 1n)) }] })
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
          snapshots: { path: snapshotsPath, directory: directoryRead, rounds, time: Time, inspector: createInspector(root) }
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
            snapshots: { path: snapshotsPath, directory: directoryOf(["snapshot_1796759040.json", Bdj5Snapshot]), rounds: [round], time: Time, inspector }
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

    it("rejects a snapshot at a slot that is not its round's, though its balances give the committed root", async () => {
      const mistyped = await importing(directoryOf(["snapshot_1796759040.json", { ...Bdj5Snapshot, slot: Bdj5Snapshot.slot - 1 }]))
      expect(mistyped.records[0]).toMatchObject({
        outcome: StakingBalanceRecordOutcome.rejected,
        stored: 0,
        detail: `round ${RoundTarget}'s balances are of slot ${RoundSlot}, not the slot ${RoundSlot - 1n} it records`
      })
      expect(store.balancesAt(Bdj5Snapshot.slot - 1)).toEqual(new Map())
    })

    it("takes a round at an epoch's first slot at that slot or, as the crank once read it, the one before", async () => {
      const target = targetOf(FinalizedSlot),
        atSlot = (slot: bigint) =>
          importing(directoryOf([`snapshot_${target}.json`, { ...Bdj5Snapshot, ts: Number(target), slot: Number(slot) }]), [{ ...round, target }]),
        records = [
          ...(await atSlot(FinalizedSlot - 1n)).records,
          ...(await atSlot(FinalizedSlot)).records,
          ...(await atSlot(FinalizedSlot - 2n)).records
        ]
      expect(records.map(({ slot, outcome }) => [slot, outcome])).toEqual([
        [Number(FinalizedSlot - 1n), StakingBalanceRecordOutcome.stored],
        [Number(FinalizedSlot), StakingBalanceRecordOutcome.stored],
        [Number(FinalizedSlot - 2n), StakingBalanceRecordOutcome.rejected]
      ])
    })

    it("waits for Ethereum to finalize the block that finalized the oracle's last round", async () => {
      const { records } = await importing(directoryOf(["snapshot_1796759040.json", Bdj5Snapshot]), [], Bdj5Snapshot.yieldRoot, { last: RoundTarget })
      expect(records[0]).toMatchObject({
        outcome: StakingBalanceRecordOutcome.notFinalized,
        detail: `the block that finalized round ${RoundTarget} is not final on Ethereum yet`
      })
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
        { beacon: createBeacon(), store },
        {
          indexes: Indexes,
          targets: { last: RoundTarget },
          storedAt: StoredAt,
          snapshots: {
            path: snapshotsPath,
            directory: directoryOf(["snapshot_1796759040.json", Bdj5Snapshot]),
            rounds: [round],
            time: Time,
            inspector: createInspector(Bdj5Snapshot.yieldRoot)
          }
        }
      )
      expect(result.records.map(entry => [entry.slot, entry.reason, entry.outcome])).toEqual([
        [Number(RoundSlot), StakingBalanceRecordReason.snapshot, StakingBalanceRecordOutcome.stored],
        [Number(RoundSlot), StakingBalanceRecordReason.lastRound, StakingBalanceRecordOutcome.alreadyStored],
        [Number(FinalizedSlot), StakingBalanceRecordReason.finalizedEpoch, StakingBalanceRecordOutcome.stored]
      ])
    })

    it("counts and warns about files that are not snapshots, and orders snapshots among the beacon's slots", async () => {
      const record = jest.spyOn(Logger.prototype, "log"),
        result = await LiqEthBalanceRecorder.record(
          { beacon: createBeacon(), store },
          {
            indexes: Indexes,
            targets: {},
            storedAt: StoredAt,
            snapshots: {
              path: snapshotsPath,
              directory: { files: [{ name: "snapshot_1796759040.json", snapshot: Bdj5Snapshot }], unreadable: [{ name: "snapshot_1.json", error: "bad JSON" }] },
              rounds: [round],
              time: Time,
              inspector: createInspector(Bdj5Snapshot.yieldRoot)
            }
          }
        )
      expect(result.records.map(entry => [entry.slot, entry.reason])).toEqual([
        [Bdj5Snapshot.slot, StakingBalanceRecordReason.snapshot],
        [Number(FinalizedSlot), StakingBalanceRecordReason.finalizedEpoch]
      ])
      expect(result.snapshots).toEqual({ path: snapshotsPath, files: 1, unreadable: 1 })
      expect(
        record.mock.calls.some(([level, message]) => level === "warn" && String(message).includes(`${Path.join(snapshotsPath, "snapshot_1.json")} is not a yield snapshot: bad JSON`))
      ).toBe(true)
    })
  })
})
