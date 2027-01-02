import {
  AddressBook,
  BeaconTime,
  LiqEthContract,
  LiqEthReader,
  LiqEthSubmittal,
  StakingBondState,
  StakingReopenReason,
  StakingSubmittalState,
  StakingSubmittalWindow,
  type DecodedValue,
  type LiqEthEvents,
  type StakingSubmittal
} from "@wireio/explorer-shared"
import type { ChainInspectorEVM } from "@wireio/explorer-shared/inspectors/evm"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ethers } from "ethers"

import { contractAddress, createDeployment, createEvent, createFakeInspector, LiveAbis, type FakeAnswer } from "./stakingFixtures.js"

const Gwei = 1_000_000_000n,
  Bond = 1_000_000_000_000_000_000n,
  Oracle = contractAddress(LiqEthContract.YieldOracle),
  Token = contractAddress(LiqEthContract.LiqEthToken),
  P1 = ethers.getAddress("0x8950f8c02fc146068f05c795b6bc313a90290800"),
  P2 = ethers.getAddress("0x22abc0da6dd4a6b36c7007ec06fdf8f89552a2e8"),
  Challenger = ethers.getAddress("0x00000000000000000000000000000000000000c7"),
  Time = new BeaconTime(1_742_213_400n, 12n, 32n),
  /** The first block's time; each later block is 12 seconds after the one before. */
  BaseSeconds = 1_796_000_000n,
  T1 = 1_795_996_800n,
  T2 = 1_796_083_200n,
  T3 = 1_796_169_600n,
  T4 = 1_796_256_000n,
  T5 = 1_796_342_400n,
  Windows: Record<StakingSubmittalWindow, number> = {
    [StakingSubmittalWindow.challenge]: 1_200,
    [StakingSubmittalWindow.reveal]: 600,
    [StakingSubmittalWindow.resolution]: 600
  },
  /** The oracle's views as YieldOracleV3 has them. */
  OracleAbi = [
    "function curMeta() view returns (uint64 firstSubmissionTs, uint64 ts, bytes32 beaconRoot, bool finalized, uint64 round)",
    "function CHALLENGE_WINDOW() view returns (uint64)",
    "function REVEAL_WINDOW() view returns (uint64)",
    "function RESOLUTION_WINDOW() view returns (uint64)",
    "function SUBMITTER_BOND() view returns (uint256)",
    "function windowEnds() view returns (uint64 challengeEnd, uint64 revealEnd, uint64 resolutionEnd)",
    "function pausedAt() view returns (uint64)",
    "function ROUND_EXPIRY_GRACE() view returns (uint64)",
    "function submissions(uint64,address) view returns (bytes32 yieldRoot, uint256 bond, address proposer, bool revealRequired)"
  ],
  /** The oracle's views as YieldOracleV1 has them: no reveal window, no window ends, no pause or expiry, no reveal duty. */
  FirstOracleAbi = [
    "function curMeta() view returns (uint64 firstSubmissionTs, uint64 ts, bytes32 beaconRoot, bool finalized, uint64 round)",
    "function CHALLENGE_WINDOW() view returns (uint64)",
    "function RESOLUTION_WINDOW() view returns (uint64)",
    "function SUBMITTER_BOND() view returns (uint256)",
    "function submissions(uint64,address) view returns (bytes32 yieldRoot, uint256 bond, address proposer, bool revealed, bool disproved)"
  ]

/** A block's time, in seconds. */
function secondsOf(block: number): bigint {
  return BaseSeconds + BigInt(block) * 12n
}

/** A block's time. */
function timeOf(block: number): Date {
  return BeaconTime.toDate(secondsOf(block))
}

/** A transaction's hash, from its name. */
function hashOf(name: string): string {
  return ethers.id(name)
}

/** An oracle event in `block` of transaction `transaction`. */
function located(name: string, args: Array<[string, string, DecodedValue]>, block: number, transaction: string, emitter = Oracle): LiqEthEvents.Located {
  return { ...createEvent(name, args, emitter), block, transactionHash: hashOf(transaction), logIndex: 0 }
}

/** A report: the bond locked, then the submission. */
function submit(target: bigint, proposer: string, block: number, transaction: string): LiqEthEvents.Located[] {
  return [
    located("BondLocked", [["user", "address", proposer], ["amount", "uint256", Bond]], block, transaction),
    located("YieldSubmitted", [["ts", "uint64", target], ["proposer", "address", proposer]], block, transaction)
  ]
}

/** A bond unlocked to its submitter, or as YieldOracleV1 does to the winner. */
function unlocked(who: string, block: number, transaction: string, winner = who): LiqEthEvents.Located {
  return located("BondUnlocked", [["loser", "address", who], ["winner", "address", winner], ["amount", "uint256", Bond]], block, transaction)
}

/** A bond of `round` moved into the slash pot. */
function slashed(round: bigint, who: string, block: number, transaction: string): LiqEthEvents.Located {
  return located("BondSlashed", [["round", "uint64", round], ["submitter", "address", who], ["amount", "uint256", Bond]], block, transaction)
}

/** YieldOracleV1's reopen, emitted by its resolve call: it names no target. */
function reopenedByResolve(newRound: bigint, block: number, transaction: string): LiqEthEvents.Located {
  return located("WindowReopened", [["firstSubmissionTs", "uint64", secondsOf(block)], ["newRound", "uint64", newRound]], block, transaction)
}

/** A finalize: the winner's bond returned, then `Finalized`. */
function finalized(target: bigint, winner: string, block: number, transaction: string, reward = 0n, yieldDelta = 0n): LiqEthEvents.Located[] {
  return [
    unlocked(winner, block, transaction),
    located(
      "Finalized",
      [["ts", "uint64", target], ["winner", "address", winner], ["winnerReward", "uint256", reward], ["yieldDelta", "int256", yieldDelta]],
      block,
      transaction
    )
  ]
}

