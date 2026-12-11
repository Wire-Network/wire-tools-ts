import Path from "node:path"

import { Either } from "@3fv/prelude-ts"
import { mapSeries } from "@wireio/cluster-tool"
import { getLogger } from "@wireio/shared"
import { identity, range, sortBy } from "lodash"
import { match } from "ts-pattern"

import { BeaconBalanceSource, type BeaconBalanceStore } from "../../balances/index.js"
import { BeaconClient, BeaconTime, BeaconUnavailableError } from "../../clients/index.js"
import type { ChainInspectorEVM } from "../../inspectors/evm/index.js"
import {
  StakingBalanceRecordOutcome,
  StakingBalanceRecordReason,
  type StakingBalanceRecord,
  type StakingSource
} from "../../model/index.js"
import { LiqEthYieldRounds } from "./LiqEthYieldRounds.js"
import { LiqEthYieldSnapshots, type LiqEthYieldSnapshot } from "./LiqEthYieldSnapshots.js"

const log = getLogger(__filename)

/**
 * One balance-recording pass over a liqETH pool's validators. Beacon nodes
 * serve no state older than the newest finalized epoch's first slot, so a
 * balance survives only if something stores it while that epoch is the
 * finalized one: the pass imports a yield crank's snapshots whose balances give
 * the root their round committed, then stores every pool validator's balance at
 * that slot and says what became of the open and the last round's targets.
 *
 * The slot is the epoch's, never the finalized block's: when an epoch's first
 * slot has no block, the finalized block is an earlier one, whose own state
 * nodes drop, while the state at the epoch's first slot is the checkpoint every
 * node keeps.
 */
export namespace LiqEthBalanceRecorder {
  /**
   * The order of the reasons at one slot, which is the order a pass handles
   * them in: snapshots are imported before the beacon pass, and the finalized
   * epoch's reading is made before the round targets are judged.
   */
  export const ReasonOrder: readonly StakingBalanceRecordReason[] = [
    StakingBalanceRecordReason.snapshot,
    StakingBalanceRecordReason.finalizedEpoch,
    StakingBalanceRecordReason.openRound,
    StakingBalanceRecordReason.lastRound
  ]

  /**
   * How far back a pass looks for epochs no run stored, in seconds: a day.
   * Lengthening it keeps a gap in the report for longer.
   */
  export const RecentPeriodSec = 86_400n

  /** Where a pass reads and writes. */
  export interface Context {
    /** The beacon nodes (possibly none). */
    beacon: BeaconClient
    /** The profile's balance store. */
    store: BeaconBalanceStore
  }

  /** The crank snapshots to import, and what confirms them. */
  export interface Snapshots {
    /** The snapshot directory. */
    path: string
    /** What it holds. */
    directory: LiqEthYieldSnapshots.Directory
    /** Every round whose finalization is itself final on Ethereum: a stored balance outlives a reorganization, so one may not decide it. */
    rounds: LiqEthYieldRounds.FinalizedRound[]
    /** The chain's slot clock, which says which slot a round's balances are of. */
    time: BeaconTime
    /** Reads a winning submission's committed root. */
    inspector: ChainInspectorEVM
  }

  /** What one pass records. */
  export interface Input {
    /** The pool's validator indexes. */
    indexes: string[]
    /** The oracle's open and last round targets. */
    targets: LiqEthYieldRounds.Targets
    /** The snapshots to import, when the profile names a directory. */
    snapshots?: Snapshots
    /** The time written on what is stored. */
    storedAt: Date
  }

  /** What a pass did. */
  export interface Result {
    /** Whether a beacon node answered, and why not. */
    beacon: Omit<StakingSource.BeaconRead, "nodes">
    /** Each slot it wanted, oldest first. */
    records: StakingBalanceRecord[]
    /** The snapshot directory, when one was imported from. */
    snapshots?: StakingBalanceRecord.Snapshots
    /** The last day's epochs, when a beacon node answered. */
    recent?: StakingBalanceRecord.RecentEpochs
  }

