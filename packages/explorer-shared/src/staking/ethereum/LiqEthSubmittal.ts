import { ChainKind } from "@wireio/opp-typescript-models"
import { getLogger } from "@wireio/shared"
import { ethers } from "ethers"
import { countBy, groupBy, max, uniq } from "lodash"
import { match } from "ts-pattern"

import { BeaconTime } from "../../clients/index.js"
import type { ChainInspectorEVM } from "../../inspectors/evm/index.js"
import type { AddressBook } from "../../interfaces/index.js"
import {
  DecodedEvent,
  DecodedValue,
  StakingBondState,
  StakingReopenReason,
  StakingSubmittal,
  StakingSubmittalState,
  StakingSubmittalWindow,
  StateEntry,
  type DecodedArgument,
  type StakingChainSource
} from "../../model/index.js"
import { mapConcurrent, unitUtils } from "../../utils/index.js"
import { LiqEthContract } from "./LiqEthContract.js"
import { LiqEthDeployment } from "./LiqEthDeployment.js"
import { LiqEthDiscovery } from "./LiqEthDiscovery.js"
import type { LiqEthEvents } from "./LiqEthEvents.js"
import type { LiqEthReader } from "./LiqEthReader.js"
import { LiqEthRounds } from "./LiqEthRounds.js"
import { LiqEthYieldRounds } from "./LiqEthYieldRounds.js"

const log = getLogger(__filename)

/**
 * One round of a liqETH yield oracle's game, from the oracle's events: which
 * round was open at a time, or the last to end before it, its reports and what
 * became of each (reveal, disproof, bond), the resolve calls made while it was
 * open, the windows its clock ran through, and how it ended. The oracle's round
 * number counts the attempts at a target and starts again at 1 after a
 * finalized round, so a round is found by time, never by number. An open round
 * is judged by its oracle version's own resolve and reopen rules:
 * {@link FirstOracleVersion} has no reveal window and takes no report after the
 * challenge window, later versions reopen a round with a new report. A bond is
 * followed by what its events say: the first version pays the winner the other
 * submitters' bonds, later ones the pot that slashed bonds went into.
 */
export namespace LiqEthSubmittal {
  /** The oracle's event of a dead round reopened for its target as the next round. */
  export const ReopenedEvent = "WindowReopened"
  /** YieldOracleV3's event of an open round retired unresolved. */
  export const ExpiredEvent = "YieldRoundExpired"
  /** YieldOracleV3's event of an unpause crediting the paused time to the open round. */
  export const ResumedEvent = "YieldRoundResumed"
  /** The oracle's event of a report's bond locked at submit. */
  export const BondLockedEvent = "BondLocked"
  /** The oracle's event of a bond moved into the slash pot. */
  export const BondSlashedEvent = "BondSlashed"
  /** The oracle's event of a bond unlocked: to its submitter, or by {@link FirstOracleVersion} to the winner ({@link LiqEthYieldRounds.WinnerMember}). */
  export const BondUnlockedEvent = "BondUnlocked"
  /** The bond, slash and expiry events' round number; {@link ResumedEvent}'s and YieldApplied's too. */
  export const RoundMember = "round"
  /** {@link ReopenedEvent}'s new round number. */
  export const NewRoundMember = "newRound"
  /** {@link ReopenedEvent}'s target; {@link FirstOracleVersion}'s event, which only its resolve call emits, has none. */
  export const NewTargetMember = "newTs"
  /** {@link ExpiredEvent}'s round number after it. */
  export const NextRoundMember = "nextRound"
  /** {@link BondLockedEvent}'s submitter. */
  export const UserMember = "user"
  /** {@link BondUnlockedEvent}'s submitter (the bond's owner). */
  export const LoserMember = "loser"
  /** The bond events' amount, in wei. */
  export const AmountMember = "amount"
  /** {@link ResumedEvent}'s total pause credit of the round, in seconds. */
  export const RoundPausedMember = "roundPausedFor"
  /** The finalize event's reward, in wei: the slash pot the winner took, or on {@link FirstOracleVersion} the sum of every bond paid to it, its own included. */
  export const RewardMember = "winnerReward"
  /** The oracle's view of a report's bond, in wei. */
  export const BondView = "SUBMITTER_BOND"
  /** The oracle's views of each window's length, in seconds. */
  export const WindowViews: Readonly<Record<StakingSubmittalWindow, string>> = {
    [StakingSubmittalWindow.challenge]: "CHALLENGE_WINDOW",
    [StakingSubmittalWindow.reveal]: "REVEAL_WINDOW",
    [StakingSubmittalWindow.resolution]: "RESOLUTION_WINDOW"
  }
  /** YieldOracleV3's view of the open round's window ends, pause credit included. */
  export const WindowEndsView = "windowEnds"
  /** {@link WindowEndsView}'s member of each window's last second. */
  export const WindowEndsMembers: Readonly<Record<StakingSubmittalWindow, string>> = {
    [StakingSubmittalWindow.challenge]: "challengeEnd",
    [StakingSubmittalWindow.reveal]: "revealEnd",
    [StakingSubmittalWindow.resolution]: "resolutionEnd"
  }
  /** YieldOracleV3's view of when it was paused (0 while it is not). */
  export const PausedAtView = "pausedAt"
  /** YieldOracleV3's view of how long after its resolution window an open round may be expired, in seconds. */
  export const ExpiryGraceView = "ROUND_EXPIRY_GRACE"
  /** The oracle's view of a stored report: `submissions(round, submitter)`. */
  export const SubmissionView = "submissions"
  /** {@link SubmissionView}'s member saying a lone report owes a reveal (YieldOracleV3; V2 has none). */
  export const RevealRequiredMember = "revealRequired"
  /** The open-round metadata's round number. */
  export const OpenRoundNumberMember = "round"
  /** The submit call's argument of the reported gains, in gwei (YieldOracleV3). */
  export const GainArgument = "balanceGainSum"
  /** The submit call's argument of the reported losses, in gwei (YieldOracleV3). */
  export const LossArgument = "balanceLossSum"
  /** The submit call's argument of the validators activated (YieldOracleV3). */
  export const ActivationsArgument = "activationCount"
  /** The submit call's argument of the reported yield, in gwei (YieldOracleV2). */
  export const YieldArgument = "yieldDelta"
  /** The disprove call's argument naming the validator. */
  export const ValidatorArgument = "valIndex"
  /** The disprove call's argument of the balance the report committed, in gwei (YieldOracleV3). */
  export const ClaimedArgument = "claimedGwei"
  /** YieldOracleV3's event of a finalized round's sums applied. */
  export const AppliedEvent = LiqEthRounds.AppliedEvent
  /** The oracle's first round number for a target. */
  export const FirstRound = 1n
  /**
   * The oracle version (`YieldOracle`) with no reveal window, whose reveals and
   * disproofs share the resolution window, and which takes no report once the
   * challenge window is over: only its resolve call can reopen a round.
   */
  export const FirstOracleVersion = LiqEthDeployment.UnversionedVersion
  /** How much a reopen raises the round number: a reopen's `newRound` less this is the round it ended. */
  export const ReopenIncrement = 1n
  /**
   * The window after which a new report for the target reopens a round no
   * resolve can finalize, by why: with no valid report once the reveal window
   * is over, with more than one once the resolution window is. Since
   * YieldOracleV2: {@link FirstOracleVersion} takes no such report.
   */
  export const ReopenAfter: Readonly<Record<StakingReopenReason, StakingSubmittalWindow>> = {
    [StakingReopenReason.noValidReport]: StakingSubmittalWindow.reveal,
    [StakingReopenReason.severalValidReports]: StakingSubmittalWindow.resolution
  }
  /** The events that settle a bond. */
  export const SettleEvents: readonly string[] = [BondSlashedEvent, BondUnlockedEvent]
  /** The events of a transaction that is not a resolve call even when it settles a bond (a submit and the reopen it makes, a disprove, an expiry). */
  export const NonResolveEvents: readonly string[] = [
    LiqEthYieldRounds.SubmittedEvent,
    LiqEthRounds.DisprovedEvent,
    ReopenedEvent,
    ExpiredEvent
  ]

