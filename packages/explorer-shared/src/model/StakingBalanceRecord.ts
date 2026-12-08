import type { StakingSource } from "./StakingSource.js"

/** Why the recorder wanted a slot's balances (identity enum). */
export enum StakingBalanceRecordReason {
  /**
   * The newest finalized block's slot: the oldest state beacon nodes still
   * serve, and the slot a yield crank starting now would target.
   */
  finalizedBlock = "finalizedBlock",
  /** The open yield round's target. */
  openRound = "openRound",
  /** The last finalized yield round's target. */
  lastRound = "lastRound",
  /** A yield crank's snapshot. */
  snapshot = "snapshot"
}

/** What became of a slot the recorder wanted (identity enum). */
export enum StakingBalanceRecordOutcome {
  /** Balances were read (or imported) and stored. */
  stored = "stored",
  /** The store already had every validator's balance at the slot. */
  alreadyStored = "alreadyStored",
  /** The slot is not finalized yet; a later run reads it. */
  notFinalized = "notFinalized",
  /** No beacon node served the slot (it is older than the states nodes keep, or none answered). */
  unavailable = "unavailable",
  /** A snapshot whose round the chain has not finalized, or whose committed root could not be read: nothing confirms it. */
  unconfirmed = "unconfirmed",
  /** A snapshot the chain contradicts: its balances do not give the root its round committed. */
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
  }
}