  /**
   * Record what can still be read and import what the chain confirms.
   *
   * @param context - The beacon nodes and the store.
   * @param input - The validators, round targets and snapshots.
   * @returns What became of each slot wanted.
   */
  export async function record(context: Context, input: Input): Promise<Result> {
    const snapshots = input.snapshots != null ? await importSnapshots(context, input, input.snapshots) : [],
      beacon = await recordBeacon(context, input)
    return {
      beacon: { read: beacon.read, ...(beacon.error != null && { error: beacon.error }) },
      records: sortBy([...beacon.records, ...snapshots], [record => record.slot, record => ReasonOrder.indexOf(record.reason)]),
      ...(beacon.recent != null && { recent: beacon.recent }),
      ...(input.snapshots != null && {
        snapshots: {
          path: input.snapshots.path,
          files: input.snapshots.directory.files.length,
          unreadable: input.snapshots.directory.unreadable.length
        }
      })
    }
  }

  /** A slot the beacon pass wants, and why. */
  export interface Wanted {
    /** The slot. */
    slot: bigint
    /** Why. */
    reason: StakingBalanceRecordReason
  }

  /**
   * The slots the beacon pass wants: the finalized epoch's first, and each
   * round target's, at the slot that starts at (or holds) the target time,
   * ordered by slot then {@link ReasonOrder}.
   *
   * @param finalizedSlot - The newest finalized epoch's first slot.
   * @param targets - The open and last round targets, in seconds.
   * @param time - The chain's slot clock.
   * @returns The slots.
   */
  export function wantedSlots(finalizedSlot: bigint, targets: LiqEthYieldRounds.Targets, time: BeaconTime): Wanted[] {
    const rounds: Wanted[] = [
      ...(targets.open != null ? [{ slot: time.slotAt(BeaconTime.toDate(targets.open)), reason: StakingBalanceRecordReason.openRound }] : []),
      ...(targets.last != null ? [{ slot: time.slotAt(BeaconTime.toDate(targets.last)), reason: StakingBalanceRecordReason.lastRound }] : [])
    ]
    return sortBy([{ slot: finalizedSlot, reason: StakingBalanceRecordReason.finalizedEpoch }, ...rounds], [
      wanted => Number(wanted.slot),
      wanted => ReasonOrder.indexOf(wanted.reason)
    ])
  }

  /**
   * The epochs of the last day before the finalized one, and which of them the
   * store has no beacon reading of. They are counted from the store's first
   * reading: the epochs before it were nobody's to record.
   *
   * @param store - The profile's balance store.
   * @param finalizedEpoch - The newest finalized epoch, which the pass itself records.
   * @param time - The chain's slot clock.
   * @returns The epochs.
   */
  export function recentEpochs(store: BeaconBalanceStore, finalizedEpoch: bigint, time: BeaconTime): StakingBalanceRecord.RecentEpochs {
    const started = store.firstSlot(BeaconBalanceSource.beacon)
    if (started == null) return { epochs: 0, missed: [] }
    const slotsPerEpoch = Number(time.slotsPerEpoch),
      finalizedSlot = Number(time.epochSlot(finalizedEpoch)),
      oldest = Math.max(
        Number(time.epochSlot(finalizedEpoch - RecentPeriodSec / time.secondsPerEpoch)),
        Math.ceil(started / slotsPerEpoch) * slotsPerEpoch
      ),
      slots = oldest < finalizedSlot ? range(oldest, finalizedSlot, slotsPerEpoch) : [],
      stored = new Set(store.slots(BeaconBalanceSource.beacon, oldest, finalizedSlot))
    return {
      epochs: slots.length,
      missed: slots.filter(slot => !stored.has(slot)).map(slot => ({ slot, time: time.slotTime(BigInt(slot)) }))
    }
  }

  /** What the beacon pass did. */
  interface BeaconPass {
    read: boolean
    error?: string
    records: StakingBalanceRecord[]
    recent?: StakingBalanceRecord.RecentEpochs
  }

