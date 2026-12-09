import type { NativeAmount } from "./DecodedTransaction.js"
import type { StakingSource } from "./StakingSource.js"

/** A period a pool's yield is measured over (identity enum). */
export enum StakingYieldWindow {
  /** From the previous round's finalization to the latest one's. */
  lastRound = "lastRound",
  /** The last 7 days. */
  week = "week",
  /** The last 30 days. */
  month = "month",
  /** From the pool's start. */
  sinceStart = "sinceStart"
}

/**
 * A staking pool's yield: what its validators earned in every round the
 * oracle finalized, and the annual rates over recent periods — the
 * validators' rate on the stake that earned it, and the holders' rate from
 * their index, which also rises with deposit fees and value shifted to them
 * (the subsidy).
 */
export interface StakingYield extends StakingSource {
  /** How many rounds the oracle has finalized. */
  rounds: number
  /** The validators' yield over every finalized round. */
  total: NativeAmount
  /** {@link total} over {@link rounds}, once there is a round. */
  averagePerRound?: NativeAmount
  /** The holders' index now (scaled by 10^27, as {@link StakingRound.index}), once it has moved. */
  index?: bigint
  /** The subsidy rate the pool is configured with, a year, in basis points. */
  subsidyRateBasisPoints?: number
  /** Why the configured subsidy rate could not be read, when its read failed. */
  subsidyRateError?: string
  /** When the pool started (its first event). */
  start?: Date
  /** The rates over each {@link StakingYieldWindow}. */
  windows: StakingYield.Window[]
}

export namespace StakingYield {
  /** Basis points in a whole. */
  export const BasisPointsPerWhole = 10_000
  /** Seconds in the year an annual rate scales to (365 days). */
  export const SecondsPerYear = 31_536_000

  /** The yield over one period. */
  export interface Window {
    /** Which period. */
    window: StakingYieldWindow
    /** Its start. */
    from: Date
    /** Its end. */
    to: Date
    /** The rounds finalized in it. */
    rounds: number
    /** The validators' yield those rounds applied. */
    validatorYield: NativeAmount
    /**
     * The validators' annual rate: the yield over the stake that earned it,
     * times the time it was staked, scaled to a year (a fraction, 0.03 for 3%);
     * absent when no round in the period has a known stake.
     */
    validatorRate?: number
    /** The holders' annual rate from their index over the period, simple (not compounded), as a fraction. */
    holderRate?: number
    /** Value shifted to the holders in the period (the subsidy, and any other shift). */
    shifted: NativeAmount
    /** Deposit fees paid in the period (each raises the holders' index). */
    depositFees: NativeAmount
  }
}
