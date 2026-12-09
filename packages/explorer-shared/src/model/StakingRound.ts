import type { ContractReference, NativeAmount } from "./DecodedTransaction.js"
import type { StakingFlows } from "./StakingFlows.js"
import type { StakingSource } from "./StakingSource.js"

/** Where a yield round is (identity enum). */
export enum StakingRoundState {
  /** Its reports are being submitted or challenged; nothing is applied yet. */
  open = "open",
  /** Its winning report was applied. */
  finalized = "finalized"
}

/** What a validator's balance before a round was taken from (identity enum). */
export enum StakingEarningsBasis {
  /** Its balance recorded at the previous round's target. */
  recorded = "recorded",
  /** Its deposit: it was activated after the previous round's target, so it started the round from a full deposit. */
  deposit = "deposit"
}

/**
 * One yield round of a staking pool: the oracle's reports for one target time,
 * the one that won, the yield it applied, and what each validator earned
 * between the previous round's target and this one's.
 */
export interface StakingRound {
  /** The time whose validator balances the round reports (a slot's start). */
  target: Date
  /** The slot that starts at the target. */
  slot: bigint
  /** Where the round is. */
  state: StakingRoundState
  /** The reports submitted for the target, in the order they were sent. */
  submissions: StakingRound.Submission[]
  /** The submitter whose report was applied, once finalized. */
  winner?: ContractReference
  /** When it was finalized. */
  finalizedAt?: Date
  /** The transaction that finalized it. */
  transaction?: string
  /** The validators' yield the winning report gave (gains less losses); negative for a loss. */
  yield?: NativeAmount
  /** What the holders' index moved by, when it differs from {@link yield} (part of a yield held back, or a carry released). */
  distributed?: NativeAmount
  /** The holders' index after the round (scaled by 10^27). */
  index?: bigint
  /** Seconds from the previous round's target to this one's; absent for the first round. */
  periodSeconds?: number
  /**
   * The round's validators' balances at the previous round's target (the stake
   * that earned the yield), when every one is known; absent for the first round,
   * whose yield the oracle measured from its seed.
   */
  stake?: NativeAmount
  /** What each validator earned in the round, when asked for. */
  earnings?: StakingRound.Earnings[]
}

export namespace StakingRound {
  /** The decimal places of {@link StakingRound.index} (it is scaled by 10^27). */
  export const IndexDecimals = 27

  /** One report submitted for a round. */
  export interface Submission {
    /** Who sent it. */
    submitter: ContractReference
    /** When it was sent. */
    time: Date
    /** Its transaction. */
    transaction: string
    /** Whether a challenge proved it false. */
    disproved: boolean
  }

  /**
   * What one validator earned in a round: its balance change between the
   * previous round's target and this one's, less the ETH added to it and plus
   * the ETH taken out of it in between.
   */
  export interface Earnings {
    /** The validator. */
    validator: StakingFlows.ValidatorReference
    /** Its balance at the previous round's target (or its deposit), when known. */
    before?: NativeAmount
    /** What {@link before} was taken from. */
    basis?: StakingEarningsBasis
    /** Its balance at the round's target, when known. */
    after?: NativeAmount
    /** {@link after} less {@link before}. */
    change?: NativeAmount
    /** ETH added to it between the two targets (top-ups). */
    topUps: NativeAmount
    /** ETH taken out of it between the two targets (a full exit's balance, partial exits requested). */
    withdrawals: NativeAmount
    /** {@link change} less {@link topUps} plus {@link withdrawals}: what it earned. */
    earned?: NativeAmount
    /** The balance change the winning report revealed for it, when it differs from {@link change}. */
    oracle?: NativeAmount
    /** Why {@link earned} could not be worked out. */
    missing?: string
  }

  /** A pool's yield rounds, as read at one block. */
  export interface List extends StakingSource {
    /** The rounds, oldest first: the latest ones asked for, an open round last. */
    rounds: StakingRound[]
    /** How many rounds the oracle has finalized in all. */
    finalized: number
  }
}