  /** One report, as the oracle's events tell it. */
  export interface PlayedReport {
    /** The submitter, checksummed. */
    submitter: string
    /** Its {@link LiqEthYieldRounds.SubmittedEvent}. */
    submitted: LiqEthEvents.Located
    /** Its bond's {@link BondLockedEvent}, in the submit transaction. */
    locked?: LiqEthEvents.Located
    /** Its {@link LiqEthRounds.RevealedEvent}. */
    revealed?: LiqEthEvents.Located
    /** Its {@link LiqEthRounds.DisprovedEvent}. */
    disproved?: LiqEthEvents.Located
    /** The {@link BondSlashedEvent} or {@link BondUnlockedEvent} that settled its bond. */
    settled?: LiqEthEvents.Located
  }

  /** One resolve call, as the oracle's events tell it. */
  export interface PlayedResolve {
    /** The transaction. */
    transaction: string
    /** Its block. */
    block: number
    /** The oracle's events it emitted. */
    events: LiqEthEvents.Located[]
  }

  /** One round, as the oracle's events tell it. */
  export interface Played {
    /** The oracle's round number. */
    number: bigint
    /** Its target, in seconds. */
    target: bigint
    /** The event that opened it: its first {@link LiqEthYieldRounds.SubmittedEvent}, or a {@link ReopenedEvent}. */
    opened: LiqEthEvents.Located
    /** Where it stands after the events. */
    state: StakingSubmittalState
    /** The event that ended it: a finalize, the next round's {@link ReopenedEvent}, or an {@link ExpiredEvent}. */
    ended?: LiqEthEvents.Located
    /** Its reports, in the order submitted. */
    reports: PlayedReport[]
    /** The resolve calls made while it was open. */
    resolves: PlayedResolve[]
    /** Its {@link AppliedEvent}, when finalized on YieldOracleV3. */
    applied?: LiqEthEvents.Located
    /** Its last {@link ResumedEvent}. */
    resumed?: LiqEthEvents.Located
    /** The slash pot its winner took, in wei, when finalized; absent on {@link FirstOracleVersion}, which has none. */
    pot?: bigint
  }

  /** What the open round's view adds, read at the pinned block. */
  export interface OpenRead {
    /** The oracle's version, whose resolve and reopen rules the round follows. */
    version: number
    /** Each window's last second, in seconds, pause credit included (YieldOracleV3). */
    windowEnds?: Record<StakingSubmittalWindow, bigint>
    /** When the oracle was paused, in seconds; 0 when it is not (YieldOracleV3). */
    pausedAt?: bigint
    /** How long after its resolution window it may be expired, in seconds (YieldOracleV3). */
    expiryGrace?: bigint
    /** Each report's submitter (lower case) → whether its stored report owes a reveal (V2's never does). */
    revealRequired: Map<string, boolean>
  }

  /** What the view is built from. */
  export interface Inputs {
    /** The oracle's address. */
    oracle: string
    /** The time the round was chosen by. */
    at: Date
    /** The pinned block's time. */
    blockTime: Date
    /** How many rounds the oracle played up to the pinned block. */
    rounds: number
    /** The chosen round; absent when the oracle had none by {@link at}. */
    round?: Played
    /** The time of each block the round's events were emitted in. */
    blockTimes: Map<number, Date>
    /** The sender and decoded call of each submit, disprove and resolve transaction of the round that could be read. */
    calls: Map<string, ChainInspectorEVM.SentCall>
    /** The beacon chain's clock, as StakingModule records it. */
    time: BeaconTime
    /** Each window's length, in seconds. */
    windowSeconds: Record<StakingSubmittalWindow, number>
    /** The bond a report locks, in wei. */
    bond?: bigint
    /** The open round's extra reads, when the chosen round is open. */
    open?: OpenRead
    /** Names addresses. */
    addressBook: AddressBook
  }