  /** Store the finalized epoch's balances, and say what became of each round target. */
  async function recordBeacon(context: Context, input: Input): Promise<BeaconPass> {
    const { beacon } = context
    if (!beacon.configured || input.indexes.length === 0) return { read: false, records: [] }
    try {
      const [genesis, spec, { finalized }] = [
          await beacon.genesis(),
          await beacon.spec(),
          await beacon.finalityCheckpoints(BeaconClient.NamedState.head)
        ],
        time = BeaconTime.fromBeacon(genesis, spec),
        finalizedEpoch = BigInt(finalized.epoch),
        finalizedSlot = time.epochSlot(finalizedEpoch),
        records = await mapSeries(wantedSlots(finalizedSlot, input.targets, time), wanted =>
          recordSlot(context, input, wanted, finalizedSlot, time)
        )
      return { read: true, records, recent: recentEpochs(context.store, finalizedEpoch, time) }
    } catch (error) {
      if (!(error instanceof BeaconUnavailableError)) throw error
      log.warn(`[explorer] ${error.message}; no balances recorded from the beacon chain`)
      return { read: false, error: error.message, records: [] }
    }
  }

  /** One wanted slot: read and stored when it is the finalized one and something is missing. */
  async function recordSlot(
    context: Context,
    input: Input,
    wanted: Wanted,
    finalizedSlot: bigint,
    time: BeaconTime
  ): Promise<StakingBalanceRecord> {
    const { beacon, store } = context,
      slot = Number(wanted.slot),
      missing = store.missing(slot, input.indexes),
      entry = { slot, time: time.slotTime(wanted.slot), reason: wanted.reason, validators: input.indexes.length, stored: 0 }
    if (missing.length === 0) return { ...entry, outcome: StakingBalanceRecordOutcome.alreadyStored }
    if (wanted.slot > finalizedSlot) {
      return { ...entry, outcome: StakingBalanceRecordOutcome.notFinalized, detail: `the finalized slot is ${finalizedSlot}` }
    }
    if (wanted.slot < finalizedSlot) {
      return {
        ...entry,
        outcome: StakingBalanceRecordOutcome.unavailable,
        detail: `older than the finalized slot ${finalizedSlot}, the oldest state beacon nodes serve; ${missing.length} balance(s) missing`
      }
    }
    const balances = await beacon.balances(slot, missing),
      from = beacon.describe(),
      stored = await store.store({
        slot,
        source: BeaconBalanceSource.beacon,
        from,
        storedAt: input.storedAt.toISOString(),
        balances: Object.fromEntries(balances.map(({ index, balance }) => [index, balance]))
      }),
      // Looked up again, so what another run stored meanwhile counts.
      absent = store.missing(slot, input.indexes)
    return {
      ...entry,
      stored: stored.length,
      from,
      outcome: storedOutcome(stored.length, absent.length, input.indexes.length),
      ...(absent.length > 0 && { detail: `the beacon state has no balance for validator(s) ${absent.join(", ")}` })
    }
  }

  /** What became of a slot that was read: by the balances this run stored, and those the store still lacks of all it wanted. */
  function storedOutcome(stored: number, absent: number, wanted: number): StakingBalanceRecordOutcome {
    return match({ stored, absent })
      .with({ stored: 0, absent: 0 }, () => StakingBalanceRecordOutcome.alreadyStored)
      .with({ absent: 0 }, () => StakingBalanceRecordOutcome.stored)
      .with({ absent: wanted }, () => StakingBalanceRecordOutcome.unavailable)
      .otherwise(() => StakingBalanceRecordOutcome.incomplete)
  }

  /** Import each snapshot whose balances the store lacks and the chain confirms; one not missing anything is not listed. */
  async function importSnapshots(context: Context, input: Input, snapshots: Snapshots): Promise<StakingBalanceRecord[]> {
    snapshots.directory.unreadable.forEach(({ name, error }) =>
      log.warn(`[explorer] ${Path.join(snapshots.path, name)} is not a yield snapshot: ${error}`)
    )
    const wanted = snapshots.directory.files.filter(
      ({ snapshot }) => context.store.missing(snapshot.slot, snapshot.indexes).length > 0
    )
    return mapSeries(wanted, file => importSnapshot(context, input, snapshots, file))
  }

