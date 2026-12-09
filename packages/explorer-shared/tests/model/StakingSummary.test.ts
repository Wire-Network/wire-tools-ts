import {
  BeaconValidatorStatus,
  StakingOperatorVerdict,
  StakingSummary,
  StakingValidatorStage,
  StakingYieldWindow,
  unitUtils,
  type StakingFlows,
  type StakingOperator,
  type StakingSource,
  type StakingValidator,
  type StakingYield
} from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ethers } from "ethers"

const Ether = 10n ** 18n,
  Operator = { address: ethers.getAddress("0x8950f8c02fc146068f05c795b6bc313a90290800"), label: "deployer" },
  From = new Date("2026-11-01T00:00:00Z"),
  To = new Date("2026-12-08T00:00:00Z")

/** A validator in `stage`, on the beacon chain with `balance` ETH when given. */
function validator(stage: StakingValidatorStage, balance?: bigint): StakingValidator {
  return {
    chain: ChainKind.EVM,
    stage,
    id: "0x01",
    pubkey: `0x${"ab".repeat(48)}`,
    operator: Operator,
    indexRecorded: false,
    ...(balance != null && {
      beacon: {
        status: BeaconValidatorStatus.active_ongoing,
        balance: unitUtils.ether(balance),
        effectiveBalance: unitUtils.ether(32n * Ether),
        slashed: false
      }
    })
  }
}

/** An operator with `spareKeys` spare keys that can or cannot add one. */
function operator(spareKeys: number, canAddKey: boolean): StakingOperator {
  return {
    chain: ChainKind.EVM,
    operator: Operator,
    bond: unitUtils.ether(32n * Ether),
    reserved: unitUtils.ether(0n),
    spareKeys,
    penalties: unitUtils.ether(0n),
    depositFees: unitUtils.ether(0n),
    keys: {},
    canAddKey,
    verdict: canAddKey ? StakingOperatorVerdict.spare : StakingOperatorVerdict.fullyReserved
  }
}

/** `count` placeholder entries (the summary counts them only). */
function entries<T>(count: number): T[] {
  return Array.from({ length: count }, () => ({}) as T)
}

/** Flows with every list's length and amount set. */
function flows(): Omit<StakingFlows, keyof StakingSource> {
  return {
    incoming: {
      depositReserve: unitUtils.ether(64n * Ether),
      stakeBuffer: unitUtils.ether(1n * Ether),
      depositAmount: unitUtils.ether(32n * Ether),
      pendingKeys: 3,
      fundableKeys: 2,
      inFlight: [validator(StakingValidatorStage.deposited)],
      inFlightAmount: unitUtils.ether(32n * Ether)
    },
    outgoing: {
      topUps: entries<StakingFlows.TopUp>(4),
      exitRequests: entries<StakingFlows.ExitRequest>(2),
      exiting: [validator(StakingValidatorStage.exiting)],
      received: unitUtils.ether(33n * Ether),
      unswept: unitUtils.ether(5n * Ether),
      withdrawals: {
        requests: entries<StakingFlows.WithdrawalRequest>(3),
        claimed: 1,
        covered: unitUtils.ether(1n * Ether),
        needed: unitUtils.ether(2n * Ether)
      }
    }
  }
}

/** A yield read with two windows: one with both rates, one with neither. */
function yieldRead(overrides: Partial<StakingYield> = {}): Omit<StakingYield, keyof StakingSource> {
  const window = (name: StakingYieldWindow, rates: Partial<StakingYield.Window>): StakingYield.Window => ({
    window: name,
    from: From,
    to: To,
    rounds: 1,
    validatorYield: unitUtils.ether(Ether / 10n),
    shifted: unitUtils.ether(0n),
    depositFees: unitUtils.ether(0n),
    ...rates
  })
  return {
    rounds: 13,
    total: unitUtils.ether(343_242_000_000_000_000n),
    index: 1_002_839_973_000_000_000_000_000_000n,
    subsidyRateBasisPoints: 283,
    windows: [window(StakingYieldWindow.lastRound, { validatorRate: 0.0251, holderRate: 0.0151 }), window(StakingYieldWindow.week, {})],
    ...overrides
  }
}