  /** The oracle's open round, as its `curMeta` view tells it at the block read. */
  export interface CurrentRound {
    /** The round's target, in seconds. */
    target: bigint
    /** The oracle's number for the round; 0 when no round is open. */
    number: bigint
  }

  /** What can still become of an open round, by its oracle's rules; each time in seconds. */
  interface Standing {
    /** The first second a resolve can finalize it. */
    resolvableFrom?: bigint
    /** Why no resolve can finalize it. */
    reopenReason?: StakingReopenReason
    /** The first second a new report can reopen it. */
    reopenableFrom?: bigint
  }

  /** The playback's state while it walks the events. */
  interface Playback {
    /** Every round so far. */
    rounds: Played[]
    /** The open round. */
    open?: Played
    /** The rounds since the last finalized one, whose bonds are settled by number. */
    sequence: Played[]
    /** The number the next round opened without a reopen takes. */
    next: bigint
    /** The number an event gave the first round while it was open, when one did. */
    anchor?: bigint
    /** Whether an event showed that the oracle has a slash pot, as every version but {@link FirstOracleVersion} does: a bond slashed, or an {@link AppliedEvent}. */
    hasPot: boolean
  }

  /**
   * The oracle's rounds, from its events: each opened by a first report or a
   * reopen, each report followed through reveal, disproof and the settling of
   * its bond, each transaction that settles bonds outside a submit, disprove,
   * reopen or expiry counted as a resolve call of the round open then. So is
   * the transaction of a YieldOracleV1 reopen, which settles none: there only a
   * resolve reopens a round, while a later version's reopen is a submit's.
   *
   * Every round after the first takes the number its events give it: a
   * reopen's `newRound`, 1 after a finalize, an expiry's `nextRound`. The
   * events may begin after the oracle's first round (a profile's deploy block
   * later than the oracle's first report), so the first round is numbered by
   * the first event that names it while it is open — a reopen, an expiry,
   * `YieldApplied`, `YieldRoundResumed` or a disprove's `BondSlashed` — else by
   * `current` when it is still open, else as round 1; the events are then
   * played with that number, so every bond settled by round number finds its
   * report.
   *
   * A reopen keeps its round's target; YieldOracleV1's `WindowReopened` does
   * not name it, so the reopened round takes the target of the round it
   * closed, else that of its first report, else `current`'s while it is open.
   *
   * @param events - The deployment's events, in chain order.
   * @param oracle - The oracle's address.
   * @param current - The oracle's open round at the block read, when known.
   * @returns The rounds, in the order played.
   */
  export function play(events: LiqEthEvents.Located[], oracle: string, current?: CurrentRound): Played[] {
    const fromOracle = events.filter(event => sameAddress(event.emitter.address, oracle)),
      counted = playFrom(fromOracle, FirstRound),
      { rounds, anchor = currentNumberOf(counted.rounds, current) } = counted,
      [first] = rounds,
      renumbered = first == null || anchor == null || anchor === first.number ? rounds : playFrom(fromOracle, anchor).rounds
    if (renumbered !== rounds) log.debug(`[explorer] the oracle numbers the first round of its events ${anchor}; counted from ${FirstRound}, they were played again`)
    renumbered
      .filter(round => round.target == null && round.state === StakingSubmittalState.open && current != null)
      .forEach(round => {
        round.target = current.target
      })
    return renumbered
  }

  /**
   * The oracle's open round from its `curMeta` view.
   *
   * @param openMeta - The view's value.
   * @returns The round's target and number; `undefined` when the view gave neither.
   */
  export function currentOf(openMeta: StateEntry): CurrentRound {
    const meta = openMeta?.value,
      target = DecodedValue.toBigInt(LiqEthDiscovery.member(meta, LiqEthYieldRounds.TargetMember)),
      number = DecodedValue.toBigInt(LiqEthDiscovery.member(meta, OpenRoundNumberMember))
    return target == null || number == null ? undefined : { target, number }
  }

  /**
   * The round open at `at`, else the last to end before it: the last round
   * that started before `at` (rounds never overlap, so it either still ran at
   * `at` or ended before it while the next started after). Its start is the
   * time of its opening block, read by binary search.
   *
   * @param played - The rounds, in the order played.
   * @param at - The time.
   * @param timeOf - Reads a block's time.
   * @returns The round; `undefined` when none started before `at`.
   */
  export async function select(played: Played[], at: Date, timeOf: (block: number) => Promise<Date>): Promise<Played> {
    const before = await countStartedBefore(played, at, timeOf, 0, played.length)
    return before === 0 ? undefined : played[before - 1]
  }

