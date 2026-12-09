import { LiqEthContract, LiqEthReader, LiqEthYield, StakingRoundState, StakingYield, StakingYieldWindow, unitUtils, type LiqEthEvents, type StakingRound } from "@wireio/explorer-shared"
import { Logger } from "@wireio/shared"
import { ethers } from "ethers"

import { contractAddress, createDeployment, createEvent, createFakeInspector } from "./stakingFixtures.js"

const Ether = 10n ** 18n,
  Gwei = 10n ** 9n,
  Unit = LiqEthYield.UnitIndex,
  /** bdj5's three latest rounds' figures (bdj4's rounds 11 and 12, bdj5's first V3 round). */
  Start = new Date("2026-11-01T00:00:00Z"),
  ReadAt = new Date("2026-12-08T12:00:00Z"),
  [First, Second, Third] = [new Date("2026-11-10T00:00:00Z"), new Date("2026-11-11T00:00:00Z"), new Date("2026-12-08T10:00:00Z")],
  [FirstIndex, SecondIndex, ThirdIndex] = [1_001_728_814_197_916_666_666_666_666n, 1_001_734_870_656_250_000_000_000_000n, 1_002_839_973_199_599_462_740_457_358n],
  SecondStake = 96_165_966_163n * Gwei,
  ThirdStake = 96_166_547_583n * Gwei,
  ThirdYield = 176_693_918n * Gwei,
  ThirdPeriod = 2_308_584

/** A finalized round. */
function round(finalizedAt: Date, yieldWei: bigint, fields: Partial<StakingRound> = {}): StakingRound {
  return {
    target: finalizedAt,
    slot: 0n,
    state: StakingRoundState.finalized,
    submissions: [],
    finalizedAt,
    yield: unitUtils.ether(yieldWei),
    ...fields
  }
}

/** The three rounds, their index moves, a subsidy shift and two deposit fees, read at {@link ReadAt}. */
function inputs(overrides: Partial<LiqEthYield.Inputs> = {}): LiqEthYield.Inputs {
  return {
    rounds: [
      round(First, 815_711n * Gwei),
      round(Second, 581_420n * Gwei, { stake: unitUtils.ether(SecondStake), periodSeconds: 10_368 }),
      round(Third, ThirdYield, { stake: unitUtils.ether(ThirdStake), periodSeconds: ThirdPeriod })
    ],
    indexHistory: [
      { time: First, index: FirstIndex },
      { time: Second, index: SecondIndex },
      { time: Third, index: ThirdIndex }
    ],
    shifts: [{ time: new Date("2026-12-05T00:00:00Z"), amount: Ether / 100n }],
    depositFees: [
      { time: new Date("2026-11-05T00:00:00Z"), amount: Ether / 1_000n },
      { time: new Date("2026-12-07T00:00:00Z"), amount: 2n * (Ether / 1_000n) }
    ],
    subsidyRateBasisPoints: 300,
    start: Start,
    readAt: ReadAt,
    ...overrides
  }
}

/** The seconds between two times. */
function secondsBetween(from: Date, to: Date): bigint {
  return BigInt((to.getTime() - from.getTime()) / 1_000)
}

