import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import {
  BeaconBalanceSource,
  BeaconBalanceStore,
  BeaconTime,
  LiqEthContract,
  LiqEthDiscovery,
  LiqEthFlows,
  LiqEthReader,
  LiqEthValidatorDetail,
  StakingRoundState,
  StakingValidatorDetail,
  StakingValidatorStage,
  unitUtils,
  type DecodedValue,
  type LiqEthEvents,
  type StakingRound,
  type StakingValidator
} from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { Logger } from "@wireio/shared"
import { ethers } from "ethers"

import { contractAddress, createDeployment, createEvent, createFakeInspector, type FakeAnswer } from "./stakingFixtures.js"

const Pubkey = `0x${"ab".repeat(48)}`,
  OtherPubkey = `0x${"cd".repeat(48)}`,
  Digest = LiqEthDiscovery.pubkeyDigest(Pubkey),
  OtherDigest = LiqEthDiscovery.pubkeyDigest(OtherPubkey),
  Index = 1_657_046n,
  UploadHash = `0x${"21".repeat(32)}`,
  OtherUploadHash = `0x${"22".repeat(32)}`,
  DepositHash = `0x${"31".repeat(32)}`,
  Operator = { address: ethers.getAddress("0x8950f8c02fc146068f05c795b6bc313a90290800"), label: "deployer" },
  Clock = new BeaconTime(1_742_213_400n, 12n, 32n),
  BlockBase = 1_765_000_000,
  Emitters = new Map(Object.values(LiqEthContract).map(contract => [contractAddress(contract).toLowerCase(), contract])),
  ClockAbi = [
    "function GENESIS_TIME() view returns (uint64)",
    "function SECONDS_PER_SLOT() view returns (uint64)",
    "function SLOTS_PER_EPOCH() view returns (uint64)"
  ]

/** The validator: its digest as its id, `overrides` applied. */
function validator(overrides: Partial<StakingValidator> = {}): StakingValidator {
  return {
    chain: ChainKind.EVM,
    stage: StakingValidatorStage.active,
    id: Digest,
    pubkey: Pubkey,
    operator: Operator,
    index: Index,
    indexRecorded: true,
    ...overrides
  }
}

/** An event a liqETH contract emitted at `block` in `transactionHash`. */
function located(
  contract: LiqEthContract,
  name: string,
  args: Array<[string, string, DecodedValue]>,
  block = 10,
  transactionHash = DepositHash
): LiqEthEvents.Located {
  return { ...createEvent(name, args, contractAddress(contract)), block, transactionHash, logIndex: 0 }
}

/** A stored balance entry at `slot`. */
function entry(slot: number, gwei: bigint): BeaconBalanceStore.Entry {
  return { slot, gwei, source: BeaconBalanceSource.beacon, from: "beacon" }
}

/** A finalized (or open) round at `slot` whose earnings name the given keys. */
function round(slot: bigint, state: StakingRoundState, pubkeys: string[]): StakingRound {
  return {
    target: Clock.slotTime(slot),
    slot,
    state,
    submissions: [],
    ...(state === StakingRoundState.finalized && { finalizedAt: Clock.slotTime(slot + 10n), transaction: `0x${"41".repeat(32)}` }),
    earnings: pubkeys.map(pubkey => ({
      validator: { pubkey, index: Index },
      topUps: unitUtils.ether(0n),
      withdrawals: unitUtils.ether(0n),
      earned: unitUtils.ether(3_410_000_000_000_000n)
    }))
  }
}

/** Inputs for {@link LiqEthValidatorDetail.build}, `overrides` applied. */
function inputs(overrides: Partial<LiqEthValidatorDetail.Inputs> = {}): LiqEthValidatorDetail.Inputs {
  return { validator: validator(), lifecycle: [], time: Clock, history: [], readings: StakingValidatorDetail.DefaultReadings, rounds: [], ...overrides }
}