  /**
   * Read what the view is built from.
   *
   * @param reader - Reads the deployment at its pinned block.
   * @param inspector - Reads blocks and transactions.
   * @param events - The deployment's events.
   * @param addressBook - Names addresses.
   * @param at - The time to choose the round by.
   * @param blockTime - The pinned block's time.
   * @returns The inputs.
   * @throws When the deployment has no yield oracle.
   */
  export async function read(
    reader: LiqEthReader,
    inspector: ChainInspectorEVM,
    events: LiqEthEvents.Located[],
    addressBook: AddressBook,
    at: Date,
    blockTime: Date
  ): Promise<Inputs> {
    const { deployment, concurrency } = reader,
      oracle = deployment.assert(LiqEthContract.YieldOracle).registered.address,
      played = play(events, oracle, currentOf(await reader.call(LiqEthContract.YieldOracle, LiqEthYieldRounds.OpenRoundView))),
      blockTimes = new Map<number, Promise<Date>>(),
      timeOf = (block: number): Promise<Date> => {
        if (!blockTimes.has(block)) blockTimes.set(block, readBlockTime(inspector, block))
        return blockTimes.get(block)
      },
      round = await select(played, at, timeOf),
      windowSeconds = Object.fromEntries(
        await mapConcurrent([...StakingSubmittal.WindowOrder], concurrency, async window => [
          window,
          Number(StateEntry.bigintOf(await reader.call(LiqEthContract.YieldOracle, WindowViews[window])) ?? 0n)
        ])
      ) as Record<StakingSubmittalWindow, number>,
      bond = StateEntry.bigintOf(await reader.call(LiqEthContract.YieldOracle, BondView)),
      time = await LiqEthRounds.readClock(reader),
      roundBlocks = round == null ? [] : uniq(eventsOf(round).map(event => event.block)),
      times = new Map(await mapConcurrent(roundBlocks, concurrency, async block => [block, await timeOf(block)] as const)),
      calls = round == null ? new Map<string, ChainInspectorEVM.SentCall>() : await readCalls(inspector, round, concurrency),
      open = round?.state === StakingSubmittalState.open ? await readOpen(reader, round) : undefined
    return {
      oracle,
      at,
      blockTime,
      rounds: played.length,
      ...(round != null && { round }),
      blockTimes: times,
      calls,
      time,
      windowSeconds,
      ...(bond != null && { bond }),
      ...(open != null && { open }),
      addressBook
    }
  }

  /**
   * The view.
   *
   * @param inputs - What was read.
   * @returns The view, without where it was read.
   */
  export function build(inputs: Inputs): Omit<StakingSubmittal, keyof StakingChainSource> {
    const { at, oracle, windowSeconds, bond, rounds, round, addressBook } = inputs
    return {
      at,
      oracle: addressBook.reference(ChainKind.EVM, oracle),
      windowSeconds,
      ...(bond != null && { bond: unitUtils.ether(bond) }),
      rounds,
      ...(round != null && { round: roundOf(inputs, round) })
    }
  }

  /**
   * A round's windows: the challenge window from its start through the
   * window's length (plus the pause credit), then the reveal and resolution
   * windows, each opening the second after the one before it closes.
   *
   * @param startSeconds - The round's start, in seconds.
   * @param pausedSeconds - The pause credit, in seconds.
   * @param windowSeconds - Each window's length.
   * @returns Each window's last second, in seconds.
   */
  export function windowEnds(
    startSeconds: bigint,
    pausedSeconds: bigint,
    windowSeconds: Record<StakingSubmittalWindow, number>
  ): Record<StakingSubmittalWindow, bigint> {
    const challenge = startSeconds + pausedSeconds + BigInt(windowSeconds[StakingSubmittalWindow.challenge]),
      reveal = challenge + BigInt(windowSeconds[StakingSubmittalWindow.reveal])
    return {
      [StakingSubmittalWindow.challenge]: challenge,
      [StakingSubmittalWindow.reveal]: reveal,
      [StakingSubmittalWindow.resolution]: reveal + BigInt(windowSeconds[StakingSubmittalWindow.resolution])
    }
  }

  /**
   * The window a time falls in.
   *
   * @param ends - Each window's last second.
   * @param seconds - The time, in seconds.
   * @returns The window; `undefined` once the resolution window has ended.
   */
  export function windowAt(ends: Record<StakingSubmittalWindow, bigint>, seconds: bigint): StakingSubmittalWindow {
    return StakingSubmittal.WindowOrder.find(window => seconds <= ends[window])
  }

  /** Play the oracle's events, numbering a first round opened by a report `firstNumber`. */
  function playFrom(events: LiqEthEvents.Located[], firstNumber: bigint): Playback {
    const byTransaction = groupBy(events, event => event.transactionHash),
      playback: Playback = { rounds: [], sequence: [], next: firstNumber, hasPot: false }
    uniq(events.map(event => event.transactionHash)).forEach(transaction => playTransaction(playback, byTransaction[transaction]))
    return playback
  }

  /** The number `current` gives the first round, when it is the only round and still open for the same target. */
  function currentNumberOf(rounds: Played[], current: CurrentRound): bigint {
    const [only] = rounds
    return rounds.length === 1 &&
      only.state === StakingSubmittalState.open &&
      current != null &&
      only.target != null &&
      current.target === only.target &&
      current.number >= FirstRound
      ? current.number
      : undefined
  }

  /** Record `number` as the first round's, when the first round is the open one and nothing named it before. */
  function anchorFirst(playback: Playback, number: bigint): void {
    if (playback.open != null && playback.open === playback.rounds[0]) playback.anchor ??= number
  }

  /** One transaction's oracle events, played in order. */
  function playTransaction(playback: Playback, events: LiqEthEvents.Located[]): void {
    const names = events.map(event => event.name),
      settles =
        names.some(name => SettleEvents.includes(name) || name === LiqEthYieldRounds.FinalizedEvent) &&
        !names.some(name => NonResolveEvents.includes(name))
    if (playback.open != null && (settles || events.some(isResolveReopen))) {
      const [first] = events
      playback.open.resolves.push({ transaction: first.transactionHash, block: first.block, events })
    }
    events.forEach(event => playEvent(playback, event, events))
  }

  /** Whether an event is the first version's reopen, which names no target and only a resolve call makes; a later version's comes with the submit that made it. */
  function isResolveReopen(event: LiqEthEvents.Located): boolean {
    return event.name === ReopenedEvent && uintOf(event, NewTargetMember) == null
  }

