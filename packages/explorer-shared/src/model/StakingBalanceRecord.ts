import type { StakingSource } from "./StakingSource.js"

/** Why the recorder wanted a slot's balances (identity enum). */
export enum StakingBalanceRecordReason {
  /**
   * The newest finalized epoch's first slot: the oldest state beacon nodes
   * still serve, whether or not that slot has a block.
   */
  finalizedEpoch = "finalizedEpoch",
  /** The open yield round's target. */
  openRound = "openRound",
  /** The last finalized yield round's target. */
  lastRound = "lastRound",
  /** A yield crank's snapshot. */
  snapshot = "snapshot"
}

/** What became of a slot the recorder wanted (identity enum). */
export enum StakingBalanceRecordOutcome {
  /** Balances were read (or imported) and stored; the store lacks none of those wanted. */
  stored = "stored",
  /** The store already had every validator's balance at the slot. */
  alreadyStored = "alreadyStored",
  /** Some of the balances wanted are stored, but the beacon state had none for the others. */
  incomplete = "incomplete",
  /** The slot is not finalized yet; a later run reads it. */
  notFinalized = "notFinalized",
  /** None of the balances wanted could be read: the slot is older than the states nodes keep, or the state has none of them. */
  unavailable = "unavailable",
  /** A snapshot whose round the chain has not finalized, or whose committed root could not be read: nothing confirms it. */
  unconfirmed = "unconfirmed",
  /** A snapshot the chain contradicts: its balances do not give the root its round committed, or its slot is not its round's. */
  rejected = "rejected"
}

/** One slot a balance-recording run wanted, and what became of it. */
export interface StakingBalanceRecord {
  /** The beacon slot. */
  slot: number
  /** When the slot started. */
  time: Date
  /** Why it was wanted. */
  reason: StakingBalanceRecordReason
  /** The validators whose balance at the slot was wanted. */
  validators: number
  /** The balances stored by this run. */
  stored: number
  /** What became of it. */
  outcome: StakingBalanceRecordOutcome
  /** The beacon nodes asked (by host or variable) or the snapshot file the balances came from. */
  from?: string
  /** Why it was not stored, or which round a snapshot belongs to. */
  detail?: string
}

export namespace StakingBalanceRecord {
  /** The yield crank's snapshot directory a run imported from. */
  export interface Snapshots {
    /** The directory. */
    path: string
    /** The snapshots it holds. */
    files: number
    /** The files named like snapshots that are not valid ones. */
    unreadable: number
  }

  /** A balance-recording run: where it read, how many validators the pool has, and each slot it wanted. */
  export interface List extends StakingSource {
    /** The pool's validators (recorded on its staking contract) whose balances are kept. */
    validators: number
    /** The slots wanted, oldest first; a snapshot whose balances were already stored is not listed. */
    records: StakingBalanceRecord[]
    /** The snapshot directory, when the profile names one. */
    snapshots?: Snapshots
    /** The day's epochs, and those no run stored; absent when the beacon chain was not read. */
    recent?: RecentEpochs
  }

  /** The epochs of the last day: the ones a regularly run recorder has stored. */
  export interface RecentEpochs {
    /** How many there are, counted from the store's first reading when that is less than a day old. */
    epochs: number
    /** Those with no balance stored, oldest first. Beacon nodes serve them no longer. */
    missed: MissedEpoch[]
  }

  /** An epoch no run stored a balance of. */
  export interface MissedEpoch {
    /** Its first slot. */
    slot: number
    /** When that slot started. */
    time: Date
  }

  /** The outcomes of a slot that leave balances wanted at it unstored, and unreadable once the next epoch is finalized. */
  export const LostOutcomes: readonly StakingBalanceRecordOutcome[] = [
    StakingBalanceRecordOutcome.unavailable,
    StakingBalanceRecordOutcome.incomplete
  ]

  /**
   * Why a run failed at what it is for: keeping every validator's balance at
   * the finalized epoch.
   *
   * @param list - The run.
   * @returns The reason; nothing when the balances are kept, or there were none to keep (no
   *   validator in the pool, or no beacon node in the profile).
   */
  export function failure(list: List): string {
    if (list.validators === 0 || list.beacon.nodes.length === 0) return undefined
    const { read, error = NoUsableNodeMessage } = list.beacon,
      lost = list.records.find(
        ({ reason, outcome }) => reason === StakingBalanceRecordReason.finalizedEpoch && LostOutcomes.includes(outcome)
      )
    return read ? lost?.detail : error
  }

  /** {@link failure} when every beacon node the profile names was left out (its variable is not set). */
  export const NoUsableNodeMessage = "none of the profile's beacon nodes can be used"
}