  /** One snapshot: stored when its balances give the root its round's winning submission committed. */
  async function importSnapshot(
    context: Context,
    input: Input,
    snapshots: Snapshots,
    file: LiqEthYieldSnapshots.File
  ): Promise<StakingBalanceRecord> {
    const { snapshot } = file,
      from = Path.join(snapshots.path, file.name),
      entry = {
        slot: snapshot.slot,
        time: BeaconTime.toDate(BigInt(snapshot.ts)),
        reason: StakingBalanceRecordReason.snapshot,
        validators: snapshot.indexes.length,
        stored: 0,
        from
      },
      verdict = await confirm(snapshots, snapshot, input.targets)
    if (verdict.outcome !== StakingBalanceRecordOutcome.stored) return { ...entry, ...verdict }
    const stored = await context.store.store({
      slot: snapshot.slot,
      source: BeaconBalanceSource.snapshot,
      from,
      storedAt: input.storedAt.toISOString(),
      balances: LiqEthYieldSnapshots.balances(snapshot)
    })
    return { ...entry, ...verdict, stored: stored.length }
  }

  /** What confirming a snapshot found. */
  interface Verdict {
    outcome: StakingBalanceRecordOutcome
    detail: string
  }

  /**
   * Whether the chain confirms a snapshot: its balances give its own root, that
   * root is the one its round's winning submission committed, and its slot is
   * one its round's balances are read at. The root covers the validators and
   * their balances but not the slot, so a wrong slot is refused on its own.
   */
  async function confirm(snapshots: Snapshots, snapshot: LiqEthYieldSnapshot, targets: LiqEthYieldRounds.Targets): Promise<Verdict> {
    const target = BigInt(snapshot.ts),
      slots = LiqEthYieldSnapshots.slots(target, snapshots.time),
      computed = Either.try(() => LiqEthYieldSnapshots.root(snapshot)).match({
        Left: (error): Verdict | string => ({ outcome: StakingBalanceRecordOutcome.rejected, detail: error.message }),
        Right: identity<Verdict | string>
      })
    if (typeof computed !== "string") return computed
    if (computed !== snapshot.yieldRoot.toLowerCase()) {
      return {
        outcome: StakingBalanceRecordOutcome.rejected,
        detail: `its balances give root ${computed}, not the yieldRoot ${snapshot.yieldRoot} it records`
      }
    }
    if (!slots.includes(BigInt(snapshot.slot))) {
      return {
        outcome: StakingBalanceRecordOutcome.rejected,
        detail: `round ${target}'s balances are of slot ${slots.join(" or ")}, not the slot ${snapshot.slot} it records`
      }
    }
    const round = snapshots.rounds.find(candidate => candidate.target === target)
    if (round == null) return unfinalizedVerdict(target, targets)
    try {
      const committed = await LiqEthYieldRounds.readCommittedRoot(snapshots.inspector, round)
      return committed === computed
        ? { outcome: StakingBalanceRecordOutcome.stored, detail: `round ${target}, won by ${round.winner}` }
        : {
            outcome: StakingBalanceRecordOutcome.rejected,
            detail: `round ${target} committed ${committed} (won by ${round.winner}); its balances give ${computed}`
          }
    } catch (error) {
      log.warn(`[explorer] round ${target}'s committed root could not be read: ${(error as Error).message}`)
      return {
        outcome: StakingBalanceRecordOutcome.unconfirmed,
        detail: `round ${target}'s committed root could not be read: ${(error as Error).message}`
      }
    }
  }

  /** The verdict on a snapshot whose round no final event finalizes: a later run may confirm it, unless the oracle knows no such round. */
  function unfinalizedVerdict(target: bigint, targets: LiqEthYieldRounds.Targets): Verdict {
    return match(target)
      .when(
        candidate => candidate === targets.open,
        () => ({ outcome: StakingBalanceRecordOutcome.notFinalized, detail: `round ${target} is not finalized yet` })
      )
      .when(
        candidate => candidate === targets.last,
        () => ({
          outcome: StakingBalanceRecordOutcome.notFinalized,
          detail: `the block that finalized round ${target} is not final on Ethereum yet`
        })
      )
      .otherwise(() => ({ outcome: StakingBalanceRecordOutcome.unconfirmed, detail: `no finalized round has target ${target}` }))
  }
}