  /** One event, played. */
  function playEvent(playback: Playback, event: LiqEthEvents.Located, transaction: LiqEthEvents.Located[]): void {
    const { open } = playback
    match(event.name)
      .with(ReopenedEvent, () => {
        const newRound = uintOf(event, NewRoundMember)
        anchorFirst(playback, newRound - ReopenIncrement)
        if (open != null) close(playback, open, StakingSubmittalState.reopened, event)
        openRound(playback, newRound, uintOf(event, NewTargetMember) ?? open?.target, event)
      })
      .with(LiqEthYieldRounds.SubmittedEvent, () => {
        const target = uintOf(event, LiqEthYieldRounds.TargetMember),
          round = open ?? openRound(playback, playback.next, target, event),
          submitter = addressOf(event, LiqEthYieldRounds.ProposerMember),
          locked = transaction.find(candidate => candidate.name === BondLockedEvent && sameAddress(addressOf(candidate, UserMember), submitter))
        round.target ??= target
        round.reports.push({ submitter, submitted: event, ...(locked != null && { locked }) })
      })
      .with(LiqEthRounds.RevealedEvent, () =>
        withReport(open, addressOf(event, LiqEthYieldRounds.ProposerMember), report => {
          report.revealed = event
        })
      )
      .with(LiqEthRounds.DisprovedEvent, () =>
        withReport(open, addressOf(event, LiqEthRounds.SubmitterMember), report => {
          report.disproved = event
        })
      )
      .with(BondSlashedEvent, () => {
        const number = uintOf(event, RoundMember),
          disprove = transaction.some(candidate => candidate.name === LiqEthRounds.DisprovedEvent)
        playback.hasPot = true
        if (disprove) anchorFirst(playback, number)
        const round = disprove ? open : playback.sequence.findLast(candidate => candidate.number === number)
        withReport(round, addressOf(event, LiqEthRounds.SubmitterMember), report => {
          report.settled = event
        })
      })
      .with(BondUnlockedEvent, () => {
        const owner = addressOf(event, LoserMember),
          report = playback.sequence
            .flatMap(round => round.reports)
            .find(candidate => candidate.settled == null && sameAddress(candidate.submitter, owner))
        if (report != null) report.settled = event
      })
      .with(AppliedEvent, () => {
        playback.hasPot = true
        anchorFirst(playback, uintOf(event, RoundMember))
        if (open != null) open.applied = event
      })
      .with(ResumedEvent, () => {
        anchorFirst(playback, uintOf(event, RoundMember))
        if (open != null && uintOf(event, RoundMember) === open.number) open.resumed = event
      })
      .with(LiqEthYieldRounds.FinalizedEvent, () => {
        if (open != null) {
          open.pot = potOf(playback, event, transaction)
          close(playback, open, StakingSubmittalState.finalized, event)
        }
        playback.sequence = []
        playback.next = FirstRound
      })
      .with(ExpiredEvent, () => {
        anchorFirst(playback, uintOf(event, RoundMember))
        if (open != null) close(playback, open, StakingSubmittalState.expired, event)
        playback.next = uintOf(event, NextRoundMember)
      })
      .otherwise(() => undefined)
  }

  /**
   * The slash pot a finalize paid its winner, in wei. {@link FirstOracleVersion}
   * has none: its reward is the sum of the bonds it unlocked, the winner's own
   * included. A later version's reward can equal that sum too, but only once a
   * bond was slashed into its pot.
   */
  function potOf({ hasPot }: Playback, finalized: LiqEthEvents.Located, transaction: LiqEthEvents.Located[]): bigint {
    const reward = uintOf(finalized, RewardMember),
      unlocked = transaction
        .filter(event => event.name === BondUnlockedEvent)
        .reduce((total, event) => total + (uintOf(event, AmountMember) ?? 0n), 0n)
    return !hasPot && reward > 0n && reward === unlocked ? undefined : reward
  }

  /** Open a round. */
  function openRound(playback: Playback, number: bigint, target: bigint, opened: LiqEthEvents.Located): Played {
    const round: Played = { number, target, opened, state: StakingSubmittalState.open, reports: [], resolves: [] }
    playback.rounds.push(round)
    playback.sequence.push(round)
    playback.open = round
    return round
  }

  /** Close the open round. */
  function close(playback: Playback, round: Played, state: StakingSubmittalState, ended: LiqEthEvents.Located): void {
    round.state = state
    round.ended = ended
    playback.open = undefined
  }

  /** Apply `change` to a round's report by `submitter`, when both exist. */
  function withReport(round: Played, submitter: string, change: (report: PlayedReport) => void): void {
    const report = round?.reports.find(candidate => sameAddress(candidate.submitter, submitter))
    if (report != null) change(report)
  }

  /** How many of `played[low…high)` started before `at`, given that every earlier one did. */
  async function countStartedBefore(
    played: Played[],
    at: Date,
    timeOf: (block: number) => Promise<Date>,
    low: number,
    high: number
  ): Promise<number> {
    if (low >= high) return low
    const middle = Math.floor((low + high) / 2),
      started = await timeOf(played[middle].opened.block)
    return started.getTime() < at.getTime()
      ? countStartedBefore(played, at, timeOf, middle + 1, high)
      : countStartedBefore(played, at, timeOf, low, middle)
  }

  /** Every event of a round, its bonds' settling included. */
  function eventsOf(round: Played): LiqEthEvents.Located[] {
    return [
      round.opened,
      ...(round.ended != null ? [round.ended] : []),
      ...round.reports.flatMap(report => [report.submitted, report.revealed, report.disproved, report.settled].filter(event => event != null)),
      ...round.resolves.flatMap(resolve => resolve.events)
    ]
  }

