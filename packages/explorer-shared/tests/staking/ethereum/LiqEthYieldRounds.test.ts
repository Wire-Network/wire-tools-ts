import { LiqEthContract, LiqEthYieldRounds, StateEntryKind, type LiqEthEvents, type LiqEthReader, type StateEntry } from "@wireio/explorer-shared"
import type { ChainInspectorEVM } from "@wireio/explorer-shared/inspectors/evm"
import { ethers } from "ethers"

const Oracle = ethers.getAddress("0x00000000000000000000000000000000000000a5"),
  Other = ethers.getAddress("0x00000000000000000000000000000000000000a6"),
  Deployer = ethers.getAddress("0x8950f8c02fc146068f05c795b6bc313a90290800"),
  X = ethers.getAddress("0x22abc0da6dd4a6b36c7007ec06fdf8f89552a2e8"),
  Target = 1_796_759_040n,
  /** bdj5's first V3 round: validators 1657045–1657047 at slot 4545470, and the root the deployer committed. */
  Indexes = [1_657_045n, 1_657_046n, 1_657_047n],
  Balances = [32_082_923_579n, 32_177_591_923n, 32_082_725_999n],
  Bdj5Root = "0xf57c7d5dbaa3e3cf7bc09b5ab218350918541512c963a9f299e1169ddeecda3a",
  /** Independently computed (Python hashlib): validator 7 at 32 ETH alone, and with validator 8 at 31 ETH. */
  SingleRoot = "0x292d58eac15e7298b1ff305acb86e84bd81fa726c88002c14e5205c55535c710",
  PairRoot = "0x814451b70c09571c1776c651269b51b494db610436240df051e02eccc32b4500"

/** An oracle event of the deployment, emitted at a block. */
function oracleEvent(name: string, args: Array<[string, string, bigint | string]>, block: number, transactionHash: string, emitter = Oracle): LiqEthEvents.Located {
  return {
    emitter: { address: emitter },
    name,
    arguments: args.map(([argument, type, value]) => ({ name: argument, type, value })),
    block,
    transactionHash,
    logIndex: 0
  }
}

/** A submission event. */
function submitted(ts: bigint, proposer: string, block: number, hash: string): LiqEthEvents.Located {
  return oracleEvent(LiqEthYieldRounds.SubmittedEvent, [["ts", "uint64", ts], ["proposer", "address", proposer]], block, hash)
}

/** A finalization event. */
function finalized(ts: bigint, winner: string, block: number): LiqEthEvents.Located {
  return oracleEvent(
    LiqEthYieldRounds.FinalizedEvent,
    [["ts", "uint64", ts], ["winner", "address", winner], ["winnerReward", "uint256", 0n], ["yieldDelta", "int256", 1n]],
    block,
    `0x${block.toString(16).padStart(64, "0")}`
  )
}

/** A view's entry. */
function entry(name: string, value: StateEntry["value"]): StateEntry {
  return { kind: StateEntryKind.view, name, value }
}

