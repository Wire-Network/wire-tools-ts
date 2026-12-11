import type { BeaconBalanceSource } from "../balances/index.js"
import type { DecodedEvent, NativeAmount } from "./DecodedTransaction.js"
import type { StakingRound } from "./StakingRound.js"
import type { StakingSource } from "./StakingSource.js"
import type { StakingValidator } from "./StakingValidator.js"

/**
 * One validator of a staking pool in depth, as read at one block: its key,
 * operator and stage, when its consensus-layer epochs fall, every event the
 * pool emitted about it, the balances the profile's store holds for it, and
 * what it earned in each yield round it took part in.
 */
export interface StakingValidatorDetail extends StakingSource {
  /** The validator, as the validators view lists it. */
  validator: StakingValidator
  /** When its activation, exit and withdrawable epochs fall, for those it has, when the chain's clock is known. */
  epochTimes: StakingValidatorDetail.EpochTimes
  /** Every event the pool emitted about it, oldest first. */
  lifecycle: StakingValidatorDetail.LifecycleEvent[]
  /** Its balances the profile's store holds. */
  balances: StakingValidatorDetail.Balances
  /** What it earned in each finalized yield round it took part in, oldest first. */
  rounds: StakingValidatorDetail.RoundEarnings[]
}

export namespace StakingValidatorDetail {
  /** How many of the latest stored balances a detail lists unless asked for another number. */
  export const DefaultReadings = 10

  /** When a validator's consensus-layer epochs start. */
  export interface EpochTimes {
    /** Its activation epoch. */
    activation?: Date
    /** Its exit epoch. */
    exit?: Date
    /** Its withdrawable epoch. */
    withdrawable?: Date
  }

  /** One event the pool emitted about the validator. */
  export interface LifecycleEvent extends DecodedEvent {
    /** Its block's time. */
    time: Date
    /** Its block. */
    block: number
    /** The transaction that emitted it. */
    transaction: string
    /** The arguments that name the validator (its key's id or public key, or its index). */
    naming: string[]
  }

  /** The validator's balance at one slot, as the store holds it. */
  export interface Reading {
    /** The slot. */
    slot: bigint
    /** The slot's start, when the chain's clock is known. */
    time?: Date
    /** The balance. */
    balance: NativeAmount
    /** Where it came from. */
    source: BeaconBalanceSource
  }

  /** The validator's stored balances. */
  export interface Balances {
    /** The latest asked for, oldest first. */
    readings: Reading[]
    /** How many the store holds. */
    stored: number
    /** The oldest the store holds, when it is not among {@link readings}. */
    first?: Reading
  }

  /** What the validator earned in one finalized yield round. */
  export interface RoundEarnings {
    /** The round's target time. */
    target: Date
    /** The slot that starts at the target. */
    slot: bigint
    /** When the round was finalized. */
    finalizedAt?: Date
    /** The transaction that finalized it. */
    transaction?: string
    /** The validator's earnings in it. */
    earnings: StakingRound.Earnings
  }
}
