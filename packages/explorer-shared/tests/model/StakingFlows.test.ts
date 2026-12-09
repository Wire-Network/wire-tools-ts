import { StakingExitKind, StakingTopUpState, StakingWithdrawalState } from "@wireio/explorer-shared"

describe("staking flows model", () => {
  it("spells every enum member as its value", () => {
    ;[StakingTopUpState, StakingExitKind, StakingWithdrawalState].forEach(enumeration =>
      Object.entries(enumeration).forEach(([key, value]) => expect(value).toBe(key))
    )
  })

  it("names a top-up's states on both StakingModule versions, an exit's kinds and a withdrawal request's states", () => {
    expect(Object.values(StakingTopUpState)).toEqual(["queued", "counted", "landing", "landed"])
    expect(Object.values(StakingExitKind)).toEqual(["full", "partial"])
    expect(Object.values(StakingWithdrawalState)).toEqual(["waiting", "claimable", "awaitingFunds"])
  })
})