describe("LiqEthYieldRounds", () => {
  describe("readTargets", () => {
    it("gives the open and the last round's targets", async () => {
      const call = jest.fn(async (_contract: LiqEthContract, name: string) =>
          entry(name, { ts: name === LiqEthYieldRounds.OpenRoundView ? Target + 86_400n : Target, finalized: false })
        ),
        reader = { call } as unknown as LiqEthReader
      expect(await LiqEthYieldRounds.readTargets(reader)).toEqual({ open: Target + 86_400n, last: Target })
      expect(call.mock.calls.map(([contract, name]) => `${contract}.${name}`)).toEqual([
        `${LiqEthContract.YieldOracle}.${LiqEthYieldRounds.OpenRoundView}`,
        `${LiqEthContract.YieldOracle}.${LiqEthYieldRounds.LastRoundView}`
      ])
    })

    it("leaves out a round with no target, and a view the deployment lacks", async () => {
      const reader = {
        call: jest.fn(async (_contract: LiqEthContract, name: string) => (name === LiqEthYieldRounds.OpenRoundView ? entry(name, { ts: 0n }) : undefined))
      } as unknown as LiqEthReader
      expect(await LiqEthYieldRounds.readTargets(reader)).toEqual({})
    })
  })

  describe("finalizedRounds", () => {
    it("pairs each finalized round with the winner's last submission for its target before it", () => {
      const events = [
        submitted(Target, Deployer, 10, "0x01"),
        submitted(Target, X, 11, "0x02"),
        submitted(Target, Deployer, 12, "0x03"),
        finalized(Target, Deployer, 20),
        submitted(Target + 86_400n, X, 30, "0x04"),
        finalized(Target + 86_400n, X, 40),
        submitted(Target + 172_800n, X, 50, "0x05")
      ]
      expect(LiqEthYieldRounds.finalizedRounds(events, Oracle.toLowerCase())).toEqual([
        { target: Target, winner: Deployer, submission: "0x03" },
        { target: Target + 86_400n, winner: X, submission: "0x04" }
      ])
    })

    it("ignores other contracts' events, and leaves the submission out when no event names it", () => {
      const events = [
        oracleEvent(LiqEthYieldRounds.SubmittedEvent, [["ts", "uint64", Target], ["proposer", "address", Deployer]], 10, "0x01", Other),
        submitted(Target, X, 11, "0x02"),
        finalized(Target, Deployer, 20),
        { ...finalized(Target, X, 21), emitter: { address: Other } }
      ]
      expect(LiqEthYieldRounds.finalizedRounds(events, Oracle)).toEqual([{ target: Target, winner: Deployer }])
    })
  })

  describe("readCommittedRoot", () => {
    /** An inspector decoding every transaction as one call. */
    function inspectorWith(call: object): ChainInspectorEVM {
      return { transactionCall: jest.fn(async () => call) } as unknown as ChainInspectorEVM
    }

    it("reads the yieldRoot argument of the winning submission's call, lower-cased", async () => {
      const inspector = inspectorWith({
        function: "submitDailyYield",
        arguments: [
          { name: "ts", type: "uint64", value: Target },
          { name: LiqEthYieldRounds.RootArgument, type: "bytes32", value: Bdj5Root.toUpperCase().replace("0X", "0x") }
        ],
        accounts: []
      })
      expect(await LiqEthYieldRounds.readCommittedRoot(inspector, { target: Target, winner: Deployer, submission: "0x03" })).toBe(Bdj5Root)
      expect(inspector.transactionCall).toHaveBeenCalledWith("0x03")
    })

    it("refuses a round without a submission, and a call without a root", async () => {
      const inspector = inspectorWith({ function: "execute", arguments: [], accounts: [] })
      await expect(LiqEthYieldRounds.readCommittedRoot(inspector, { target: Target, winner: Deployer })).rejects.toThrow(
        `no submission event names round ${Target}'s winner ${Deployer}`
      )
      await expect(LiqEthYieldRounds.readCommittedRoot(inspector, { target: Target, winner: Deployer, submission: "0x03" })).rejects.toThrow(
        "0x03 calls execute, which has no yieldRoot argument"
      )
    })
  })

  describe("balancesRoot", () => {
    it("gives the root bdj5's first V3 round committed", () => {
      expect(LiqEthYieldRounds.balancesRoot(Indexes, Balances)).toBe(Bdj5Root)
    })

    it("hashes a lone leaf as the root, and pairs an even level without padding", () => {
      expect(LiqEthYieldRounds.yieldLeaf(7n, 32_000_000_000n)).toBe(SingleRoot)
      expect(LiqEthYieldRounds.balancesRoot([7n], [32_000_000_000n])).toBe(SingleRoot)
      expect(LiqEthYieldRounds.balancesRoot([7n, 8n], [32_000_000_000n, 31_000_000_000n])).toBe(PairRoot)
    })

    it("refuses no validators, and lists of different lengths", () => {
      expect(() => LiqEthYieldRounds.balancesRoot([], [])).toThrow("one balance per validator")
      expect(() => LiqEthYieldRounds.balancesRoot([7n], [])).toThrow("one balance per validator")
    })
  })
})
