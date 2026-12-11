import { StakingBalanceRecord, StakingBalanceRecordOutcome, StakingBalanceRecordReason } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"

describe("StakingBalanceRecord", () => {
  it("names each reason and outcome by itself", () => {
    Object.entries(StakingBalanceRecordReason).forEach(([key, value]) => expect(value).toBe(key))
    Object.entries(StakingBalanceRecordOutcome).forEach(([key, value]) => expect(value).toBe(key))
  })

  it("has every reason the recorder orders", () => {
    expect(Object.values(StakingBalanceRecordReason).sort()).toEqual(["finalizedEpoch", "lastRound", "openRound", "snapshot"])
  })

  describe("failure", () => {
    /** The finalized epoch's record of a run that came to `outcome`. */
    function finalized(outcome: StakingBalanceRecordOutcome, detail?: string): StakingBalanceRecord {
      return { slot: 4_545_472, time: new Date(0), reason: StakingBalanceRecordReason.finalizedEpoch, validators: 3, stored: 0, outcome, detail }
    }

    /** A run of a pool of three validators, read through one beacon node. */
    function run(overrides: Partial<StakingBalanceRecord.List>): StakingBalanceRecord.List {
      return {
        chain: ChainKind.EVM,
        network: "hoodi-bdj5",
        block: 1,
        time: new Date(0),
        beacon: { nodes: ["beacon.example"], read: true },
        validators: 3,
        records: [],
        ...overrides
      }
    }

    it("has no reason for a run that kept the finalized epoch's balances", () => {
      expect(StakingBalanceRecord.failure(run({ records: [finalized(StakingBalanceRecordOutcome.stored)] }))).toBeUndefined()
      expect(StakingBalanceRecord.failure(run({ records: [finalized(StakingBalanceRecordOutcome.alreadyStored)] }))).toBeUndefined()
    })

    it("has none for a run with nothing to keep: no validator, or a profile naming no beacon node", () => {
      expect(StakingBalanceRecord.failure(run({ validators: 0, beacon: { nodes: ["beacon.example"], read: false } }))).toBeUndefined()
      expect(StakingBalanceRecord.failure(run({ beacon: { nodes: [], read: false } }))).toBeUndefined()
    })

    it("has none for a round's target that no node serves any more", () => {
      const target = { ...finalized(StakingBalanceRecordOutcome.unavailable, "older"), reason: StakingBalanceRecordReason.lastRound }
      expect(StakingBalanceRecord.failure(run({ records: [target, finalized(StakingBalanceRecordOutcome.stored)] }))).toBeUndefined()
    })

    it("gives why no beacon node was read, or that none can be", () => {
      expect(StakingBalanceRecord.failure(run({ beacon: { nodes: ["beacon.example"], read: false, error: "beacon unavailable" } }))).toBe("beacon unavailable")
      expect(StakingBalanceRecord.failure(run({ beacon: { nodes: ["$WEX_BEACON"], read: false } }))).toBe(StakingBalanceRecord.NoUsableNodeMessage)
    })

    it("gives why a node that answered gave no balances, or not every validator's", () => {
      expect(StakingBalanceRecord.failure(run({ records: [finalized(StakingBalanceRecordOutcome.incomplete, "no balance for validator(s) 3")] }))).toBe(
        "no balance for validator(s) 3"
      )
      expect(StakingBalanceRecord.failure(run({ records: [finalized(StakingBalanceRecordOutcome.unavailable, "no balance for validator(s) 1")] }))).toBe(
        "no balance for validator(s) 1"
      )
    })
  })
})