  /** A block's time. */
  async function readBlockTime(inspector: ChainInspectorEVM, block: number): Promise<Date> {
    const read = await inspector.provider.getBlock(block)
    if (read == null) throw new Error(`the node has no block ${block}`)
    return BeaconTime.toDate(BigInt(read.timestamp))
  }

  /** The sender and call of each submit, disprove and resolve transaction of a round; one that cannot be read is logged and left out. */
  async function readCalls(inspector: ChainInspectorEVM, round: Played, concurrency: number): Promise<Map<string, ChainInspectorEVM.SentCall>> {
    const transactions = uniq([
        ...round.reports.flatMap(report => [report.submitted, report.disproved].filter(event => event != null).map(event => event.transactionHash)),
        ...round.resolves.map(resolve => resolve.transaction)
      ]),
      read = await mapConcurrent(transactions, concurrency, async transaction => {
        try {
          return [transaction, await inspector.sentCall(transaction)] as const
        } catch (error) {
          log.warn(`[explorer] transaction ${transaction} of round ${round.number} could not be read: ${(error as Error).message}`)
          return undefined
        }
      })
    return new Map(read.filter(entry => entry != null))
  }

  /** The open round's extra reads. */
  async function readOpen(reader: LiqEthReader, round: Played): Promise<OpenRead> {
    const ends = (await reader.call(LiqEthContract.YieldOracle, WindowEndsView))?.value,
      endSeconds = StakingSubmittal.WindowOrder.map(window => DecodedValue.toBigInt(LiqEthDiscovery.member(ends, WindowEndsMembers[window]))),
      pausedAt = StateEntry.bigintOf(await reader.call(LiqEthContract.YieldOracle, PausedAtView)),
      expiryGrace = StateEntry.bigintOf(await reader.call(LiqEthContract.YieldOracle, ExpiryGraceView)),
      stored = await reader.callEach(
        LiqEthContract.YieldOracle,
        SubmissionView,
        round.reports.map(report => [round.number, report.submitter])
      ),
      revealRequired = new Map(
        round.reports
          .map((report, position) => [report.submitter.toLowerCase(), stored[position]?.value] as const)
          .filter(([, value]) => LiqEthDiscovery.isRecord(value))
          .map(([submitter, value]) => [submitter, LiqEthDiscovery.member(value, RevealRequiredMember) === true] as const)
      )
    return {
      version: reader.deployment.assert(LiqEthContract.YieldOracle).version,
      ...(endSeconds.every(end => end != null) && {
        windowEnds: Object.fromEntries(StakingSubmittal.WindowOrder.map((window, position) => [window, endSeconds[position]])) as Record<
          StakingSubmittalWindow,
          bigint
        >
      }),
      ...(pausedAt != null && { pausedAt }),
      ...(expiryGrace != null && { expiryGrace }),
      revealRequired
    }
  }

  /** One round of the view. */
  function roundOf(inputs: Inputs, round: Played): StakingSubmittal.Round {
    const { blockTimes, time, windowSeconds, open } = inputs,
      start = blockTimes.get(round.opened.block),
      pausedSeconds = round.resumed != null ? (DecodedValue.toBigInt(DecodedEvent.argument(round.resumed, RoundPausedMember)) ?? 0n) : 0n,
      ends = open?.windowEnds ?? windowEnds(BeaconTime.toSeconds(start), pausedSeconds, windowSeconds),
      contested = round.reports.length > 1,
      reports = round.reports.map(report => reportOf(inputs, round, report, contested)),
      base: StakingSubmittal.Round = {
        number: round.number,
        target: BeaconTime.toDate(round.target),
        slot: time.slotAt(BeaconTime.toDate(round.target)),
        state: round.state,
        start,
        startTransaction: round.opened.transactionHash,
        ...(round.ended != null && { end: blockTimes.get(round.ended.block), endTransaction: round.ended.transactionHash }),
        pausedSeconds: Number(pausedSeconds),
        windows: windowsOf(start, ends),
        contested,
        reports,
        resolves: round.resolves.map(resolve => resolveOf(inputs, resolve))
      }
    return match(round.state)
      .with(StakingSubmittalState.finalized, () => ({ ...base, ...finalizedOf(inputs, round) }))
      .with(StakingSubmittalState.reopened, () => ({ ...base, reopenReason: reopenReasonOf(reports) }))
      .with(StakingSubmittalState.open, () => ({
        ...base,
        ...openOf(inputs, ends, contested || reports.some(report => report.revealOwed === true), reports)
      }))
      .with(StakingSubmittalState.expired, () => base)
      .exhaustive()
  }

  /** A round's windows, from its start and each window's last second; one the oracle does not have (it would end before it opens) is left out. */
  function windowsOf(start: Date, ends: Record<StakingSubmittalWindow, bigint>): StakingSubmittal.Window[] {
    return StakingSubmittal.WindowOrder.map((window, position) => ({
      window,
      from: position === 0 ? start : BeaconTime.toDate(ends[StakingSubmittal.WindowOrder[position - 1]] + 1n),
      to: BeaconTime.toDate(ends[window])
    })).filter(({ from, to }) => from.getTime() <= to.getTime())
  }

