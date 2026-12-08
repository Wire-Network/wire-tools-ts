import { StakingBalanceRecordOutcome, StakingBalanceRecordReason } from "@wireio/explorer-shared"

describe("StakingBalanceRecord", () => {
  it("names each reason and outcome by itself", () => {
    Object.entries(StakingBalanceRecordReason).forEach(([key, value]) => expect(value).toBe(key))
    Object.entries(StakingBalanceRecordOutcome).forEach(([key, value]) => expect(value).toBe(key))
  })

  it("has every reason the recorder orders", () => {
    expect(Object.values(StakingBalanceRecordReason).sort()).toEqual(["finalizedBlock", "lastRound", "openRound", "snapshot"])
  })
})