describe("LiqEthYield", () => {
  describe("annualRate", () => {
    it("scales a gain over a base and the seconds it took to a year", () => {
      expect(LiqEthYield.annualRate(3n, 100n, BigInt(StakingYield.SecondsPerYear))).toBeCloseTo(0.03, 12)
      expect(LiqEthYield.annualRate(3n, 100n * BigInt(StakingYield.SecondsPerYear) * 2n)).toBeCloseTo(0.015, 12)
      expect(LiqEthYield.annualRate(-1n, 100n, BigInt(StakingYield.SecondsPerYear))).toBeCloseTo(-0.01, 12)
    })

    it("has no rate on a zero base or a zero time", () => {
      expect(LiqEthYield.annualRate(1n, 0n)).toBeUndefined()
      expect(LiqEthYield.annualRate(1n, 100n, 0n)).toBeUndefined()
    })
  })

  describe("indexAt", () => {
    const history = inputs().indexHistory

    it("is the index after the last move at or before the time, and one before the first", () => {
      expect(LiqEthYield.indexAt(history, Second)).toBe(SecondIndex)
      expect(LiqEthYield.indexAt(history, new Date("2026-11-20T00:00:00Z"))).toBe(SecondIndex)
      expect(LiqEthYield.indexAt(history, Start)).toBe(Unit)
      expect(LiqEthYield.indexAt([], ReadAt)).toBe(Unit)
    })
  })

  describe("periodsOf", () => {
    it("measures the last round between the last two finalizations, the days back from the read, and since the start", () => {
      expect(LiqEthYield.periodsOf(inputs())).toEqual([
        [StakingYieldWindow.lastRound, Second, Third],
        [StakingYieldWindow.week, new Date("2026-12-01T12:00:00Z"), ReadAt],
        [StakingYieldWindow.month, new Date("2026-11-08T12:00:00Z"), ReadAt],
        [StakingYieldWindow.sinceStart, Start, ReadAt]
      ])
    })

    it("starts a first round and every period at the pool's start, and has no round or start period without one", () => {
      const young = inputs({ rounds: [round(Second, 1n)], start: new Date("2026-12-05T00:00:00Z") })
      expect(LiqEthYield.periodsOf(young)).toEqual([
        [StakingYieldWindow.lastRound, young.start, Second],
        [StakingYieldWindow.week, young.start, ReadAt],
        [StakingYieldWindow.month, young.start, ReadAt],
        [StakingYieldWindow.sinceStart, young.start, ReadAt]
      ])
      expect(LiqEthYield.periodsOf(inputs({ rounds: [], start: undefined })).map(([window]) => window)).toEqual([
        StakingYieldWindow.week,
        StakingYieldWindow.month
      ])
    })
  })

  describe("build", () => {
    it("totals the rounds' yield and averages it a round, with the index now and the configured rate", () => {
      const built = LiqEthYield.build(inputs()),
        total = 815_711n * Gwei + 581_420n * Gwei + ThirdYield
      expect(built).toMatchObject({
        rounds: 3,
        total: { value: total, symbol: "ETH" },
        averagePerRound: { value: total / 3n },
        index: ThirdIndex,
        subsidyRateBasisPoints: 300,
        start: Start
      })
    })

    it("rates the validators on the stake that earned each round's yield, and the holders on their index", () => {
      const [lastRound, week, month, sinceStart] = LiqEthYield.build(inputs()).windows,
        thirdRate = LiqEthYield.annualRate(ThirdYield, ThirdStake * BigInt(ThirdPeriod))
      expect(thirdRate).toBeCloseTo(0.0251, 4)
      expect(lastRound).toMatchObject({
        window: StakingYieldWindow.lastRound,
        rounds: 1,
        validatorYield: { value: ThirdYield },
        validatorRate: thirdRate,
        holderRate: LiqEthYield.annualRate(ThirdIndex - SecondIndex, SecondIndex, secondsBetween(Second, Third)),
        shifted: { value: Ether / 100n },
        depositFees: { value: 2n * (Ether / 1_000n) }
      })
      expect(week).toMatchObject({ rounds: 1, validatorRate: thirdRate })
      expect(month).toMatchObject({
        rounds: 3,
        validatorRate: LiqEthYield.annualRate(
          581_420n * Gwei + ThirdYield,
          SecondStake * 10_368n + ThirdStake * BigInt(ThirdPeriod)
        ),
        holderRate: LiqEthYield.annualRate(ThirdIndex - Unit, Unit, secondsBetween(month.from, ReadAt)),
        depositFees: { value: 2n * (Ether / 1_000n) }
      })
      expect(sinceStart.depositFees.value).toBe(3n * (Ether / 1_000n))
    })

    it("counts the last round in its period even when it was finalized at the pool's start", () => {
      const [lastRound] = LiqEthYield.build(inputs({ rounds: [round(Start, 5n)], start: Start })).windows
      expect(lastRound).toMatchObject({ window: StakingYieldWindow.lastRound, from: Start, to: Start, rounds: 1, validatorYield: { value: 5n } })
      expect(lastRound).not.toHaveProperty("holderRate")
    })

    it("has no validator rate without a round of known stake, and nothing to average without rounds", () => {
      const built = LiqEthYield.build(inputs({ rounds: [round(First, 1n)], indexHistory: [], subsidyRateBasisPoints: undefined }))
      expect(built.windows.every(window => window.validatorRate == null)).toBe(true)
      expect(built.windows.every(window => window.holderRate === 0)).toBe(true)
      expect(built).not.toHaveProperty("index")
      expect(built).not.toHaveProperty("subsidyRateBasisPoints")
      const empty = LiqEthYield.build(inputs({ rounds: [] }))
      expect(empty).toMatchObject({ rounds: 0, total: { value: 0n } })
      expect(empty).not.toHaveProperty("averagePerRound")
    })
  })

  describe("read", () => {
    it("reads the index moves, the shifts and the deposit fees with their times, the configured rate, and the start", async () => {
      const fixture = createDeployment({
          [LiqEthContract.LiqEthToken]: ["event IndexIncreased(uint256 newIndex, uint256 tokenReward)"],
          [LiqEthContract.DepositManager]: ["function dailyRateBPS() view returns (uint64)"]
        }),
        { inspector } = createFakeInspector((_contract, name) => (name === LiqEthYield.SubsidyRateView ? 300n : undefined)),
        getBlock = jest.fn(async (block: number) => ({ timestamp: 1_796_000_000 + block }))
      Object.assign(inspector, { provider: { getBlock } })
      const token = contractAddress(LiqEthContract.LiqEthToken),
        deposits = contractAddress(LiqEthContract.DepositManager),
        located = (event: ReturnType<typeof createEvent>, block: number): LiqEthEvents.Located => ({
          ...event,
          block,
          transactionHash: ethers.ZeroHash,
          logIndex: 0
        }),
        events = [
          located(createEvent("Transfer", [["value", "uint256", 1n]], token), 1),
          located(createEvent("IndexIncreased", [["newIndex", "uint256", SecondIndex], ["tokenReward", "uint256", 7n]], token), 2),
          located(
            createEvent("ValueShiftedFrom", [["liqEthAmount", "uint256", 5n], ["oldIndex", "uint256", SecondIndex], ["newIndex", "uint256", ThirdIndex]], token),
            3
          ),
          located(createEvent("Deposited", [["netEth", "uint256", 9n], ["fee", "uint256", 4n]], deposits), 4),
          located(createEvent("Deposited", [["fee", "uint256", 6n]], contractAddress(LiqEthContract.WithdrawalVault)), 5)
        ],
        finalized = round(Third, 1n),
        read = await LiqEthYield.read(new LiqEthReader(inspector, fixture.deployment, 1_000, 2), inspector, events, [finalized, { ...finalized, state: StakingRoundState.open }], ReadAt),
        at = (block: number) => new Date((1_796_000_000 + block) * 1_000)
      expect(read).toEqual({
        rounds: [finalized],
        indexHistory: [
          { time: at(2), index: SecondIndex },
          { time: at(3), index: ThirdIndex }
        ],
        shifts: [{ time: at(3), amount: 5n }],
        depositFees: [{ time: at(4), amount: 4n }],
        subsidyRateBasisPoints: 300,
        start: at(1),
        readAt: ReadAt
      })
    })

    it("says why the configured rate was not read when its call fails, and warns", async () => {
      const record = jest.spyOn(Logger.prototype, "log"),
        fixture = createDeployment({ [LiqEthContract.DepositManager]: ["function dailyRateBPS() view returns (uint64)"] }),
        { inspector } = createFakeInspector(() => ({ revert: "SERVER_ERROR" }))
      Object.assign(inspector, { provider: { getBlock: jest.fn() } })
      const read = await LiqEthYield.read(new LiqEthReader(inspector, fixture.deployment, 1_000, 2), inspector, [], [], ReadAt)
      expect(read).not.toHaveProperty("subsidyRateBasisPoints")
      expect(read.subsidyRateError).toBe("SERVER_ERROR")
      expect(LiqEthYield.build(read).subsidyRateError).toBe("SERVER_ERROR")
      expect(record.mock.calls.some(([level, message]) => level === "warn" && String(message).includes("dailyRateBPS was not read: SERVER_ERROR"))).toBe(true)
      record.mockRestore()
    })

    it("has no configured rate or start where the deployment records none", async () => {
      const fixture = createDeployment({ [LiqEthContract.LiqEthToken]: ["event IndexIncreased(uint256 newIndex, uint256 tokenReward)"] }),
        { inspector } = createFakeInspector(() => undefined)
      Object.assign(inspector, { provider: { getBlock: jest.fn() } })
      const read = await LiqEthYield.read(new LiqEthReader(inspector, fixture.deployment, 1_000, 2), inspector, [], [], ReadAt)
      expect(read).not.toHaveProperty("subsidyRateBasisPoints")
      expect(read).not.toHaveProperty("start")
      expect(read.indexHistory).toEqual([])
    })
  })
})