  /** One report of the view. */
  function reportOf(inputs: Inputs, round: Played, report: PlayedReport, contested: boolean): StakingSubmittal.Report {
    const { blockTimes, calls, addressBook, open } = inputs,
      call = calls.get(report.submitted.transactionHash)?.call,
      argument = (name: string): DecodedValue => argumentOf(call?.arguments, name),
      gain = DecodedValue.toBigInt(argument(GainArgument)),
      loss = DecodedValue.toBigInt(argument(LossArgument)),
      activations = DecodedValue.toBigInt(argument(ActivationsArgument)),
      reported = DecodedValue.toBigInt(argument(YieldArgument)),
      root = argument(LiqEthYieldRounds.RootArgument),
      revealOwed = revealOwedOf(round, report, contested, open)
    return {
      submitter: addressBook.reference(ChainKind.EVM, report.submitter),
      time: blockTimes.get(report.submitted.block),
      transaction: report.submitted.transactionHash,
      ...(root != null && { root: String(root).toLowerCase() }),
      ...(gain != null && { gain: unitUtils.etherFromGwei(gain) }),
      ...(loss != null && { loss: unitUtils.etherFromGwei(loss) }),
      ...(activations != null && { activations }),
      ...(reported != null && { yield: unitUtils.etherFromGwei(reported) }),
      ...(revealOwed != null && { revealOwed }),
      ...(report.revealed != null && { reveal: stepOf(inputs, report.revealed) }),
      ...(report.disproved != null && { disproof: disproofOf(inputs, report.disproved) }),
      bond: bondOf(inputs, report)
    }
  }

  /**
   * Whether a report owes a reveal: every report of a contested round does; a
   * lone report of the open round as its stored record says; a lone report
   * finalized unrevealed did not; otherwise unknown.
   */
  function revealOwedOf(round: Played, report: PlayedReport, contested: boolean, open: OpenRead): boolean {
    if (contested) return true
    const stored = open?.revealRequired.get(report.submitter.toLowerCase())
    if (round.state === StakingSubmittalState.open) return stored
    return round.state === StakingSubmittalState.finalized && report.revealed == null ? false : undefined
  }

  /** A report's disproof. */
  function disproofOf(inputs: Inputs, disproved: LiqEthEvents.Located): StakingSubmittal.Disproof {
    const sent = inputs.calls.get(disproved.transactionHash),
      validator = DecodedValue.toBigInt(argumentOf(sent?.call.arguments, ValidatorArgument)),
      claimed = DecodedValue.toBigInt(argumentOf(sent?.call.arguments, ClaimedArgument))
    return {
      ...stepOf(inputs, disproved),
      ...(sent != null && { challenger: inputs.addressBook.reference(ChainKind.EVM, sent.sender) }),
      ...(validator != null && { validator }),
      ...(claimed != null && { claimed: unitUtils.etherFromGwei(claimed) })
    }
  }

  /** What became of a report's bond. */
  function bondOf(inputs: Inputs, report: PlayedReport): StakingSubmittal.Bond {
    const { settled, locked } = report,
      amountOf = (event: LiqEthEvents.Located) => DecodedValue.toBigInt(DecodedEvent.argument(event, AmountMember)),
      amount = settled != null ? amountOf(settled) : locked != null ? amountOf(locked) : undefined,
      state = settled != null ? settlementOf(settled) : StakingBondState.locked
    return {
      state,
      ...(amount != null && { amount: unitUtils.ether(amount) }),
      ...(settled != null && { settled: stepOf(inputs, settled) }),
      ...(state === StakingBondState.awarded && {
        recipient: inputs.addressBook.reference(ChainKind.EVM, addressOf(settled, LiqEthYieldRounds.WinnerMember))
      })
    }
  }

  /** What one of {@link SettleEvents} did with a bond: slashed it, or unlocked it to its submitter or to the winner. */
  function settlementOf(settled: LiqEthEvents.Located): StakingBondState {
    return match(settled.name)
      .with(BondSlashedEvent, () => StakingBondState.slashed)
      .otherwise(() =>
        sameAddress(addressOf(settled, LoserMember), addressOf(settled, LiqEthYieldRounds.WinnerMember))
          ? StakingBondState.returned
          : StakingBondState.awarded
      )
  }

  /** One resolve call of the view. */
  function resolveOf(inputs: Inputs, resolve: PlayedResolve): StakingSubmittal.Resolve {
    const sent = inputs.calls.get(resolve.transaction),
      {
        [StakingBondState.returned]: returned = 0,
        [StakingBondState.slashed]: slashed = 0,
        [StakingBondState.awarded]: awarded = 0
      } = countBy(
        resolve.events.filter(event => SettleEvents.includes(event.name)),
        settlementOf
      )
    return {
      time: inputs.blockTimes.get(resolve.block),
      transaction: resolve.transaction,
      ...(sent != null && { sender: inputs.addressBook.reference(ChainKind.EVM, sent.sender) }),
      finalized: resolve.events.some(event => event.name === LiqEthYieldRounds.FinalizedEvent),
      returned,
      slashed,
      awarded
    }
  }

  /** A finalized round's winner, the pot it took, and the yield its report gave. */
  function finalizedOf(inputs: Inputs, round: Played): Partial<StakingSubmittal.Round> {
    const { ended: finalized, pot } = round,
      fromSums =
        round.applied != null
          ? (DecodedValue.toBigInt(DecodedEvent.argument(round.applied, LiqEthRounds.GainMember)) ?? 0n) -
            (DecodedValue.toBigInt(DecodedEvent.argument(round.applied, LiqEthRounds.LossMember)) ?? 0n)
          : undefined,
      reportedGwei = round.applied == null ? DecodedValue.toBigInt(DecodedEvent.argument(finalized, LiqEthRounds.YieldDeltaMember)) : undefined,
      roundYield = fromSums ?? (reportedGwei != null ? reportedGwei * unitUtils.WeiPerGwei : undefined)
    return {
      winner: inputs.addressBook.reference(ChainKind.EVM, addressOf(finalized, LiqEthYieldRounds.WinnerMember)),
      ...(pot != null && { reward: unitUtils.ether(pot) }),
      ...(roundYield != null && { yield: unitUtils.ether(roundYield) })
    }
  }

