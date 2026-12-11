import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import {
  AddressBook,
  BeaconBalanceSource,
  BeaconBalanceStore,
  BeaconTime,
  LiqEthContract,
  LiqEthReader,
  LiqEthRounds,
  StakingEarningsBasis,
  StakingRoundState,
  StakingValidatorStage,
  type DecodedValue,
  type LiqEthEvents,
  type StakingValidator
} from "@wireio/explorer-shared"
import type { ChainInspectorEVM } from "@wireio/explorer-shared/inspectors/evm"
import { ChainKind } from "@wireio/opp-typescript-models"
import { Logger } from "@wireio/shared"
import { ethers } from "ethers"

import { contractAddress, createDeployment, createEvent, createFakeInspector, type FakeAnswer } from "./stakingFixtures.js"

const Gwei = 1_000_000_000n,
  Deployer = ethers.getAddress("0x8950f8c02fc146068f05c795b6bc313a90290800"),
  X = ethers.getAddress("0x22abc0da6dd4a6b36c7007ec06fdf8f89552a2e8"),
  Oracle = contractAddress(LiqEthContract.YieldOracle),
  Token = contractAddress(LiqEthContract.LiqEthToken),
  Staking = contractAddress(LiqEthContract.StakingModule),
  Vault = contractAddress(LiqEthContract.WithdrawalVault),
  Time = new BeaconTime(1_742_213_400n, 12n, 32n),
  /** bdj5's last three rounds (bdj4's rounds 11 and 12, the second contested, and bdj5's first V3 round). */
  Round11 = 1_794_440_088n,
  Round12 = 1_794_450_456n,
  Round13 = 1_796_759_040n,
  Open = 1_796_845_440n,
  Indexes = ["1657045", "1657046", "1657047"],
  /** Each round's balances, in gwei, in {@link Indexes} order (11 and 12 from round 12's winning reveal). */
  Balances: Record<string, bigint[]> = {
    [String(Round11)]: [32_039_484_923n, 32_087_015_131n, 32_039_466_109n],
    [String(Round12)]: [32_039_680_301n, 32_087_208_899n, 32_039_658_383n],
    [String(Round13)]: [32_082_923_579n, 32_177_591_899n, 32_082_726_383n]
  },
  ActivationEpoch = 120_000n

/** A slot's number for a round target. */
function slotOf(target: bigint): number {
  return Number(Time.slotAt(BeaconTime.toDate(target)))
}

/** A validator of the pool at an index. */
function validator(index: string, fields: Partial<StakingValidator> = {}): StakingValidator {
  return {
    chain: ChainKind.EVM,
    stage: StakingValidatorStage.active,
    id: `0x${index}`,
    pubkey: `0x${index.padStart(96, "0")}`,
    operator: { address: Deployer },
    index: BigInt(index),
    indexRecorded: true,
    activationEpoch: ActivationEpoch,
    ...fields
  }
}

/** An event, located in `block` of transaction `transaction`. */
function located(
  emitter: string,
  name: string,
  args: Array<[string, string, DecodedValue]>,
  block: number,
  transaction = `0x${String(block).padStart(64, "0")}`
): LiqEthEvents.Located {
  return { ...createEvent(name, args, emitter), block, transactionHash: transaction, logIndex: 0 }
}

/** The oracle's and token's events of the three rounds and the open one, with round 12's two reveals. */
function roundEvents(): LiqEthEvents.Located[] {
  const submitted = (target: bigint, proposer: string, block: number) =>
      located(Oracle, "YieldSubmitted", [["ts", "uint64", target], ["proposer", "address", proposer]], block),
    finalized = (target: bigint, block: number, yieldDelta: bigint) =>
      located(Oracle, "Finalized", [["ts", "uint64", target], ["winner", "address", Deployer], ["winnerReward", "uint256", 0n], ["yieldDelta", "int256", yieldDelta]], block),
    increased = (block: number, newIndex: bigint, reward: bigint) =>
      located(Token, "IndexIncreased", [["newIndex", "uint256", newIndex], ["tokenReward", "uint256", reward]], block)
  return [
    submitted(Round11, Deployer, 100),
    increased(101, 1_001_728_814_197_916_666_666_666_666n, 815_711_000_000_000n),
    finalized(Round11, 101, 815_711n),
    submitted(Round12, Deployer, 200),
    submitted(Round12, X, 201),
    located(Oracle, "YieldRevealed", [["ts", "uint64", Round12], ["proposer", "address", Deployer]], 202),
    located(Oracle, "YieldRevealed", [["ts", "uint64", Round12], ["proposer", "address", X]], 203),
    located(Oracle, "YieldDisproved", [["ts", "uint64", Round12], ["submitter", "address", X]], 204),
    increased(205, 1_001_734_870_656_250_000_000_000_000n, 581_420_000_000_000n),
    finalized(Round12, 205, 581_420n),
    submitted(Round13, Deployer, 300),
    located(
      Oracle,
      "YieldApplied",
      [
        ["round", "uint64", 1n],
        ["gainWei", "uint256", 176_693_918_000_000_000n],
        ["lossWei", "uint256", 0n],
        ["indexDeltaWei", "int256", 176_693_918_000_000_000n]
      ],
      301
    ),
    increased(301, 1_002_839_973_199_599_462_740_457_358n, 176_693_918_000_000_000n),
    finalized(Round13, 301, 176_693_918_000_000_000n),
    submitted(Open, Deployer, 400)
  ]
}