/**
 * Four rounds: A (target T1) finalized lone; B (T2) contested, both revealed,
 * reopened as C (T2, round 2) which a resolve finalizes after returning B's
 * bonds; D (T3) open, its second report disproved and slashed.
 */
function scenario(): LiqEthEvents.Located[] {
  return [
    ...submit(T1, P1, 10, "a1"),
    ...finalized(T1, P1, 20, "a2", 0n, 5n * Gwei),
    ...submit(T2, P1, 30, "b1"),
    ...submit(T2, P2, 31, "b2"),
    located("Transfer", [["from", "address", P1], ["to", "address", P2], ["value", "uint256", 1n]], 35, "unrelated", Token),
    located("YieldRevealed", [["ts", "uint64", T2], ["proposer", "address", P1]], 40, "b3"),
    located("YieldRevealed", [["ts", "uint64", T2], ["proposer", "address", P2]], 41, "b4"),
    located("WindowReopened", [["firstSubmissionTs", "uint64", secondsOf(60)], ["newRound", "uint64", 2n], ["newTs", "uint64", T2]], 60, "c1"),
    ...submit(T2, P1, 60, "c1"),
    unlocked(P2, 70, "c2"),
    unlocked(P1, 70, "c2"),
    located(
      "YieldApplied",
      [["round", "uint64", 2n], ["gainWei", "uint256", 7n * Gwei], ["lossWei", "uint256", 2n * Gwei]],
      70,
      "c2"
    ),
    ...finalized(T2, P1, 70, "c2", Bond),
    ...submit(T3, P1, 80, "d1"),
    ...submit(T3, P2, 81, "d2"),
    located("YieldDisproved", [["ts", "uint64", T3], ["submitter", "address", P2]], 85, "d3"),
    located("BondSlashed", [["round", "uint64", 1n], ["submitter", "address", P2], ["amount", "uint256", Bond]], 85, "d3")
  ]
}

/** A lone round E (T4) expired, then F (T5) numbered on from it, whose resolve returns E's bond before its own. */
function expiryScenario(): LiqEthEvents.Located[] {
  return [
    ...submit(T4, P1, 100, "e1"),
    located("YieldRoundExpired", [["round", "uint64", 1n], ["targetTs", "uint64", T4], ["nextRound", "uint64", 2n]], 200, "e2"),
    ...submit(T5, P1, 300, "f1"),
    unlocked(P1, 310, "f2"),
    ...finalized(T5, P1, 310, "f2")
  ]
}

/** A block-time reader and the blocks it was asked for. */
interface CountingTimeOf {
  /** Reads a block's time. */
  timeOf: (block: number) => Promise<Date>
  /** The blocks read, in order. */
  reads: number[]
}

/** Reads a block's time from {@link timeOf}, counting the reads. */
function countingTimeOf(): CountingTimeOf {
  const reads: number[] = []
  return {
    reads,
    timeOf: async block => {
      reads.push(block)
      return timeOf(block)
    }
  }
}