describe("StakingSummary", () => {
  describe("create", () => {
    it("counts the validators by stage in stage order, and totals what the beacon chain holds", () => {
      const { validators } = StakingSummary.create({
        validators: [
          validator(StakingValidatorStage.registered),
          validator(StakingValidatorStage.active, 32_100_000_000_000_000_000n),
          validator(StakingValidatorStage.active, 32_050_000_000_000_000_000n),
          validator(StakingValidatorStage.deposited)
        ],
        operators: [],
        flows: flows()
      })
      expect(validators.total).toBe(4)
      expect(Object.entries(validators.stages)).toEqual([
        [StakingValidatorStage.registered, 1],
        [StakingValidatorStage.deposited, 1],
        [StakingValidatorStage.active, 2]
      ])
      expect(validators.onBeacon).toBe(2)
      expect(validators.beaconBalance.value).toBe(64_150_000_000_000_000_000n)
    })

    it("leaves the beacon figures out when no validator was found on the beacon chain", () => {
      const { validators } = StakingSummary.create({ validators: [validator(StakingValidatorStage.registered)], operators: [], flows: flows() })
      expect(validators.onBeacon).toBeUndefined()
      expect(validators.beaconBalance).toBeUndefined()
      expect(StakingSummary.create({ validators: [], operators: [], flows: flows() }).validators).toEqual({ total: 0, stages: {} })
    })

    it("counts the operators that can add a key and their spare keys together", () => {
      const { operators } = StakingSummary.create({
        validators: [],
        operators: [operator(2, true), operator(0, false), operator(1, true)],
        flows: flows()
      })
      expect(operators).toEqual({ total: 3, canAddKey: 2, spareKeys: 3 })
    })

    it("brings each flow down to its count or amount", () => {
      const summary = StakingSummary.create({ validators: [], operators: [], flows: flows() })
      expect(summary.flows).toEqual({
        depositReserve: unitUtils.ether(64n * Ether),
        pendingKeys: 3,
        fundableKeys: 2,
        inFlight: 1,
        inFlightAmount: unitUtils.ether(32n * Ether),
        topUps: 4,
        exitRequests: 2,
        exiting: 1,
        received: unitUtils.ether(33n * Ether),
        unswept: unitUtils.ether(5n * Ether),
        withdrawalRequests: 3,
        withdrawalsNeeded: unitUtils.ether(2n * Ether)
      })
    })

    it("keeps the yield's total, index, subsidy rate and each window's rates", () => {
      const summary = StakingSummary.create({ validators: [], operators: [], flows: flows(), yield: yieldRead() })
      expect(summary.yield).toEqual({
        rounds: 13,
        total: unitUtils.ether(343_242_000_000_000_000n),
        index: 1_002_839_973_000_000_000_000_000_000n,
        subsidyRateBasisPoints: 283,
        rates: [
          { window: StakingYieldWindow.lastRound, validatorRate: 0.0251, holderRate: 0.0151 },
          { window: StakingYieldWindow.week }
        ]
      })
    })

    it("carries a failed subsidy read's reason, and has no yield when none was read", () => {
      const failed = StakingSummary.create({
        validators: [],
        operators: [],
        flows: flows(),
        yield: yieldRead({ subsidyRateBasisPoints: undefined, subsidyRateError: "504 Gateway Timeout", index: undefined })
      })
      expect(failed.yield.subsidyRateError).toBe("504 Gateway Timeout")
      expect(failed.yield).not.toHaveProperty("subsidyRateBasisPoints")
      expect(failed.yield).not.toHaveProperty("index")
      expect(StakingSummary.create({ validators: [], operators: [], flows: flows() })).not.toHaveProperty("yield")
    })
  })
})
