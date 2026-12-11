import { LiqEthYield, StakingYield, StakingYieldWindow } from "@wireio/explorer-shared"

describe("staking yield model", () => {
  it("spells every window as its value, in the order they are measured", () => {
    Object.entries(StakingYieldWindow).forEach(([key, value]) => expect(value).toBe(key))
    expect(Object.values(StakingYieldWindow)).toEqual(["lastRound", "week", "month", "sinceStart"])
  })

  it("scales rates to a 365-day year and basis points to a whole of 10,000", () => {
    expect(StakingYield.SecondsPerYear).toBe(365 * 24 * 60 * 60)
    expect(StakingYield.BasisPointsPerWhole).toBe(10_000)
    expect(LiqEthYield.annualRate(1n, 1n, BigInt(StakingYield.SecondsPerYear))).toBe(1)
  })
})