/** The time of each event block: block `b` at `Round11 + b × 100` seconds. */
function blockTimes(events: LiqEthEvents.Located[]): Map<number, Date> {
  return new Map(events.map(event => [event.block, BeaconTime.toDate(Round11 + BigInt(event.block) * 100n)]))
}

/** Inputs over the three rounds and the open one, `overrides` applied. */
function inputs(overrides: Partial<LiqEthRounds.Inputs> = {}): LiqEthRounds.Inputs {
  const { events = roundEvents() } = overrides
  return {
    oracle: Oracle,
    token: Token,
    events,
    blockTimes: blockTimes(events),
    openTarget: Open,
    time: Time,
    validators: Indexes.map(index => validator(index)),
    exitBalances: new Map(),
    balances: new Map(
      [Round11, Round12, Round13].map(target => [
        slotOf(target),
        new Map(Indexes.map((index, position) => [index, Balances[String(target)][position]]))
      ])
    ),
    reveals: new Map(),
    targets: [Round11, Round12, Round13, Open],
    earningsTargets: [Round13],
    addressBook: new AddressBook().set(ChainKind.EVM, Deployer, "deployer").set(ChainKind.EVM, X, "X"),
    ...overrides
  }
}

describe("LiqEthRounds", () => {
  describe("selectTargets", () => {
    const Finalized = [1n, 2n, 3n, 4n]

    it("lists the latest finalized rounds then the open one, and the latest finalized round's earnings", () => {
      expect(LiqEthRounds.selectTargets(Finalized, 5n, { last: 3 })).toEqual({ targets: [3n, 4n, 5n], earningsTargets: [4n] })
      expect(LiqEthRounds.selectTargets(Finalized, undefined, { last: 2 })).toEqual({ targets: [3n, 4n], earningsTargets: [4n] })
    })

    it("lists every listed finalized round's earnings when asked, and ten rounds by default", () => {
      expect(LiqEthRounds.selectTargets(Finalized, 5n, { last: 3, allEarnings: true }).earningsTargets).toEqual([3n, 4n])
      expect(LiqEthRounds.selectTargets([...Array(12).keys()].map(BigInt), undefined).targets).toHaveLength(LiqEthRounds.DefaultLast)
    })

    it("does not list an open target the oracle already finalized, and lists nothing before the first round", () => {
      expect(LiqEthRounds.selectTargets(Finalized, 4n, { last: 2 }).targets).toEqual([3n, 4n])
      expect(LiqEthRounds.selectTargets([], undefined)).toEqual({ targets: [], earningsTargets: [] })
    })
  })

  describe("build", () => {
    it("gives each round its reports, winner, yield, index, period and stake, the open round last", () => {
      const { rounds, finalized } = LiqEthRounds.build(inputs())
      expect(finalized).toBe(3)
      expect(rounds.map(round => [round.slot, round.state])).toEqual([
        [4_352_224n, StakingRoundState.finalized],
        [4_353_088n, StakingRoundState.finalized],
        [4_545_470n, StakingRoundState.finalized],
        [BigInt(slotOf(Open)), StakingRoundState.open]
      ])
      const [eleven, twelve, thirteen, open] = rounds
      expect(eleven).not.toHaveProperty("periodSeconds")
      expect(eleven).not.toHaveProperty("stake")
      expect(twelve).toMatchObject({
        winner: { address: Deployer, label: "deployer" },
        yield: { value: 581_420_000_000_000n, symbol: "ETH" },
        index: 1_001_734_870_656_250_000_000_000_000n,
        periodSeconds: Number(Round12 - Round11),
        stake: { value: (32_039_484_923n + 32_087_015_131n + 32_039_466_109n) * Gwei },
        transaction: `0x${"205".padStart(64, "0")}`,
        finalizedAt: BeaconTime.toDate(Round11 + 20_500n)
      })
      expect(twelve.submissions.map(submission => [submission.submitter.label, submission.disproved])).toEqual([
        ["deployer", false],
        ["X", true]
      ])
      expect(thirteen.yield.value).toBe(176_693_918_000_000_000n)
      expect(thirteen).not.toHaveProperty("distributed")
      expect(open).not.toHaveProperty("winner")
      expect(open).not.toHaveProperty("yield")
      expect(open.submissions).toHaveLength(1)
    })

    it("lists earnings only for the rounds asked for, which sum to the change of the round's balances", () => {
      const { rounds } = LiqEthRounds.build(inputs())
      expect(rounds.filter(round => round.earnings != null).map(round => round.slot)).toEqual([4_545_470n])
      expect(rounds[2].earnings.map(entry => [entry.validator.index, entry.earned.value, entry.basis])).toEqual([
        [1_657_045n, 43_243_278n * Gwei, StakingEarningsBasis.recorded],
        [1_657_046n, 90_383_000n * Gwei, StakingEarningsBasis.recorded],
        [1_657_047n, 43_068_000n * Gwei, StakingEarningsBasis.recorded]
      ])
    })

    it("shows the index move when it differs from the yield (V3: gains less losses), and no yield when nothing names it", () => {
      const events = roundEvents().map(event =>
          event.name === "YieldApplied"
            ? located(Oracle, "YieldApplied", [["gainWei", "uint256", 300n], ["lossWei", "uint256", 100n]], 301)
            : event.name === "IndexIncreased" && event.block === 205
              ? { ...event, name: "Transfer" }
              : event
        ),
        { rounds } = LiqEthRounds.build(inputs({ events }))
      expect(rounds[2]).toMatchObject({ yield: { value: 200n }, distributed: { value: 176_693_918_000_000_000n } })
      expect(rounds[1]).not.toHaveProperty("yield")
      expect(rounds[1]).not.toHaveProperty("index")
    })

    it("reads a round without any index move as no yield when its delta is zero, and a penalty as a loss", () => {
      const events = roundEvents()
          .filter(event => !(event.name === "IndexIncreased" && event.block === 101))
          .map(event =>
            event.name === "Finalized" && event.block === 101
              ? located(Oracle, "Finalized", [["ts", "uint64", Round11], ["winner", "address", Deployer], ["yieldDelta", "int256", 0n]], 101)
              : event.name === "IndexIncreased" && event.block === 205
                ? located(Token, "IndexDecreased", [["newIndex", "uint256", 9n], ["tokenPenalty", "uint256", 7n]], 205)
                : event
          ),
        { rounds } = LiqEthRounds.build(inputs({ events }))
      expect(rounds[0].yield.value).toBe(0n)
      expect(rounds[1]).toMatchObject({ yield: { value: -7n }, index: 9n })
    })
  })

  describe("earningsOf", () => {
    const [first] = Indexes

    it("starts a validator activated after the previous target from its deposit, and the first round from deposits", () => {
      const late = validator(first, { activationEpoch: Time.epochAt(BeaconTime.toDate(Round11)) + 2n }),
        earnings = LiqEthRounds.earningsOf(inputs({ balances: new Map([[slotOf(Round12), new Map([[first, 32_000_000_100n]])]]) }), late, Round12, Round11),
        firstRound = LiqEthRounds.earningsOf(inputs(), validator(first), Round11, undefined)
      expect(earnings).toMatchObject({ basis: StakingEarningsBasis.deposit, before: { value: 32n * 10n ** 18n }, earned: { value: 100n * Gwei } })
      expect(firstRound.basis).toBe(StakingEarningsBasis.deposit)
    })

    it("takes the top-ups out and adds the partial exits back, counting only those between the two targets", () => {
      const pubkey = validator(first).pubkey,
        events = [
          ...roundEvents(),
          located(Staking, "TopUpValidator", [["pubkey", "bytes", pubkey], ["ethAmount", "uint256", 10n ** 18n]], 250),
          located(Staking, "TopUpValidator", [["pubkey", "bytes", pubkey], ["ethAmount", "uint256", 5n]], 50),
          located(Vault, "ExitRequested", [["pubkey", "bytes", pubkey], ["ethAmount", "uint256", 2n * Gwei]], 260),
          located(Vault, "ExitRequested", [["pubkey", "bytes", `0x${"ee".repeat(48)}`], ["ethAmount", "uint256", 3n * Gwei]], 260)
        ],
        earnings = LiqEthRounds.earningsOf(inputs({ events }), validator(first), Round13, Round12)
      expect(earnings.topUps.value).toBe(10n ** 18n)
      expect(earnings.withdrawals.value).toBe(2n * Gwei)
      expect(earnings.earned.value).toBe(43_243_278n * Gwei - 10n ** 18n + 2n * Gwei)
    })

    it("does not count a full exit as withdrawn while the recorded balance still holds it, and counts it in the round it is paid out", () => {
      const exited = validator(first, { withdrawableEpoch: Time.epochAt(BeaconTime.toDate(Round12)) - 1n }),
        exitGwei = 32_039_680_301n,
        balances = new Map([
          [slotOf(Round11), new Map([[first, 32_039_484_923n]])],
          [slotOf(Round12), new Map([[first, exitGwei]])],
          [slotOf(Round13), new Map([[first, 0n]])]
        ]),
        read = inputs({ validators: [exited], balances, exitBalances: new Map([[first, exitGwei]]), earningsTargets: [Round12, Round13] }),
        { rounds } = LiqEthRounds.build(read),
        [before, paidOut] = [Round12, Round13].map(target => rounds.find(round => round.slot === BigInt(slotOf(target))).earnings)
      expect(before).toMatchObject([{ after: { value: exitGwei * Gwei }, withdrawals: { value: 0n }, earned: { value: 195_378n * Gwei } }])
      expect(paidOut).toMatchObject([{ after: { value: 0n }, withdrawals: { value: exitGwei * Gwei }, earned: { value: 0n } }])
      expect(rounds.at(-1).state).toBe(StakingRoundState.open)
      expect(LiqEthRounds.build({ ...read, earningsTargets: [Open] }).rounds.at(-1).earnings).toEqual([])
    })

    it("does not know what a validator that was paid out earned until its exit balance is proven to the pool", () => {
      const exited = validator(first, { withdrawableEpoch: Time.epochAt(BeaconTime.toDate(Round13)) - 1n }),
        balances = new Map([
          [slotOf(Round12), new Map([[first, 32_039_680_301n]])],
          [slotOf(Round13), new Map([[first, 0n]])]
        ]),
        earnings = LiqEthRounds.earningsOf(inputs({ balances }), exited, Round13, Round12)
      expect(earnings).toMatchObject({ before: { value: 32_039_680_301n * Gwei }, after: { value: 0n }, missing: LiqEthRounds.MissingExitBalance })
      expect(earnings).not.toHaveProperty("earned")
      balances.delete(slotOf(Round13))
      const unrecorded = LiqEthRounds.earningsOf(inputs({ balances }), exited, Round13, Round12)
      expect(unrecorded.missing).toBe(LiqEthRounds.missingText([slotOf(Round13)]))
      expect(unrecorded).not.toHaveProperty("after")
    })

    it("counts a full exit's balance as withdrawn when its withdrawable epoch falls in the round", () => {
      const exited = validator(first, { withdrawableEpoch: Time.epochAt(BeaconTime.toDate(Round13)) - 1n }),
        balances = new Map([[slotOf(Round12), new Map([[first, 32_039_680_301n]])]]),
        earnings = LiqEthRounds.earningsOf(
          inputs({ balances, exitBalances: new Map([[first, 32_040_000_000n]]) }),
          exited,
          Round13,
          Round12
        )
      expect(earnings).toMatchObject({ after: { value: 0n }, withdrawals: { value: 32_040_000_000n * Gwei }, earned: { value: 319_699n * Gwei } })
    })

    it("shows the winning report's change only where it differs from the recorded one", () => {
      const reveal = { indexes: Indexes, previous: Balances[String(Round11)], current: [32_089_680_301n, ...Balances[String(Round12)].slice(1)] },
        earnings = Indexes.map(index => LiqEthRounds.earningsOf(inputs({ reveals: new Map([[Round12, reveal]]) }), validator(index), Round12, Round11))
      expect(earnings[0].oracle.value).toBe(50_195_378n * Gwei)
      expect(earnings[1]).not.toHaveProperty("oracle")
      expect(earnings[2]).not.toHaveProperty("oracle")
    })

    it("says which balances are missing when the store lacks them", () => {
      const earnings = LiqEthRounds.earningsOf(inputs({ balances: new Map() }), validator(first), Round13, Round12)
      expect(earnings).not.toHaveProperty("earned")
      expect(earnings).not.toHaveProperty("before")
      expect(earnings.missing).toBe(`no balance recorded at slots ${slotOf(Round12)} and ${slotOf(Round13)}`)
      expect(LiqEthRounds.missingText([4_545_470])).toBe("no balance recorded at slot 4545470")
    })
  })

  describe("readReveal", () => {
    /** An inspector whose transaction call answers `call` (or fails). */
    function inspectorAnswering(call: () => Promise<unknown>): ChainInspectorEVM {
      return { transactionCall: jest.fn(call) } as unknown as ChainInspectorEVM
    }

    it("reads a V2 reveal's balances from the winner's yieldReveal call, ignoring the disproved reveal", async () => {
      const inspector = inspectorAnswering(async () => ({
          function: LiqEthRounds.RevealFunction,
          arguments: [
            { name: "ts", type: "uint64", value: Round12 },
            { name: "prevBalances", type: "uint256[]", value: Balances[String(Round11)] },
            { name: "curBalances", type: "uint256[]", value: Balances[String(Round12)] },
            { name: "indexes", type: "uint64[]", value: Indexes.map(BigInt) }
          ],
          accounts: []
        })),
        reveal = await LiqEthRounds.readReveal(inspector, roundEvents(), Oracle, Round12)
      expect(reveal).toEqual({ indexes: Indexes, previous: Balances[String(Round11)], current: Balances[String(Round12)] })
      expect(inspector.transactionCall).toHaveBeenCalledWith(`0x${"202".padStart(64, "0")}`)
    })

    it("reads a V3 reveal's balances from its event without reading the call", async () => {
      const inspector = inspectorAnswering(async () => ({})),
        events = roundEvents().map(event =>
          event.name === "YieldRevealed" && event.block === 202
            ? located(
                Oracle,
                "YieldRevealed",
                [
                  ["ts", "uint64", Round12],
                  ["proposer", "address", Deployer],
                  ["prevBalances", "uint256[]", [1n]],
                  ["curBalances", "uint256[]", [2n]],
                  ["indexes", "uint64[]", [1_657_045n]]
                ],
                202
              )
            : event
        )
      expect(await LiqEthRounds.readReveal(inspector, events, Oracle, Round12)).toEqual({ indexes: ["1657045"], previous: [1n], current: [2n] })
      expect(inspector.transactionCall).not.toHaveBeenCalled()
    })

    it("has no reveal for an unrevealed round, a call that is not a reveal, or a call it cannot read (logged)", async () => {
      const record = jest.spyOn(Logger.prototype, "log")
      expect(await LiqEthRounds.readReveal(inspectorAnswering(async () => ({})), roundEvents(), Oracle, Round13)).toBeUndefined()
      expect(
        await LiqEthRounds.readReveal(inspectorAnswering(async () => ({ function: "submitDailyYield", arguments: [] })), roundEvents(), Oracle, Round12)
      ).toBeUndefined()
      expect(
        await LiqEthRounds.readReveal(
          inspectorAnswering(async () => {
            throw new Error("node down")
          }),
          roundEvents(),
          Oracle,
          Round12
        )
      ).toBeUndefined()
      expect(record.mock.calls.some(([level, message]) => level === "warn" && String(message).includes("node down"))).toBe(true)
      record.mockRestore()
    })
  })

  describe("readClock", () => {
    /** A reader over a StakingModule answering the clock views from `answers`. */
    function clockReader(answers: Record<string, FakeAnswer>): LiqEthReader {
      const fixture = createDeployment({
          [LiqEthContract.StakingModule]: LiqEthRounds.ClockViews.map(view => `function ${view}() view returns (uint64)`)
        }),
        { inspector } = createFakeInspector((_contract, name) => answers[name])
      return new LiqEthReader(inspector, fixture.deployment, 1_000, 1)
    }

    it("builds the beacon chain's clock from the StakingModule's records", async () => {
      expect(
        await LiqEthRounds.readClock(clockReader({ GENESIS_TIME: Time.genesisTime, SECONDS_PER_SLOT: 12n, SLOTS_PER_EPOCH: 32n }))
      ).toEqual(Time)
    })

    it("refuses a StakingModule that does not record all of it", async () => {
      await expect(LiqEthRounds.readClock(clockReader({ GENESIS_TIME: Time.genesisTime }))).rejects.toThrow(
        "does not record the beacon chain's clock (GENESIS_TIME, SECONDS_PER_SLOT, SLOTS_PER_EPOCH)"
      )
    })
  })

  describe("read", () => {
    let directory: string

    beforeEach(() => {
      directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-rounds-"))
    })
    afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

    it("reads the slot clock, the open round, block times, exits, the stored balances and the earnings rounds' reveals", async () => {
      const fixture = createDeployment(
          {
            [LiqEthContract.StakingModule]: [
              "function GENESIS_TIME() view returns (uint64)",
              "function SECONDS_PER_SLOT() view returns (uint64)",
              "function SLOTS_PER_EPOCH() view returns (uint64)",
              "function getExitInfo(uint64) view returns (uint64 withdrawableEpoch, bool withdrawn, uint64 balanceGweiAtWithdrawable)"
            ],
            [LiqEthContract.YieldOracle]: [
              "function curMeta() view returns (uint64 firstSubmissionTs, uint64 ts, bytes32 beaconRoot, bool finalized, uint64 round)",
              "function prevMeta() view returns (uint64 firstSubmissionTs, uint64 ts, bytes32 beaconRoot, bool finalized, uint64 round)"
            ],
            [LiqEthContract.LiqEthToken]: ["event IndexIncreased(uint256 newIndex, uint256 tokenReward)"]
          },
          4
        ),
        { inspector } = createFakeInspector((_contract, name, [index]): FakeAnswer => {
          const answers: Record<string, FakeAnswer> = {
            GENESIS_TIME: Time.genesisTime,
            SECONDS_PER_SLOT: Time.secondsPerSlot,
            SLOTS_PER_EPOCH: Time.slotsPerEpoch,
            curMeta: { firstSubmissionTs: 0n, ts: Open, beaconRoot: ethers.ZeroHash, finalized: false, round: 2n },
            prevMeta: { firstSubmissionTs: 0n, ts: Round13, beaconRoot: ethers.ZeroHash, finalized: true, round: 1n },
            getExitInfo:
              index === 1_607_642n
                ? { withdrawableEpoch: 9n, withdrawn: true, balanceGweiAtWithdrawable: 32_003_000_000n }
                : { withdrawableEpoch: 9n, withdrawn: false, balanceGweiAtWithdrawable: 0n }
          }
          return answers[name]
        }),
        getBlock = jest.fn(async (block: number) => ({ timestamp: Number(Round11) + block }))
      Object.assign(inspector, {
        provider: { getBlock },
        transactionCall: jest.fn(async () => ({ function: "submitDailyYield", arguments: [] }))
      })
      const store = new BeaconBalanceStore(directory)
      await store.store({
        slot: slotOf(Round13),
        source: BeaconBalanceSource.snapshot,
        from: "snapshot_1796759040.json",
        storedAt: new Date().toISOString(),
        balances: { [Indexes[0]]: String(Balances[String(Round13)][0]) }
      })
      const validators = [validator(Indexes[0]), validator("1607642", { withdrawableEpoch: 9n }), validator("1607643", { withdrawableEpoch: 9n })],
        read = await LiqEthRounds.read(
          new LiqEthReader(inspector, fixture.deployment, 1_000, 2),
          inspector,
          roundEvents(),
          validators,
          store,
          new AddressBook(),
          { last: 2, allEarnings: true }
        )
      expect(read.time).toEqual(Time)
      expect(read.openTarget).toBe(Open)
      expect(read.targets).toEqual([Round13, Open])
      expect(read.earningsTargets).toEqual([Round13])
      expect(read.exitBalances).toEqual(new Map([["1607642", 32_003_000_000n]]))
      expect([...read.balances.keys()].sort()).toEqual([slotOf(Round12), slotOf(Round13), slotOf(Open)].sort())
      expect(read.balances.get(slotOf(Round13)).get(Indexes[0])).toBe(Balances[String(Round13)][0])
      expect(read.blockTimes.get(300)).toEqual(BeaconTime.toDate(Round11 + 300n))
      expect(read.reveals.size).toBe(0)
      expect(read.token).toBe(Token)
    })
  })
})
