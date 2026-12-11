import { StakingEarningsBasis, StakingRound, StakingRoundState, unitUtils } from "@wireio/explorer-shared"

describe("staking round model", () => {
  it("spells every enum member as its value", () => {
    ;[StakingRoundState, StakingEarningsBasis].forEach(enumeration =>
      Object.entries(enumeration).forEach(([key, value]) => expect(value).toBe(key))
    )
    expect(Object.values(StakingRoundState)).toEqual(["open", "finalized"])
    expect(Object.values(StakingEarningsBasis)).toEqual(["recorded", "deposit"])
  })

  it("scales the holders' index by 10^27", () => {
    expect(StakingRound.IndexDecimals).toBe(27)
    expect(unitUtils.formatDecimal(10n ** 27n, StakingRound.IndexDecimals, 2)).toBe("1.00")
  })
})