describe("LiqEthValidatorDetail", () => {
  describe("identityOf", () => {
    it("names the validator by its digest, its key in lower case and its index", () => {
      expect(LiqEthValidatorDetail.identityOf(validator({ pubkey: Pubkey.toUpperCase().replace("0X", "0x") }), [], [])).toEqual({
        keyIds: [Digest],
        pubkey: Pubkey,
        index: Index
      })
      expect(LiqEthValidatorDetail.identityOf(validator({ index: undefined }), [], [])).not.toHaveProperty("index")
    })

    it("adds the sequence number a version-1 upload of its key took, found through the upload's transaction", () => {
      const events = [
        located(LiqEthContract.StakingModule, LiqEthDiscovery.KeyUploadedEvent, [["id", "uint256", 7n]], 5, UploadHash.toUpperCase().replace("0X", "0x")),
        located(LiqEthContract.StakingModule, LiqEthDiscovery.KeyUploadedEvent, [["id", "uint256", 8n]], 5, OtherUploadHash),
        located(LiqEthContract.StakingModule, LiqEthDiscovery.KeyUploadedEvent, [["id", "bytes32", Digest]], 5, UploadHash)
      ]
      expect(
        LiqEthValidatorDetail.identityOf(validator(), events, [
          { pubkey: Pubkey, transactionHash: UploadHash },
          { pubkey: OtherPubkey, transactionHash: OtherUploadHash }
        ]).keyIds
      ).toEqual([Digest, LiqEthDiscovery.toWord(7n)])
    })
  })

  describe("lifecycleOf", () => {
    const identity: LiqEthValidatorDetail.Identity = { keyIds: [Digest, LiqEthDiscovery.toWord(7n)], pubkey: Pubkey, index: Index }

    it("keeps the events a rule covers that name the validator, with the arguments that name it", () => {
      const events = [
          located(LiqEthContract.StakingModule, LiqEthDiscovery.DepositedEvent, [["id", "bytes32", Digest.toUpperCase().replace("0X", "0x")]]),
          located(LiqEthContract.StakingModule, LiqEthDiscovery.DepositedEvent, [["id", "bytes32", OtherDigest]]),
          located(LiqEthContract.StakingModule, LiqEthDiscovery.KeyUploadedEvent, [["id", "uint256", 7n]]),
          located(LiqEthContract.StakingModule, "ActivationEpochRecorded", [
            ["valIndex", "uint64", Index],
            ["id", "bytes32", Digest],
            ["epoch", "uint64", 9n]
          ]),
          located(LiqEthContract.StakingModule, "ActivationsSwapped", [
            ["valA", "uint64", 1n],
            ["valB", "uint64", Index]
          ]),
          located(LiqEthContract.StakingModule, LiqEthFlows.TopUpEvent, [["pubkey", "bytes", Pubkey.toUpperCase().replace("0X", "0x")]]),
          located(LiqEthContract.WithdrawalVault, LiqEthFlows.ExitRequestedEvent, [["pubkey", "bytes", Pubkey]]),
          located(LiqEthContract.StakingModule, "KeysRemoved", [["ids", "uint256[]", [5n, Digest]]]),
          located(LiqEthContract.KeyBondManager, "KeyInvalidated", [["pubkeyHash", "bytes32", Digest]])
        ],
        named = LiqEthValidatorDetail.lifecycleOf(events, Emitters, identity)
      expect(named.map(event => [event.name, event.naming])).toEqual([
        [LiqEthDiscovery.DepositedEvent, ["id"]],
        [LiqEthDiscovery.KeyUploadedEvent, ["id"]],
        ["ActivationEpochRecorded", ["valIndex", "id"]],
        ["ActivationsSwapped", ["valB"]],
        [LiqEthFlows.TopUpEvent, ["pubkey"]],
        [LiqEthFlows.ExitRequestedEvent, ["pubkey"]],
        ["KeysRemoved", ["ids"]],
        ["KeyInvalidated", ["pubkeyHash"]]
      ])
    })

    it("ignores an event from a contract its rule does not name, an event no rule covers, and ids that are not words", () => {
      const events = [
        located(LiqEthContract.StakingModule, LiqEthFlows.ExitRequestedEvent, [["pubkey", "bytes", Pubkey]]),
        located(LiqEthContract.LiqEthToken, "Transfer", [["id", "bytes32", Digest]]),
        located(LiqEthContract.StakingModule, LiqEthDiscovery.DepositedEvent, [["id", "string", "not hex"]]),
        located(LiqEthContract.StakingModule, LiqEthDiscovery.DepositedEvent, [["id", "bytes", Pubkey]]),
        located(LiqEthContract.StakingModule, "WithdrawableEpochRecorded", [["valIndex", "uint64", Index + 1n]]),
        { ...located(LiqEthContract.StakingModule, LiqEthDiscovery.DepositedEvent, [["id", "bytes32", Digest]]), emitter: { address: ethers.ZeroAddress } }
      ]
      expect(LiqEthValidatorDetail.lifecycleOf(events, Emitters, identity)).toEqual([])
    })

    it("names no event by index for a validator without one", () => {
      const events = [located(LiqEthContract.StakingModule, "ActivationDeferred", [["valIndex", "uint64", Index]])]
      expect(LiqEthValidatorDetail.lifecycleOf(events, Emitters, { ...identity, index: undefined })).toEqual([])
    })
  })

  describe("build", () => {
    it("times the validator's epochs from the chain's clock and keeps its events with their transactions", () => {
      const time = Clock.slotTime(320n),
        deposited = { ...located(LiqEthContract.StakingModule, LiqEthDiscovery.DepositedEvent, [["id", "bytes32", Digest]], 12), naming: ["id"], time },
        detail = LiqEthValidatorDetail.build(inputs({ validator: validator({ activationEpoch: 10n, exitEpoch: 20n }), lifecycle: [deposited] }))
      expect(detail.epochTimes).toEqual({ activation: Clock.epochTime(10n), exit: Clock.epochTime(20n) })
      expect(detail.lifecycle).toEqual([
        {
          emitter: deposited.emitter,
          name: LiqEthDiscovery.DepositedEvent,
          arguments: deposited.arguments,
          time,
          block: 12,
          transaction: DepositHash,
          naming: ["id"]
        }
      ])
    })

    it("lists the latest stored balances with their times, and the first one when more are stored", () => {
      const history = [entry(100, 32_000_000_000n), entry(200, 32_001_000_000n), entry(300, 32_002_500_000n)],
        { balances } = LiqEthValidatorDetail.build(inputs({ history, readings: 2 }))
      expect(balances.stored).toBe(3)
      expect(balances.readings).toEqual([
        { slot: 200n, time: Clock.slotTime(200n), balance: unitUtils.etherFromGwei(32_001_000_000n), source: BeaconBalanceSource.beacon },
        { slot: 300n, time: Clock.slotTime(300n), balance: unitUtils.etherFromGwei(32_002_500_000n), source: BeaconBalanceSource.beacon }
      ])
      expect(balances.first.slot).toBe(100n)
      expect(LiqEthValidatorDetail.build(inputs({ history, readings: 3 })).balances).not.toHaveProperty("first")
      expect(LiqEthValidatorDetail.build(inputs({ history, readings: 0 })).balances.readings).toEqual([])
      expect(LiqEthValidatorDetail.build(inputs()).balances).toEqual({ readings: [], stored: 0 })
    })

    it("has no epoch or balance times without the chain's clock", () => {
      const detail = LiqEthValidatorDetail.build(
        inputs({ time: undefined, validator: validator({ activationEpoch: 10n }), history: [entry(100, 32_000_000_000n)] })
      )
      expect(detail.epochTimes).toEqual({})
      expect(detail.balances.readings[0]).not.toHaveProperty("time")
    })

    it("keeps its earnings in each finalized round that includes it", () => {
      const rounds = [
          round(100n, StakingRoundState.finalized, [Pubkey.toUpperCase().replace("0X", "0x"), OtherPubkey]),
          round(200n, StakingRoundState.finalized, [OtherPubkey]),
          round(300n, StakingRoundState.open, [Pubkey])
        ],
        detail = LiqEthValidatorDetail.build(inputs({ rounds }))
      expect(detail.rounds).toEqual([
        {
          target: Clock.slotTime(100n),
          slot: 100n,
          finalizedAt: Clock.slotTime(110n),
          transaction: `0x${"41".repeat(32)}`,
          earnings: rounds[0].earnings[0]
        }
      ])
    })
  })

  describe("read", () => {
    let directory: string

    beforeEach(() => {
      directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-validator-detail-"))
    })
    afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

    /** A reader over a deployment whose StakingModule answers the clock views when `withClock`. */
    function reader(withClock: boolean, withOracle: boolean) {
      const fixture = createDeployment(
          {
            [LiqEthContract.StakingModule]: ClockAbi,
            ...(withOracle && { [LiqEthContract.YieldOracle]: ["function curMeta() view returns (uint64 ts)"] })
          },
          4
        ),
        { inspector, calls } = createFakeInspector((_contract, name): FakeAnswer => {
          const answers: Record<string, FakeAnswer> = withClock
            ? { GENESIS_TIME: Clock.genesisTime, SECONDS_PER_SLOT: Clock.secondsPerSlot, SLOTS_PER_EPOCH: Clock.slotsPerEpoch }
            : {}
          return answers[name]
        }),
        getBlock = jest.fn(async (block: number) => ({ timestamp: BlockBase + block }))
      Object.assign(inspector, { provider: { getBlock } })
      return { reader: new LiqEthReader(inspector, fixture.deployment, 1_000, 2), inspector, calls, getBlock }
    }

    it("reads its events with their block times, the chain's clock and its stored balances", async () => {
      const { reader: liqEthReader, inspector, getBlock } = reader(true, false),
        store = new BeaconBalanceStore(directory),
        events = [
          located(LiqEthContract.StakingModule, LiqEthDiscovery.DepositedEvent, [["id", "bytes32", Digest]], 12),
          located(LiqEthContract.StakingModule, LiqEthDiscovery.DepositedEvent, [["id", "bytes32", OtherDigest]], 13)
        ]
      await store.store({ slot: 100, source: BeaconBalanceSource.beacon, from: "beacon", storedAt: new Date().toISOString(), balances: { [String(Index)]: "32000000000" } })
      const read = await LiqEthValidatorDetail.read(liqEthReader, inspector, events, [validator()], validator(), [], store, undefined)
      expect(read.lifecycle.map(event => [event.block, event.time])).toEqual([[12, BeaconTime.toDate(BigInt(BlockBase + 12))]])
      expect(getBlock).toHaveBeenCalledTimes(1)
      expect(read.time).toEqual(Clock)
      expect(read.history).toEqual([entry(100, 32_000_000_000n)])
      expect(read.readings).toBe(StakingValidatorDetail.DefaultReadings)
      expect(read.rounds).toEqual([])
    })

    it("warns and leaves the times and rounds out when StakingModule records no clock", async () => {
      const { reader: liqEthReader, inspector, calls } = reader(false, true),
        record = jest.spyOn(Logger.prototype, "log"),
        read = await LiqEthValidatorDetail.read(
          liqEthReader,
          inspector,
          [],
          [validator()],
          validator({ index: undefined }),
          [],
          new BeaconBalanceStore(directory),
          undefined,
          { readings: 3 }
        )
      expect(read).not.toHaveProperty("time")
      expect(read.rounds).toEqual([])
      expect(read.history).toEqual([])
      expect(read.readings).toBe(3)
      expect(calls.filter(([contract]) => contract === LiqEthContract.YieldOracle)).toEqual([])
      expect(
        record.mock.calls.filter(([level, message]) => level === "warn" && String(message).includes("the validator's times and yield rounds are left out"))
      ).toHaveLength(1)
      record.mockRestore()
    })
  })

  it("lists every lifecycle rule's contract as a liqETH contract", () => {
    expect(LiqEthValidatorDetail.LifecycleRules.every(rule => Object.values(LiqEthContract).includes(rule.contract))).toBe(true)
    expect(LiqEthValidatorDetail.LifecycleRules.every(rule => rule.members.length > 0)).toBe(true)
  })
})
