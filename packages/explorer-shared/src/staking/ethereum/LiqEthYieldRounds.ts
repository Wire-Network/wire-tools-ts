import Assert from "node:assert"

import { ethers } from "ethers"
import { chunk } from "lodash"

import type { ChainInspectorEVM } from "../../inspectors/evm/index.js"
import { DecodedValue, type StateEntry } from "../../model/index.js"
import { LiqEthContract } from "./LiqEthContract.js"
import { LiqEthDiscovery } from "./LiqEthDiscovery.js"
import type { LiqEthEvents } from "./LiqEthEvents.js"
import type { LiqEthReader } from "./LiqEthReader.js"

/**
 * The yield oracle's rounds as the balance recorder needs them: the targets of
 * the open and the last finalized round, each finalized round's winning
 * submission, and the balances root a submission committed — the same on
 * every oracle version (V2 and V3 share these views, events and the
 * `submitDailyYield(ts, yieldRoot, …)` arguments).
 */
export namespace LiqEthYieldRounds {
  /** The oracle's view of the open round's metadata. */
  export const OpenRoundView = "curMeta"
  /** The oracle's view of the last finalized round's metadata. */
  export const LastRoundView = "prevMeta"
  /** The metadata member, and the events' argument, holding a round's target: a slot's start time, in seconds. */
  export const TargetMember = "ts"
  /** The event that finalizes a round. */
  export const FinalizedEvent = "Finalized"
  /** The event of a submission. */
  export const SubmittedEvent = "YieldSubmitted"
  /** {@link FinalizedEvent}'s argument naming the winning submitter. */
  export const WinnerMember = "winner"
  /** {@link SubmittedEvent}'s argument naming the submitter. */
  export const ProposerMember = "proposer"
  /** The submit function's argument holding the balances root. */
  export const RootArgument = "yieldRoot"
  /** A leaf's packed fields: the validator index and its balance in gwei. */
  export const LeafTypes = ["uint64", "uint64"] as const

  /** The targets of the oracle's open and last finalized round. */
  export interface Targets {
    /** The open round's target, in seconds; absent when no round is open. */
    open?: bigint
    /** The last finalized round's target; absent before the first. */
    last?: bigint
  }

  /** A finalized round and the submission that won it. */
  export interface FinalizedRound {
    /** Its target, in seconds. */
    target: bigint
    /** The winning submitter. */
    winner: string
    /** The transaction of the winner's submission for the target; absent when no event names it. */
    submission?: string
  }

  /**
   * The targets of the open and the last finalized round.
   *
   * @param reader - Reads the deployment at its pinned block.
   * @returns The targets; a round that does not exist (target 0) is absent.
   */
  export async function readTargets(reader: LiqEthReader): Promise<Targets> {
    const open = target(await reader.call(LiqEthContract.YieldOracle, OpenRoundView)),
      last = target(await reader.call(LiqEthContract.YieldOracle, LastRoundView))
    return { ...(open != null && { open }), ...(last != null && { last }) }
  }

  /**
   * Every round the oracle finalized, with the transaction of the winner's
   * submission: the last {@link SubmittedEvent} for the same target by the
   * winner before the round's {@link FinalizedEvent}.
   *
   * @param events - The deployment's events, in chain order.
   * @param oracle - The oracle's address.
   * @returns The rounds, in the order they were finalized.
   */
  export function finalizedRounds(events: LiqEthEvents.Located[], oracle: string): FinalizedRound[] {
    const fromOracle = events.filter(event => event.emitter.address.toLowerCase() === oracle.toLowerCase())
    return fromOracle
      .map((event, position) => ({ event, position }))
      .filter(({ event }) => event.name === FinalizedEvent)
      .map(({ event, position }) => {
        const finalized = LiqEthDiscovery.eventRecords([event], FinalizedEvent)[0],
          roundTarget = DecodedValue.toBigInt(finalized[TargetMember]),
          winner = ethers.getAddress(String(finalized[WinnerMember]).toLowerCase()),
          submission = winningSubmission(fromOracle.slice(0, position), roundTarget, winner)
        return { target: roundTarget, winner, ...(submission != null && { submission: submission.transactionHash }) }
      })
  }

  /**
   * The balances root a round's winning submission committed: the
   * {@link RootArgument} of the call its transaction made.
   *
   * @param inspector - Reads and decodes the transaction.
   * @param round - The round.
   * @returns The root, as lower-case hex.
   * @throws When the round has no submission or its call has no {@link RootArgument}.
   */
  export async function readCommittedRoot(inspector: ChainInspectorEVM, round: FinalizedRound): Promise<string> {
    Assert.ok(round.submission != null, `no submission event names round ${round.target}'s winner ${round.winner}`)
    const call = await inspector.transactionCall(round.submission),
      root = call.arguments.find(argument => argument.name === RootArgument)?.value
    Assert.ok(root != null, `${round.submission} calls ${call.function}, which has no ${RootArgument} argument`)
    return String(root).toLowerCase()
  }

  /**
   * One validator's leaf of the yield tree: SHA-256 of its index and balance
   * packed as two `uint64`s, as `YieldLibV3` (and the yield crank) builds it.
   *
   * @param index - The validator index.
   * @param gwei - Its balance, in gwei.
   * @returns The leaf.
   */
  export function yieldLeaf(index: bigint, gwei: bigint): string {
    return ethers.sha256(ethers.solidityPacked(LeafTypes, [index, gwei]))
  }

  /**
   * The root of the yield tree over validators' balances: leaves in the given
   * order, each level's pairs hashed with SHA-256 left to right, a last node
   * without a partner hashed with a zero word — the root a submission commits.
   *
   * @param indexes - The validator indexes, in the round's order.
   * @param balances - Their balances, in gwei.
   * @returns The root, as lower-case hex.
   * @throws When the lists are empty or of different lengths.
   */
  export function balancesRoot(indexes: bigint[], balances: bigint[]): string {
    Assert.ok(indexes.length > 0 && indexes.length === balances.length, "balancesRoot: one balance per validator, at least one")
    return merkleize(indexes.map((index, position) => yieldLeaf(index, balances[position])))
  }

  /** The root over one level's nodes. */
  function merkleize(level: string[]): string {
    return level.length === 1
      ? level[0]
      : merkleize(chunk(level, 2).map(([left, right = ethers.ZeroHash]) => ethers.sha256(ethers.concat([left, right]))))
  }

  /** The last submission among `earlier` for the target by the winner. */
  function winningSubmission(earlier: LiqEthEvents.Located[], roundTarget: bigint, winner: string): LiqEthEvents.Located {
    return earlier
      .filter(candidate => candidate.name === SubmittedEvent)
      .filter(candidate => {
        const submitted = LiqEthDiscovery.eventRecords([candidate], SubmittedEvent)[0]
        return (
          DecodedValue.toBigInt(submitted[TargetMember]) === roundTarget &&
          String(submitted[ProposerMember]).toLowerCase() === winner.toLowerCase()
        )
      })
      .at(-1)
  }

  /** A round metadata's target; absent when it is 0 or unreadable. */
  function target(entry: StateEntry): bigint {
    const ts = DecodedValue.toBigInt(LiqEthDiscovery.member(entry?.value, TargetMember))
    return ts != null && ts > 0n ? ts : undefined
  }
}
