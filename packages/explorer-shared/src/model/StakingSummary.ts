import { unitUtils } from "../utils/index.js"
import type { NativeAmount } from "./DecodedTransaction.js"
import type { StakingFlows } from "./StakingFlows.js"
import type { StakingOperator } from "./StakingOperator.js"
import type { StakingSource } from "./StakingSource.js"
import { StakingValidator, type StakingValidatorStage } from "./StakingValidator.js"
import type { StakingYield, StakingYieldWindow } from "./StakingYield.js"

/**
 * A staking pool's headline figures, as read at one block: its validators by
 * stage and what the beacon chain holds of them, how many operators can add a
 * key, the funds coming in and going out, and the yield with its rates — the
 * validators, operators, flows and yield views in brief.
 */
export interface StakingSummary extends StakingSource {
  /** The validators. */
  validators: StakingSummary.Validators
  /** The operators. */
  operators: StakingSummary.Operators
  /** The funds coming in and going out. */
  flows: StakingSummary.Flows
  /** The yield, when the pool has a yield oracle. */
  yield?: StakingSummary.Yield
}

export namespace StakingSummary {
  /** The validators in brief. */
  export interface Validators {
    /** How many. */
    total: number
    /** How many are in each stage (stages with none left out). */
    stages: Partial<Record<StakingValidatorStage, number>>
    /** How many the beacon chain reports, when a beacon node was read. */
    onBeacon?: number
    /** Their beacon balances, together, when the beacon chain reports any. */
    beaconBalance?: NativeAmount
  }

  /** The operators in brief. */
  export interface Operators {
    /** How many. */
    total: number
    /** How many can register another key now. */
    canAddKey: number
    /** Keys their bonds cover beyond the reserved ones, together. */
    spareKeys: number
  }

  /** The funds coming in and going out, in brief. */
  export interface Flows {
    /** ETH set aside for new validators' deposits. */
    depositReserve: NativeAmount
    /** Keys waiting in the pool's queue for a deposit. */
    pendingKeys: number
    /** How many of those keys the reserve can deposit now. */
    fundableKeys: number
    /** Deposited validators the consensus layer has not activated. */
    inFlight: number
    /** Their deposits, together. */
    inFlightAmount: NativeAmount
    /** Top-ups sent. */
    topUps: number
    /** Exit requests sent. */
    exitRequests: number
    /** Validators leaving the consensus layer, their balance not yet withdrawn. */
    exiting: number
    /** ETH received from the consensus layer. */
    received: NativeAmount
    /** ETH landed from the consensus layer and not yet swept into the pool. */
    unswept: NativeAmount
    /** User withdrawal requests not yet claimed. */
    withdrawalRequests: number
    /** The ETH the withdrawal queue still needs. */
    withdrawalsNeeded: NativeAmount
  }

  /** The annual rates over one period. */
  export interface Rates {
    /** The period. */
    window: StakingYieldWindow
    /** The validators' rate on their stake, when known. */
    validatorRate?: number
    /** The holders' rate from their index, when known. */
    holderRate?: number
  }

  /** The yield in brief. */
  export interface Yield {
    /** How many rounds the oracle has finalized. */
    rounds: number
    /** The validators' yield over those rounds. */
    total: NativeAmount
    /** The holders' index now (scaled by 10^27), once it has moved. */
    index?: bigint
    /** The subsidy rate the pool is configured with, a year, in basis points. */
    subsidyRateBasisPoints?: number
    /** Why the configured subsidy rate could not be read, when its read failed. */
    subsidyRateError?: string
    /** The rates over each period, in the yield view's order. */
    rates: Rates[]
  }

  /** The views a summary is made from (each without where it was read). */
  export interface Parts {
    /** Every validator. */
    validators: StakingValidator[]
    /** Every operator. */
    operators: StakingOperator[]
    /** The flows of funds. */
    flows: Omit<StakingFlows, keyof StakingSource>
    /** The yield, when the pool has a yield oracle. */
    yield?: Omit<StakingYield, keyof StakingSource>
  }

  /**
   * A pool's headline figures from its views.
   *
   * @param parts - The validators, operators, flows and yield.
   * @returns The summary (without where it was read).
   */
  export function create(parts: Parts): Omit<StakingSummary, keyof StakingSource> {
    const { validators, operators, flows, yield: yieldRead } = parts,
      onBeacon = validators.filter(validator => validator.beacon != null),
      { incoming, outgoing } = flows
    return {
      validators: {
        total: validators.length,
        stages: Object.fromEntries(
          StakingValidator.StageOrder.map(stage => [stage, validators.filter(validator => validator.stage === stage).length] as const).filter(
            ([, count]) => count > 0
          )
        ),
        ...(onBeacon.length > 0 && {
          onBeacon: onBeacon.length,
          beaconBalance: unitUtils.ether(onBeacon.reduce((sum, validator) => sum + validator.beacon.balance.value, 0n))
        })
      },
      operators: {
        total: operators.length,
        canAddKey: operators.filter(operator => operator.canAddKey).length,
        spareKeys: operators.reduce((sum, operator) => sum + operator.spareKeys, 0)
      },
      flows: {
        depositReserve: incoming.depositReserve,
        pendingKeys: incoming.pendingKeys,
        fundableKeys: incoming.fundableKeys,
        inFlight: incoming.inFlight.length,
        inFlightAmount: incoming.inFlightAmount,
        topUps: outgoing.topUps.length,
        exitRequests: outgoing.exitRequests.length,
        exiting: outgoing.exiting.length,
        received: outgoing.received,
        unswept: outgoing.unswept,
        withdrawalRequests: outgoing.withdrawals.requests.length,
        withdrawalsNeeded: outgoing.withdrawals.needed
      },
      ...(yieldRead != null && { yield: yieldOf(yieldRead) })
    }
  }

  /** The yield view in brief. */
  function yieldOf(yieldRead: Omit<StakingYield, keyof StakingSource>): Yield {
    const { rounds, total, index, subsidyRateBasisPoints, subsidyRateError, windows } = yieldRead
    return {
      rounds,
      total,
      ...(index != null && { index }),
      ...(subsidyRateBasisPoints != null && { subsidyRateBasisPoints }),
      ...(subsidyRateError != null && { subsidyRateError }),
      rates: windows.map(({ window, validatorRate, holderRate }) => ({
        window,
        ...(validatorRate != null && { validatorRate }),
        ...(holderRate != null && { holderRate })
      }))
    }
  }
}