  /** Why a round without exactly one valid report was reopened, or cannot be finalized: none of its reports was valid, or more than one. */
  function reopenReasonOf(reports: StakingSubmittal.Report[]): StakingReopenReason {
    return validCountOf(reports) === 0 ? StakingReopenReason.noValidReport : StakingReopenReason.severalValidReports
  }

  /** How many reports are valid: revealed and not disproved. */
  function validCountOf(reports: StakingSubmittal.Report[]): number {
    return reports.filter(report => report.reveal != null && report.disproof == null).length
  }

  /** What can still become of an open round at `seconds`, by the rules of its oracle's version. */
  function standingOf(
    version: number,
    ends: Record<StakingSubmittalWindow, bigint>,
    seconds: bigint,
    revealOwed: boolean,
    reports: StakingSubmittal.Report[]
  ): Standing {
    return match(version)
      .with(FirstOracleVersion, () => standingOfV1(ends, seconds, reports))
      .otherwise(() => standingOfV2(ends, seconds, revealOwed, reports))
  }

  /**
   * The first version's rules. A resolve finalizes a lone report from the
   * challenge window's last second, revealed, disproved or not, and a contested
   * round from the resolution window's last second with exactly one valid
   * report. No report is taken after the challenge window, so a round is dead
   * once it is over without a report, once the resolution window is over with
   * no valid report or several, and as soon as every competing report is
   * disproved; none of them waits for a new report.
   */
  function standingOfV1(ends: Record<StakingSubmittalWindow, bigint>, seconds: bigint, reports: StakingSubmittal.Report[]): Standing {
    const valid = validCountOf(reports),
      empty = reports.length === 0,
      decisive = reports.length > 1 ? ends[StakingSubmittalWindow.resolution] : ends[StakingSubmittalWindow.challenge],
      finalizable = reports.length === 1 || valid === 1,
      allDisproved = !empty && reports.every(report => report.disproof != null)
    if (!finalizable && (seconds > decisive || allDisproved)) return { reopenReason: reopenReasonOf(reports) }
    return empty ? {} : { resolvableFrom: decisive }
  }

  /**
   * The rules since YieldOracleV2. A resolve finalizes a round that owes
   * reveals after its resolution window with exactly one valid report, and an
   * uncontested lone report after its challenge window while it is not
   * disproved. A new report for the target reopens a round with no valid report
   * once the reveal window is over, or with several once the resolution window
   * is; a round whose last valid report is disproved after that only from the
   * disproof on.
   */
  function standingOfV2(
    ends: Record<StakingSubmittalWindow, bigint>,
    seconds: bigint,
    revealOwed: boolean,
    reports: StakingSubmittal.Report[]
  ): Standing {
    const valid = validCountOf(reports),
      reopenable = (seconds > ends[StakingSubmittalWindow.reveal] && valid === 0) || (seconds > ends[StakingSubmittalWindow.resolution] && valid > 1),
      soloResolvable = !revealOwed && reports.some(report => report.disproof == null)
    if (reopenable && !soloResolvable) {
      const reopenReason = reopenReasonOf(reports),
        disproofs = reports.filter(report => report.disproof != null).map(report => BeaconTime.toSeconds(report.disproof.time))
      return { reopenReason, reopenableFrom: max([ends[ReopenAfter[reopenReason]] + 1n, ...disproofs]) }
    }
    return reports.length === 0
      ? {}
      : { resolvableFrom: (revealOwed ? ends[StakingSubmittalWindow.resolution] : ends[StakingSubmittalWindow.challenge]) + 1n }
  }

  /**
   * An open round's window now; when a resolve can finalize it, or why none
   * can and when a new report can reopen it; when it may be expired; and the
   * pause.
   */
  function openOf(
    inputs: Inputs,
    ends: Record<StakingSubmittalWindow, bigint>,
    revealOwed: boolean,
    reports: StakingSubmittal.Report[]
  ): Partial<StakingSubmittal.Round> {
    const { open, blockTime } = inputs,
      seconds = BeaconTime.toSeconds(blockTime),
      window = windowAt(ends, seconds),
      { resolvableFrom, reopenReason, reopenableFrom } = standingOf(open?.version, ends, seconds, revealOwed, reports)
    return {
      ...(window != null && { window }),
      ...(resolvableFrom != null && { resolvableFrom: BeaconTime.toDate(resolvableFrom) }),
      ...(reopenReason != null && { reopenReason }),
      ...(reopenableFrom != null && { reopenableFrom: BeaconTime.toDate(reopenableFrom) }),
      ...(open?.expiryGrace != null && {
        expirableFrom: BeaconTime.toDate(ends[StakingSubmittalWindow.resolution] + open.expiryGrace + 1n)
      }),
      ...(open?.pausedAt != null && open.pausedAt > 0n && { pausedSince: BeaconTime.toDate(open.pausedAt) })
    }
  }

  /** When and in which transaction an event landed. */
  function stepOf(inputs: Inputs, event: LiqEthEvents.Located): StakingSubmittal.Step {
    return { time: inputs.blockTimes.get(event.block), transaction: event.transactionHash }
  }

  /** A named argument's value among a call's arguments. */
  function argumentOf(callArguments: DecodedArgument[], name: string): DecodedValue {
    return callArguments?.find(entry => entry.name === name)?.value
  }

  /** An event's unsigned-integer argument. */
  function uintOf(event: DecodedEvent, name: string): bigint {
    return DecodedValue.toBigInt(DecodedEvent.argument(event, name))
  }

  /** An event's address argument, checksummed. */
  function addressOf(event: DecodedEvent, name: string): string {
    return ethers.getAddress(String(DecodedEvent.argument(event, name)).toLowerCase())
  }

  /** Whether two addresses are the same, in any letter case. */
  function sameAddress(left: string, right: string): boolean {
    return left.toLowerCase() === right.toLowerCase()
  }
}