describe("LiqEthSubmittal", () => {
  describe("play", () => {
    it("rebuilds each round from the oracle's events: its number, target, state, reports, bonds and resolve calls", () => {
      const [a, b, c, d] = LiqEthSubmittal.play(scenario(), Oracle)
      expect([a, b, c, d].map(round => [round.number, round.target, round.state])).toEqual([
        [1n, T1, StakingSubmittalState.finalized],
        [1n, T2, StakingSubmittalState.reopened],
        [2n, T2, StakingSubmittalState.finalized],
        [1n, T3, StakingSubmittalState.open]
      ])
      expect(a.resolves.map(resolve => resolve.transaction)).toEqual([hashOf("a2")])
      expect(a.reports[0].settled.transactionHash).toBe(hashOf("a2"))
      expect(b.ended.transactionHash).toBe(hashOf("c1"))
      expect(b.reports.map(report => [report.submitter, report.revealed?.block, report.settled?.transactionHash])).toEqual([
        [P1, 40, hashOf("c2")],
        [P2, 41, hashOf("c2")]
      ])
      expect(b.resolves).toEqual([])
      expect(c.opened.name).toBe(LiqEthSubmittal.ReopenedEvent)
      expect(c.resolves.map(resolve => resolve.transaction)).toEqual([hashOf("c2")])
      expect(c.reports[0].settled.transactionHash).toBe(hashOf("c2"))
      expect(c.applied?.name).toBe(LiqEthSubmittal.AppliedEvent)
      expect(d.ended).toBeUndefined()
      expect(d.reports[1].disproved.block).toBe(85)
      expect(d.reports[1].settled.name).toBe(LiqEthSubmittal.BondSlashedEvent)
      expect(d.reports[0].settled).toBeUndefined()
      expect(d.reports.map(report => report.locked?.name)).toEqual([LiqEthSubmittal.BondLockedEvent, LiqEthSubmittal.BondLockedEvent])
      expect(d.resolves).toEqual([])
    })

    it("numbers the round after an expiry on from it, and settles the expired round's bond in the next resolve", () => {
      const [e, f] = LiqEthSubmittal.play(expiryScenario(), Oracle)
      expect([e.number, e.state, e.ended.transactionHash]).toEqual([1n, StakingSubmittalState.expired, hashOf("e2")])
      expect([f.number, f.target, f.state]).toEqual([2n, T5, StakingSubmittalState.finalized])
      expect(e.reports[0].settled.transactionHash).toBe(hashOf("f2"))
      expect(f.reports[0].settled.transactionHash).toBe(hashOf("f2"))
      expect(e.resolves).toEqual([])
      expect(f.resolves.map(resolve => resolve.transaction)).toEqual([hashOf("f2")])
    })

    it("numbers a first round its events began inside by a disprove's slash, and settles its bonds by that number", () => {
      const [round] = LiqEthSubmittal.play(
        [
          ...submit(T3, P1, 80, "m1"),
          ...submit(T3, P2, 81, "m2"),
          located("YieldDisproved", [["ts", "uint64", T3], ["submitter", "address", P2]], 85, "m3"),
          located("BondSlashed", [["round", "uint64", 3n], ["submitter", "address", P2], ["amount", "uint256", Bond]], 85, "m3"),
          located("BondSlashed", [["round", "uint64", 1n], ["submitter", "address", P1], ["amount", "uint256", Bond]], 90, "m4"),
          ...finalized(T3, P1, 90, "m4")
        ],
        Oracle
      )
      expect(round.number).toBe(3n)
      expect(round.reports[1].settled.transactionHash).toBe(hashOf("m3"))
      expect(round.reports[0].settled.name).toBe(LiqEthSubmittal.BondUnlockedEvent)
      expect(round.resolves.map(resolve => resolve.transaction)).toEqual([hashOf("m4")])
    })

    it("numbers it by its pause's resume, a reopen, an expiry or YieldApplied, whichever names it first", () => {
      const [resumed] = LiqEthSubmittal.play(
          [
            ...submit(T3, P1, 80, "n1"),
            located(
              "YieldRoundResumed",
              [["round", "uint64", 4n], ["ts", "uint64", T3], ["pausedFor", "uint64", 300n], ["credited", "uint64", 300n], ["roundPausedFor", "uint64", 300n]],
              85,
              "n2"
            )
          ],
          Oracle
        ),
        [ended, reopened] = LiqEthSubmittal.play(
          [
            ...submit(T3, P1, 80, "r1"),
            located("WindowReopened", [["firstSubmissionTs", "uint64", secondsOf(90)], ["newRound", "uint64", 6n], ["newTs", "uint64", T3]], 90, "r2"),
            located("YieldApplied", [["round", "uint64", 6n], ["gainWei", "uint256", Gwei], ["lossWei", "uint256", 0n]], 95, "r3"),
            ...finalized(T3, P1, 95, "r3")
          ],
          Oracle
        ),
        [expired] = LiqEthSubmittal.play(
          [...submit(T4, P1, 100, "x1"), located("YieldRoundExpired", [["round", "uint64", 2n], ["targetTs", "uint64", T4], ["nextRound", "uint64", 3n]], 200, "x2")],
          Oracle
        ),
        [applied] = LiqEthSubmittal.play(
          [
            ...submit(T5, P1, 300, "y1"),
            located("YieldApplied", [["round", "uint64", 7n], ["gainWei", "uint256", Gwei], ["lossWei", "uint256", 0n]], 310, "y2"),
            ...finalized(T5, P1, 310, "y2")
          ],
          Oracle
        )
      expect([resumed.number, resumed.resumed?.name]).toEqual([4n, LiqEthSubmittal.ResumedEvent])
      expect([ended.number, reopened.number]).toEqual([6n - LiqEthSubmittal.ReopenIncrement, 6n])
      expect(LiqEthSubmittal.ReopenIncrement).toBe(1n)
      expect(expired.number).toBe(2n)
      expect([applied.number, applied.applied?.name]).toEqual([7n, LiqEthSubmittal.AppliedEvent])
    })

    it("numbers the first round by the oracle's open round only while it is the only round and still open for that target", () => {
      const lone = [...submit(T3, P1, 80, "d1")],
        playedWith = (events: LiqEthEvents.Located[], current: LiqEthSubmittal.CurrentRound) => LiqEthSubmittal.play(events, Oracle, current).map(round => round.number)
      expect(playedWith(lone, { target: T3, number: 3n })).toEqual([3n])
      expect(playedWith(lone, { target: T4, number: 3n })).toEqual([1n])
      expect(playedWith(lone, { target: T3, number: 0n })).toEqual([1n])
      expect(playedWith(scenario(), { target: T3, number: 5n })).toEqual([1n, 1n, 2n, 1n])
    })

    it("gives a YieldOracleV1 reopen, which names no target, the target of the round it closed, else its first report's, else the open round's", () => {
      const reopen = reopenedByResolve(2n, 90, "v2"),
        [, closedAfter] = LiqEthSubmittal.play([...submit(T3, P1, 80, "v1"), reopen], Oracle),
        [reported] = LiqEthSubmittal.play([reopen, ...submit(T3, P1, 95, "v3")], Oracle),
        [waiting] = LiqEthSubmittal.play([reopen], Oracle, { target: T3, number: 2n }),
        [unknown] = LiqEthSubmittal.play([reopen], Oracle)
      expect([closedAfter.number, closedAfter.target, closedAfter.state]).toEqual([2n, T3, StakingSubmittalState.open])
      expect([reported.number, reported.target, reported.reports.length]).toEqual([2n, T3, 1])
      expect(waiting.target).toBe(T3)
      expect(unknown.target).toBeUndefined()
    })

    it("counts a YieldOracleV1 reopen as a resolve call of the round it closed, and a later version's, which a submit makes, as none", () => {
      const contested = [...submit(T3, P1, 80, "r1"), ...submit(T3, P2, 81, "r2")],
        [closed, next] = LiqEthSubmittal.play([...contested, reopenedByResolve(2n, 90, "r3")], Oracle),
        [closedByReport, reported] = LiqEthSubmittal.play(
          [
            ...contested,
            located("WindowReopened", [["firstSubmissionTs", "uint64", secondsOf(90)], ["newRound", "uint64", 2n], ["newTs", "uint64", T3]], 90, "r4"),
            slashed(1n, P2, 90, "r4"),
            ...submit(T3, P1, 90, "r4")
          ],
          Oracle
        ),
        [unseen] = LiqEthSubmittal.play([reopenedByResolve(2n, 90, "r3")], Oracle)
      expect(closed.resolves.map(resolve => [resolve.transaction, resolve.block])).toEqual([[hashOf("r3"), 90]])
      expect(next.resolves).toEqual([])
      expect([closedByReport.state, closedByReport.resolves, reported.resolves]).toEqual([StakingSubmittalState.reopened, [], []])
      expect(unseen.resolves).toEqual([])
    })

    it("tells the slash pot a winner took from YieldOracleV1's reward, which is the bonds it unlocked, the winner's own included", () => {
      const potOf = (events: LiqEthEvents.Located[]) => LiqEthSubmittal.play(events, Oracle)[0].pot,
        disproved = [
          ...submit(T3, P1, 80, "p1"),
          ...submit(T3, P2, 81, "p2"),
          located("YieldDisproved", [["ts", "uint64", T3], ["submitter", "address", P2]], 85, "p3"),
          slashed(1n, P2, 85, "p3")
        ]
      expect(potOf([...submit(T3, P1, 80, "p1"), ...finalized(T3, P1, 90, "p4", Bond)])).toBeUndefined()
      expect(potOf([...submit(T3, P1, 80, "p1"), ...finalized(T3, P1, 90, "p4")])).toBe(0n)
      expect(potOf([...submit(T3, P1, 80, "p1"), ...finalized(T3, P1, 90, "p4", 2n * Bond)])).toBe(2n * Bond)
      expect(potOf([...disproved, ...finalized(T3, P1, 90, "p4", Bond)])).toBe(Bond)
      expect(
        potOf([
          ...submit(T3, P1, 80, "p1"),
          located("YieldApplied", [["round", "uint64", 1n], ["gainWei", "uint256", Gwei], ["lossWei", "uint256", 0n]], 90, "p4"),
          ...finalized(T3, P1, 90, "p4", Bond)
        ])
      ).toBe(Bond)
    })

    it("ignores other contracts' events, and has no round without the oracle's", () => {
      expect(LiqEthSubmittal.play(scenario(), Token)).toEqual([])
      expect(LiqEthSubmittal.play([], Oracle)).toEqual([])
    })
  })

  describe("select", () => {
    const played = LiqEthSubmittal.play(scenario(), Oracle)

    it("chooses the round open at a time, else the last to end before it", async () => {
      const at = async (block: number, offset = 0) =>
        LiqEthSubmittal.select(played, new Date(timeOf(block).getTime() + offset), countingTimeOf().timeOf)
      expect((await at(15)).target).toBe(T1)
      expect((await at(25)).target).toBe(T1)
      expect((await at(61)).number).toBe(2n)
      expect((await at(10_000)).target).toBe(T3)
    })

    it("gives the moment a reopen ends one round and opens the next to the round that ended", async () => {
      const [, b] = played
      expect(await LiqEthSubmittal.select(played, timeOf(60), countingTimeOf().timeOf)).toBe(b)
      expect((await LiqEthSubmittal.select(played, new Date(timeOf(60).getTime() + 1), countingTimeOf().timeOf)).number).toBe(2n)
    })

    it("chooses nothing before the first round, and reads only the blocks its search needs", async () => {
      const { timeOf: read, reads } = countingTimeOf()
      expect(await LiqEthSubmittal.select(played, timeOf(5), read)).toBeUndefined()
      expect(reads.length).toBeLessThanOrEqual(Math.ceil(Math.log2(played.length)) + 1)
      expect(await LiqEthSubmittal.select([], timeOf(5), read)).toBeUndefined()
    })
  })

  describe("windowEnds and windowAt", () => {
    it("ends each window its length after the one before, the challenge window also the pause later", () => {
      expect(LiqEthSubmittal.windowEnds(1_000n, 0n, Windows)).toEqual({
        [StakingSubmittalWindow.challenge]: 2_200n,
        [StakingSubmittalWindow.reveal]: 2_800n,
        [StakingSubmittalWindow.resolution]: 3_400n
      })
      expect(LiqEthSubmittal.windowEnds(1_000n, 300n, Windows)[StakingSubmittalWindow.resolution]).toBe(3_700n)
    })

    it("finds the window a time falls in, both ends included, and none after the resolution window", () => {
      const ends = LiqEthSubmittal.windowEnds(1_000n, 0n, Windows)
      expect(LiqEthSubmittal.windowAt(ends, 1_000n)).toBe(StakingSubmittalWindow.challenge)
      expect(LiqEthSubmittal.windowAt(ends, 2_200n)).toBe(StakingSubmittalWindow.challenge)
      expect(LiqEthSubmittal.windowAt(ends, 2_201n)).toBe(StakingSubmittalWindow.reveal)
      expect(LiqEthSubmittal.windowAt(ends, 3_400n)).toBe(StakingSubmittalWindow.resolution)
      expect(LiqEthSubmittal.windowAt(ends, 3_401n)).toBeUndefined()
    })
  })

  describe("read and build", () => {
    /** The oracle's and StakingModule's answers, with D open at round `openRound`. */
    function answers(openRound = 1n, pausedAt = 0n): (contract: LiqEthContract, name: string, callArguments: DecodedValue[]) => FakeAnswer {
      const start = secondsOf(80)
      return (contract, name, callArguments) =>
        ({
          [`${LiqEthContract.YieldOracle}.curMeta`]: { firstSubmissionTs: start, ts: T3, beaconRoot: ethers.ZeroHash, finalized: false, round: openRound },
          [`${LiqEthContract.YieldOracle}.CHALLENGE_WINDOW`]: 1_200n,
          [`${LiqEthContract.YieldOracle}.REVEAL_WINDOW`]: 600n,
          [`${LiqEthContract.YieldOracle}.RESOLUTION_WINDOW`]: 600n,
          [`${LiqEthContract.YieldOracle}.SUBMITTER_BOND`]: Bond,
          [`${LiqEthContract.YieldOracle}.windowEnds`]: { challengeEnd: start + 1_200n, revealEnd: start + 1_800n, resolutionEnd: start + 2_400n },
          [`${LiqEthContract.YieldOracle}.pausedAt`]: pausedAt,
          [`${LiqEthContract.YieldOracle}.ROUND_EXPIRY_GRACE`]: 98_292n,
          [`${LiqEthContract.YieldOracle}.submissions`]: {
            yieldRoot: ethers.ZeroHash,
            bond: Bond,
            proposer: callArguments[1],
            revealRequired: callArguments[1] === P2
          },
          [`${LiqEthContract.StakingModule}.GENESIS_TIME`]: 1_742_213_400n,
          [`${LiqEthContract.StakingModule}.SECONDS_PER_SLOT`]: 12n,
          [`${LiqEthContract.StakingModule}.SLOTS_PER_EPOCH`]: 32n
        })[`${contract}.${name}`]
    }

    /** The decoded calls of the scenario's transactions. */
    const Calls: Record<string, ChainInspectorEVM.SentCall> = {
      [hashOf("d1")]: {
        sender: P1,
        call: {
          function: "submitDailyYield",
          arguments: [
            { name: "ts", type: "uint64", value: T3 },
            { name: "yieldRoot", type: "bytes32", value: `0x${"AB".repeat(32)}` },
            { name: "balanceGainSum", type: "uint256", value: 9n * Gwei },
            { name: "balanceLossSum", type: "uint256", value: 1n * Gwei },
            { name: "activationCount", type: "uint64", value: 2n }
          ],
          accounts: []
        }
      },
      [hashOf("d2")]: {
        sender: P2,
        call: {
          function: "submitDailyYield",
          arguments: [
            { name: "ts", type: "uint64", value: T3 },
            { name: "yieldRoot", type: "bytes32", value: `0x${"cd".repeat(32)}` },
            { name: "yieldDelta", type: "int256", value: 4n * Gwei }
          ],
          accounts: []
        }
      },
      [hashOf("d3")]: {
        sender: Challenger,
        call: {
          function: "disproveYield",
          arguments: [
            { name: "submitter", type: "address", value: P2 },
            { name: "valIndex", type: "uint64", value: 1_657_045n },
            { name: "claimedGwei", type: "uint64", value: 32_100n * Gwei }
          ],
          accounts: []
        }
      },
      [hashOf("c2")]: { sender: Challenger, call: { function: "resolveChallenge", arguments: [], accounts: [] } },
      [hashOf("v2")]: { sender: Challenger, call: { function: "resolveChallenge", arguments: [], accounts: [] } },
      [hashOf("v5")]: { sender: P2, call: { function: "resolveChallenge", arguments: [], accounts: [] } }
    }

    /** A reader over the oracle (V3 unless told otherwise) and a fake node answering blocks and transactions. */
    function createReader(answer = answers(), missing: string[] = [], oracleAbi = OracleAbi, version = 3) {
      const { inspector, calls } = createFakeInspector(answer),
        { deployment } = createDeployment(
          {
            [LiqEthContract.YieldOracle]: oracleAbi,
            [LiqEthContract.StakingModule]: LiveAbis[LiqEthContract.StakingModule],
            [LiqEthContract.LiqEthToken]: LiveAbis[LiqEthContract.LiqEthToken]
          },
          version
        ),
        getBlock = jest.fn(async (block: number) => ({ timestamp: Number(secondsOf(block)) })),
        sentCall = jest.fn(async (transaction: string) => {
          if (missing.includes(transaction) || Calls[transaction] == null) throw new Error(`no transaction ${transaction}`)
          return Calls[transaction]
        })
      Object.assign(inspector, { provider: { getBlock }, sentCall })
      return { reader: new LiqEthReader(inspector, deployment, 1_000), inspector, calls, getBlock, sentCall }
    }

    /** A report of target T3 revealed. */
    function reveal(proposer: string, block: number, transaction: string): LiqEthEvents.Located {
      return located("YieldRevealed", [["ts", "uint64", T3], ["proposer", "address", proposer]], block, transaction)
    }

    /** A report of target T3 disproved; only versions since V2 slash its bond with it. */
    function disprove(submitter: string, block: number, transaction: string): LiqEthEvents.Located {
      return located("YieldDisproved", [["ts", "uint64", T3], ["submitter", "address", submitter]], block, transaction)
    }

    const book = new AddressBook().set(ChainKind.EVM, P1, "op.one").set(ChainKind.EVM, Oracle, "YieldOracle")

    it("reads the open round: its blocks' times, its transactions' calls, the window lengths, the bond and the open round's views", async () => {
      const { reader, inspector, sentCall } = createReader(),
        inputs = await LiqEthSubmittal.read(reader, inspector, scenario(), book, timeOf(90), timeOf(90))
      expect(inputs.rounds).toBe(4)
      expect([inputs.round.number, inputs.round.target]).toEqual([1n, T3])
      expect([...inputs.blockTimes.keys()].sort()).toEqual([80, 81, 85])
      expect(sentCall.mock.calls.map(([transaction]) => transaction).sort()).toEqual([hashOf("d1"), hashOf("d2"), hashOf("d3")].sort())
      expect(inputs.windowSeconds).toEqual(Windows)
      expect(inputs.bond).toBe(Bond)
      expect(inputs.open.version).toBe(3)
      expect(inputs.open.expiryGrace).toBe(98_292n)
      expect(inputs.open.revealRequired).toEqual(new Map([[P1.toLowerCase(), false], [P2.toLowerCase(), true]]))
    })

    it("numbers events that are one open round as the oracle's curMeta does, and reads curMeta's target and number", async () => {
      const { reader, inspector } = createReader(answers(5n)),
        inputs = await LiqEthSubmittal.read(reader, inspector, [...submit(T3, P1, 80, "d1"), ...submit(T3, P2, 81, "d2")], book, timeOf(90), timeOf(90)),
        later = await LiqEthSubmittal.read(reader, inspector, scenario(), book, timeOf(90), timeOf(90))
      expect(inputs.round.number).toBe(5n)
      expect(later.round.number).toBe(1n)
      expect(LiqEthSubmittal.currentOf(await reader.call(LiqEthContract.YieldOracle, "curMeta"))).toEqual({ target: T3, number: 5n })
      expect(LiqEthSubmittal.currentOf(undefined)).toBeUndefined()
    })

    it("leaves out a transaction it cannot read, and has no round before the oracle's first", async () => {
      const { reader, inspector } = createReader(answers(), [hashOf("d3")]),
        inputs = await LiqEthSubmittal.read(reader, inspector, scenario(), book, timeOf(90), timeOf(90)),
        before = await LiqEthSubmittal.read(createReader().reader, inspector, scenario(), book, timeOf(1), timeOf(90))
      expect(inputs.calls.has(hashOf("d3"))).toBe(false)
      expect(inputs.calls.size).toBe(2)
      expect(before.round).toBeUndefined()
      expect(LiqEthSubmittal.build(before).round).toBeUndefined()
    })

    it("builds an open round: its window now, when it can be resolved and expired, each report's sums, reveal duty, disproof and bond", async () => {
      const { reader, inspector } = createReader(),
        view = LiqEthSubmittal.build(await LiqEthSubmittal.read(reader, inspector, scenario(), book, timeOf(90), timeOf(90))),
        { round } = view,
        start = secondsOf(80)
      expect(view.oracle).toEqual({ address: Oracle, label: "YieldOracle" })
      expect(view.bond.value).toBe(Bond)
      expect(round.state).toBe(StakingSubmittalState.open)
      expect(round.start).toEqual(timeOf(80))
      expect(round.slot).toBe(Time.slotAt(BeaconTime.toDate(T3)))
      expect(round.window).toBe(StakingSubmittalWindow.challenge)
      expect(round.resolvableFrom).toEqual(BeaconTime.toDate(start + 2_401n))
      expect(round.expirableFrom).toEqual(BeaconTime.toDate(start + 2_400n + 98_292n + 1n))
      expect(round.pausedSince).toBeUndefined()
      expect(round.windows.map(window => [window.window, window.from, window.to])).toEqual([
        [StakingSubmittalWindow.challenge, timeOf(80), BeaconTime.toDate(start + 1_200n)],
        [StakingSubmittalWindow.reveal, BeaconTime.toDate(start + 1_201n), BeaconTime.toDate(start + 1_800n)],
        [StakingSubmittalWindow.resolution, BeaconTime.toDate(start + 1_801n), BeaconTime.toDate(start + 2_400n)]
      ])
      expect(round.contested).toBe(true)
      const [first, second] = round.reports
      expect(first.submitter).toEqual({ address: P1, label: "op.one" })
      expect([first.gain.value, first.loss.value, first.activations, first.root]).toEqual([9n * Bond, Bond, 2n, `0x${"ab".repeat(32)}`])
      expect(first.revealOwed).toBe(true)
      expect(first.bond).toEqual({ state: StakingBondState.locked, amount: { value: Bond, symbol: "ETH", decimals: 18 } })
      expect(second.yield.value).toBe(4n * Bond)
      expect(second.disproof).toMatchObject({ challenger: { address: Challenger }, validator: 1_657_045n, time: timeOf(85), transaction: hashOf("d3") })
      expect(second.disproof.claimed.value).toBe(32_100n * Bond)
      expect(second.bond.state).toBe(StakingBondState.slashed)
      expect(second.bond.settled).toEqual({ time: timeOf(85), transaction: hashOf("d3") })
      expect(round.resolves).toEqual([])
    })

    it("says an open round whose windows are over has no window, a lone uncontested one resolvable after its challenge window, and a paused oracle", async () => {
      const lone = scenario().filter(event => event.transactionHash !== hashOf("d2") && event.transactionHash !== hashOf("d3")),
        late = secondsOf(80) + 2_500n,
        { reader, inspector } = createReader(answers(1n, late)),
        view = LiqEthSubmittal.build(await LiqEthSubmittal.read(reader, inspector, lone, book, BeaconTime.toDate(late), BeaconTime.toDate(late)))
      expect(view.round.window).toBeUndefined()
      expect(view.round.contested).toBe(false)
      expect(view.round.reports[0].revealOwed).toBe(false)
      expect(view.round.resolvableFrom).toEqual(BeaconTime.toDate(secondsOf(80) + 1_201n))
      expect(view.round.pausedSince).toEqual(BeaconTime.toDate(late))
    })

    it("says why no resolve can finalize an open round, and when a new report for its target can reopen it", async () => {
      const start = secondsOf(80),
        roundAt = async (events: LiqEthEvents.Located[], seconds: bigint) => {
          const { reader, inspector } = createReader()
          return LiqEthSubmittal.build(
            await LiqEthSubmittal.read(reader, inspector, events, book, BeaconTime.toDate(seconds), BeaconTime.toDate(seconds))
          ).round
        },
        contested = [...submit(T3, P1, 80, "d1"), ...submit(T3, P2, 81, "d2")],
        revealed = [...contested, reveal(P1, 230, "g1"), reveal(P2, 231, "g2")],
        unrevealed = await roundAt(contested, start + 1_801n),
        several = await roundAt(revealed, start + 2_401n),
        undecided = await roundAt(revealed, start + 1_801n),
        lone = await roundAt(
          [
            ...submit(T3, P1, 80, "d1"),
            reveal(P1, 230, "g1"),
            disprove(P1, 240, "d3"),
            located("BondSlashed", [["round", "uint64", 1n], ["submitter", "address", P1], ["amount", "uint256", Bond]], 240, "d3")
          ],
          start + 1_950n
        ),
        bothDisproved = await roundAt([...revealed, disprove(P2, 235, "g3"), disprove(P1, 245, "g4")], start + 2_000n)
      expect([unrevealed.reopenReason, unrevealed.reopenableFrom, unrevealed.resolvableFrom]).toEqual([
        StakingReopenReason.noValidReport,
        BeaconTime.toDate(start + 1_801n),
        undefined
      ])
      expect([several.reopenReason, several.reopenableFrom, several.resolvableFrom]).toEqual([
        StakingReopenReason.severalValidReports,
        BeaconTime.toDate(start + 2_401n),
        undefined
      ])
      expect([undecided.reopenReason, undecided.resolvableFrom]).toEqual([undefined, BeaconTime.toDate(start + 2_401n)])
      expect([lone.contested, lone.reopenReason, lone.reopenableFrom, lone.resolvableFrom]).toEqual([
        false,
        StakingReopenReason.noValidReport,
        timeOf(240),
        undefined
      ])
      expect([bothDisproved.reopenReason, bothDisproved.reopenableFrom]).toEqual([StakingReopenReason.noValidReport, timeOf(245)])
      expect(LiqEthSubmittal.ReopenAfter).toEqual({
        [StakingReopenReason.noValidReport]: StakingSubmittalWindow.reveal,
        [StakingReopenReason.severalValidReports]: StakingSubmittalWindow.resolution
      })
    })

    it("builds a round a YieldOracleV1 reopen opened before any report: its target from the oracle, neither resolvable nor dead yet", async () => {
      const { reader, inspector } = createReader(answers(2n)),
        events = [
          ...submit(T3, P1, 80, "d1"),
          reopenedByResolve(2n, 90, "v2")
        ],
        { round } = LiqEthSubmittal.build(await LiqEthSubmittal.read(reader, inspector, events, book, timeOf(95), timeOf(95)))
      expect([round.number, round.target, round.slot, round.reports]).toEqual([2n, BeaconTime.toDate(T3), Time.slotAt(BeaconTime.toDate(T3)), []])
      expect([round.resolvableFrom, round.reopenReason]).toEqual([undefined, undefined])
    })

    describe("a YieldOracleV1 round", () => {
      const start = secondsOf(80),
        challengeEnd = start + BigInt(Windows[StakingSubmittalWindow.challenge]),
        resolutionEnd = challengeEnd + BigInt(Windows[StakingSubmittalWindow.resolution]),
        lone = submit(T3, P1, 80, "d1"),
        contested = [...lone, ...submit(T3, P2, 81, "d2")],
        bothRevealed = [...contested, reveal(P1, 190, "g1"), reveal(P2, 191, "g2")],
        /** The first attempt: both reports disproved, so the resolve call "v2" reopened the target as round 2. */
        reopened = [...bothRevealed, disprove(P1, 200, "g3"), disprove(P2, 201, "g4"), reopenedByResolve(2n, 290, "v2")],
        /** The second: P2 disproved, so the resolve call "v5" paid P1 both attempts' bonds, its own among them. */
        settled = [
          ...reopened,
          ...submit(T3, P1, 300, "v3"),
          ...submit(T3, P2, 301, "v4"),
          reveal(P1, 400, "g5"),
          reveal(P2, 401, "g6"),
          disprove(P2, 410, "g7"),
          unlocked(P1, 450, "v5"),
          unlocked(P2, 450, "v5", P1),
          unlocked(P1, 450, "v5"),
          unlocked(P2, 450, "v5", P1),
          located(
            "Finalized",
            [["ts", "uint64", T3], ["winner", "address", P1], ["winnerReward", "uint256", 4n * Bond], ["yieldDelta", "int256", 3n]],
            450,
            "v5"
          )
        ]

      /** The round `events` show at `seconds`, as the V1 oracle's view shows it at a block of time `readSeconds`. */
      async function roundAt(events: LiqEthEvents.Located[], seconds: bigint, readSeconds = seconds): Promise<StakingSubmittal.Round> {
        const { reader, inspector } = createReader(answers(), [], FirstOracleAbi, LiqEthSubmittal.FirstOracleVersion)
        return LiqEthSubmittal.build(
          await LiqEthSubmittal.read(reader, inspector, events, book, BeaconTime.toDate(seconds), BeaconTime.toDate(readSeconds))
        ).round
      }

      it("is never reopened by a new report: past its resolution window without exactly one valid report, only the reason is given", async () => {
        const unrevealed = await roundAt(contested, resolutionEnd + 1n),
          several = await roundAt(bothRevealed, resolutionEnd + 1n)
        expect([unrevealed.window, unrevealed.reopenReason, unrevealed.reopenableFrom, unrevealed.resolvableFrom]).toEqual([
          undefined,
          StakingReopenReason.noValidReport,
          undefined,
          undefined
        ])
        expect([several.reopenReason, several.reopenableFrom, several.resolvableFrom]).toEqual([
          StakingReopenReason.severalValidReports,
          undefined,
          undefined
        ])
      })

      it("is not dead while its reports can still be revealed or disproved, and is finalized by a resolve with one valid report", async () => {
        const expected = [undefined, undefined, BeaconTime.toDate(resolutionEnd)],
          rounds = [
            await roundAt(contested, challengeEnd + 1n),
            await roundAt(bothRevealed, resolutionEnd),
            await roundAt([...bothRevealed, disprove(P2, 200, "g3")], resolutionEnd + 1n)
          ]
        rounds.forEach(round => expect([round.reopenReason, round.reopenableFrom, round.resolvableFrom]).toEqual(expected))
      })

      it("cannot be finalized from the disproof of its last competing report", async () => {
        const round = await roundAt([...bothRevealed, disprove(P2, 200, "g3"), disprove(P1, 201, "g4")], secondsOf(202))
        expect([round.reopenReason, round.reopenableFrom, round.resolvableFrom]).toEqual([StakingReopenReason.noValidReport, undefined, undefined])
      })

      it("with a lone report is finalized after its challenge window, disproved or not", async () => {
        const expected = [undefined, BeaconTime.toDate(challengeEnd)],
          unrevealed = await roundAt(lone, resolutionEnd + 1n),
          disproved = await roundAt([...lone, reveal(P1, 190, "g1"), disprove(P1, 200, "g3")], resolutionEnd + 1n)
        expect([unrevealed.reopenReason, unrevealed.resolvableFrom]).toEqual(expected)
        expect([disproved.reopenReason, disproved.resolvableFrom]).toEqual(expected)
      })

      it("reopened by a resolve is dead once its challenge window passed without a report", async () => {
        const end = secondsOf(290) + BigInt(Windows[StakingSubmittalWindow.challenge]),
          waiting = await roundAt(reopened, end),
          over = await roundAt(reopened, end + 1n)
        expect([waiting.number, waiting.reopenReason, waiting.resolvableFrom]).toEqual([2n, undefined, undefined])
        expect([over.reopenReason, over.reopenableFrom, over.resolvableFrom]).toEqual([StakingReopenReason.noValidReport, undefined, undefined])
      })

      it("reopened by a resolve shows that call and its sender, which settled no bond: both are still locked", async () => {
        const round = await roundAt(reopened, secondsOf(290), secondsOf(291))
        expect([round.number, round.state, round.endTransaction]).toEqual([1n, StakingSubmittalState.reopened, hashOf("v2")])
        expect(round.resolves).toEqual([
          { time: timeOf(290), transaction: hashOf("v2"), sender: { address: Challenger }, finalized: false, returned: 0, slashed: 0, awarded: 0 }
        ])
        expect(round.reports.map(report => report.bond.state)).toEqual([StakingBondState.locked, StakingBondState.locked])
      })

      it("finalized with several reports returns the winner's own bonds and pays it the others', those of the attempt before included", async () => {
        const amount = { value: Bond, symbol: "ETH", decimals: 18 },
          step = { time: timeOf(450), transaction: hashOf("v5") },
          expectedBonds = [
            { state: StakingBondState.returned, amount, settled: step },
            { state: StakingBondState.awarded, amount, settled: step, recipient: { address: P1, label: "op.one" } }
          ],
          first = await roundAt(settled, secondsOf(290), secondsOf(460)),
          second = await roundAt(settled, secondsOf(460))
        expect([first.number, second.number, second.state]).toEqual([1n, 2n, StakingSubmittalState.finalized])
        expect([first, second].map(round => round.reports.map(report => report.bond))).toEqual([expectedBonds, expectedBonds])
        expect(second.resolves).toEqual([{ ...step, sender: { address: P2 }, finalized: true, returned: 2, slashed: 0, awarded: 2 }])
        expect(second.winner).toEqual({ address: P1, label: "op.one" })
        expect(second.reward).toBeUndefined()
        expect(second.yield.value).toBe(3n * Gwei)
      })

      it("has no reveal window", async () => {
        const round = await roundAt(contested, challengeEnd + 1n)
        expect(round.window).toBe(StakingSubmittalWindow.resolution)
        expect(round.windows.map(window => [window.window, window.from, window.to])).toEqual([
          [StakingSubmittalWindow.challenge, timeOf(80), BeaconTime.toDate(challengeEnd)],
          [StakingSubmittalWindow.resolution, BeaconTime.toDate(challengeEnd + 1n), BeaconTime.toDate(resolutionEnd)]
        ])
      })
    })

    it("builds a finalized round's winner, slash pot and applied yield, and a reopened round's reason", async () => {
      const { reader, inspector } = createReader(),
        finalized = LiqEthSubmittal.build(await LiqEthSubmittal.read(reader, inspector, scenario(), book, timeOf(65), timeOf(90))).round,
        reopened = LiqEthSubmittal.build(await LiqEthSubmittal.read(createReader().reader, inspector, scenario(), book, timeOf(50), timeOf(90))).round,
        first = LiqEthSubmittal.build(await LiqEthSubmittal.read(createReader().reader, inspector, scenario(), book, timeOf(15), timeOf(90))).round
      expect([finalized.number, finalized.state, finalized.end, finalized.endTransaction]).toEqual([2n, StakingSubmittalState.finalized, timeOf(70), hashOf("c2")])
      expect(finalized.winner).toEqual({ address: P1, label: "op.one" })
      expect(finalized.reward.value).toBe(Bond)
      expect(finalized.yield.value).toBe(5n * Gwei)
      expect(finalized.resolves).toEqual([
        { time: timeOf(70), transaction: hashOf("c2"), sender: { address: Challenger }, finalized: true, returned: 3, slashed: 0, awarded: 0 }
      ])
      expect(finalized.window).toBeUndefined()
      expect(finalized.resolvableFrom).toBeUndefined()
      expect([reopened.state, reopened.reopenReason, reopened.end]).toEqual([StakingSubmittalState.reopened, StakingReopenReason.severalValidReports, timeOf(60)])
      expect(reopened.reports.every(report => report.revealOwed && report.bond.state === StakingBondState.returned)).toBe(true)
      expect(first.yield.value).toBe(5n * Gwei * Gwei)
      expect(first.reports[0].revealOwed).toBe(false)
    })

    it("names an expired round, and a reopened round no report of which stayed valid", async () => {
      const expired = LiqEthSubmittal.play(expiryScenario(), Oracle)[0],
        reopenedEvents = [
          ...submit(T2, P1, 30, "b1"),
          ...submit(T2, P2, 31, "b2"),
          located("WindowReopened", [["firstSubmissionTs", "uint64", secondsOf(60)], ["newRound", "uint64", 2n], ["newTs", "uint64", T2]], 60, "c1"),
          ...submit(T2, P1, 60, "c1")
        ],
        inputs = (round: LiqEthSubmittal.Played): LiqEthSubmittal.Inputs => ({
          oracle: Oracle,
          at: timeOf(150),
          blockTime: timeOf(400),
          rounds: 2,
          round,
          blockTimes: new Map([30, 31, 60, 100, 200].map(block => [block, timeOf(block)])),
          calls: new Map(),
          time: Time,
          windowSeconds: Windows,
          addressBook: book
        })
      expect(LiqEthSubmittal.build(inputs(expired)).round).toMatchObject({ state: StakingSubmittalState.expired, end: timeOf(200) })
      expect(LiqEthSubmittal.build(inputs(LiqEthSubmittal.play(reopenedEvents, Oracle)[0])).round.reopenReason).toBe(StakingReopenReason.noValidReport)
    })
  })
})
