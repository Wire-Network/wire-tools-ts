import Assert from "node:assert"

import { mapSeries, ProtocolTiming } from "@wireio/cluster-tool"
import { ChainKind } from "@wireio/opp-typescript-models"
import { getLogger } from "@wireio/shared"
import { ethers } from "ethers"
import { takeRight, uniq } from "lodash"

import type { BeaconBalanceStore } from "../../balances/index.js"
import { BeaconTime } from "../../clients/index.js"
import type { ChainInspectorEVM } from "../../inspectors/evm/index.js"
import type { AddressBook } from "../../interfaces/index.js"
import {
  DecodedEvent,
  DecodedValue,
  StakingEarningsBasis,
  StakingRoundState,
  StateEntry,
  type DecodedValueRecord,
  type StakingFlows,
  type StakingRound,
  type StakingSource,
  type StakingValidator
} from "../../model/index.js"
import { mapConcurrent, unitUtils } from "../../utils/index.js"
import type { StakingRoundsOptions } from "../StakingInspector.js"
import { LiqEthContract } from "./LiqEthContract.js"
import { LiqEthDiscovery } from "./LiqEthDiscovery.js"
import { LiqEthEvents } from "./LiqEthEvents.js"
import { LiqEthFlows } from "./LiqEthFlows.js"
import type { LiqEthReader } from "./LiqEthReader.js"
import { LiqEthYieldRounds } from "./LiqEthYieldRounds.js"

const log = getLogger(__filename)

/**
 * Ethereum's yield rounds of a liqETH pool: the oracle's submissions, the
 * winner, the yield each finalized round applied and how the holders' index
 * moved, from the oracle's and the token's events (YieldOracle V2 and V3), and
 * what each validator earned between two round targets, from the balances the
 * profile's store recorded at the targets, the top-ups and exits in between,
 * and — for a revealed round — the balances the winning report revealed.
 */
export namespace LiqEthRounds {
  /** How many rounds a view lists by default (the latest ones). */
  export const DefaultLast = 10
  /** StakingModule's record of the beacon chain's genesis time, in seconds. */
  export const GenesisTimeView = "GENESIS_TIME"
  /** StakingModule's record of a slot's length, in seconds. */
  export const SecondsPerSlotView = "SECONDS_PER_SLOT"
  /** StakingModule's record of an epoch's length, in slots. */
  export const SlotsPerEpochView = "SLOTS_PER_EPOCH"
  /** The StakingModule views of the beacon chain's clock, in {@link BeaconTime}'s constructor order. */
  export const ClockViews = [GenesisTimeView, SecondsPerSlotView, SlotsPerEpochView] as const
  /** StakingModule's exit record of a validator: its withdrawable epoch, whether withdrawn, its balance then. */
  export const ExitInfoFunction = "getExitInfo"
  /** {@link ExitInfoFunction}'s whether the withdrawal was proven (until then its balance is 0). */
  export const WithdrawnMember = "withdrawn"
  /** {@link ExitInfoFunction}'s balance at the withdrawable epoch, in gwei. */
  export const ExitBalanceMember = "balanceGweiAtWithdrawable"
  /** The oracle's event of a challenge proving a submission false. */
  export const DisprovedEvent = "YieldDisproved"
  /** {@link DisprovedEvent}'s argument naming the disproved submitter. */
  export const SubmitterMember = "submitter"
  /** The oracle's event of a reveal (V3 carries the balances; V2 only names the round). */
  export const RevealedEvent = "YieldRevealed"
  /** The oracle's function a reveal calls (V2's balances are read from its arguments). */
  export const RevealFunction = "yieldReveal"
  /** A reveal's balances at the previous target, in gwei. */
  export const PreviousBalancesMember = "prevBalances"
  /** A reveal's balances at the round's target, in gwei. */
  export const CurrentBalancesMember = "curBalances"
  /** A reveal's validator indexes. */
  export const IndexesMember = "indexes"
  /** Oracle V3's event of how a finalized round's sums were applied. */
  export const AppliedEvent = "YieldApplied"
  /** {@link AppliedEvent}'s gains, in wei. */
  export const GainMember = "gainWei"
  /** {@link AppliedEvent}'s losses, in wei. */
  export const LossMember = "lossWei"
  /** {@link LiqEthYieldRounds.FinalizedEvent}'s yield delta (V2 gwei, V3 wei; read only when nothing else names the yield). */
  export const YieldDeltaMember = "yieldDelta"
  /** The token's event of a rise of the holders' index. */
  export const IndexIncreasedEvent = "IndexIncreased"
  /** The token's event of a fall of the holders' index. */
  export const IndexDecreasedEvent = "IndexDecreased"
  /** The index events' new index. */
  export const NewIndexMember = "newIndex"
  /** {@link IndexIncreasedEvent}'s reward, in wei. */
  export const RewardMember = "tokenReward"
  /** {@link IndexDecreasedEvent}'s penalty, in wei. */
  export const PenaltyMember = "tokenPenalty"
  /** The start of the note on a validator whose earnings are unknown. */
  export const MissingBalance = "no balance recorded at"
  /** The note on a validator that left with a balance the pool has no proof of yet. */
  export const MissingExitBalance = "its balance when it left is not proven to the pool yet"
  /** The note's word for one slot. */
  export const SlotWord = "slot"
  /** The note's word for two slots. */
  export const SlotsWord = "slots"
  /** What joins the two slots. */
  export const SlotsJoiner = " and "
  /** A validator's balance when it is activated, in gwei. */
  export const DepositGwei = 32_000_000_000n

  /** A winning report's revealed balances. */
  export interface Reveal {
    /** The validator indexes, as decimal strings. */
    indexes: string[]
    /** Their balances at the previous target, in gwei. */
    previous: bigint[]
    /** Their balances at the round's target, in gwei. */
    current: bigint[]
  }

  /** Which rounds to list, and which of them with their earnings. */
  export interface Selection {
    /** The rounds to list: their targets, oldest first. */
    targets: bigint[]
    /** The rounds whose earnings to list. */
    earningsTargets: bigint[]
  }

  /** What the rounds are built from. */
  export interface Inputs extends Selection {
    /** The oracle's address. */
    oracle: string
    /** The token's address, when the deployment has one. */
    token?: string
    /** The deployment's events, in chain order. */
    events: LiqEthEvents.Located[]
    /** The time of each block an event the rounds use was emitted in. */
    blockTimes: Map<number, Date>
    /** The open round's target, when one is open. */
    openTarget?: bigint
    /** The beacon chain's clock, as StakingModule records it. */
    time: BeaconTime
    /** Every validator of the pool. */
    validators: StakingValidator[]
    /** Validator index → its balance at its withdrawable epoch, in gwei, for validators whose withdrawal was proven to the pool. */
    exitBalances: Map<string, bigint>
    /** Slot → the balances the store holds there (validator index → gwei), for every slot a listed round needs. */
    balances: Map<number, Map<string, bigint>>
    /** Round target → the winning report's revealed balances, for the rounds whose earnings are listed. */
    reveals: Map<bigint, Reveal>
    /** Names addresses. */
    addressBook: AddressBook
  }

  /**
   * Read what the rounds are built from.
   *
   * @param reader - Reads the deployment at its pinned block.
   * @param inspector - Reads blocks and transactions.
   * @param events - The deployment's events.
   * @param validators - Every validator of the pool.
   * @param store - The profile's recorded balances.
   * @param addressBook - Names addresses.
   * @param selection - Which rounds to list.
   * @returns The inputs.
   * @throws When the deployment has no yield oracle.
   */
  export async function read(
    reader: LiqEthReader,
    inspector: ChainInspectorEVM,
    events: LiqEthEvents.Located[],
    validators: StakingValidator[],
    store: BeaconBalanceStore,
    addressBook: AddressBook,
    selection: StakingRoundsOptions = {}
  ): Promise<Inputs> {
    const { deployment, concurrency } = reader,
      oracle = deployment.assert(LiqEthContract.YieldOracle).registered.address,
      token = deployment.has(LiqEthContract.LiqEthToken) ? deployment.assert(LiqEthContract.LiqEthToken).registered.address : undefined,
      staking = deployment.assert(LiqEthContract.StakingModule).registered.address,
      vault = deployment.has(LiqEthContract.WithdrawalVault) ? deployment.assert(LiqEthContract.WithdrawalVault).registered.address : undefined,
      { open: openTarget } = await LiqEthYieldRounds.readTargets(reader),
      finalizedTargets = targetsOf(LiqEthEvents.named(events, oracle, LiqEthYieldRounds.FinalizedEvent)),
      { targets, earningsTargets } = selectTargets(finalizedTargets, openTarget, selection),
      time = await readClock(reader),
      timed = [
        ...[LiqEthYieldRounds.SubmittedEvent, LiqEthYieldRounds.FinalizedEvent].flatMap(name => LiqEthEvents.named(events, oracle, name)),
        ...LiqEthEvents.named(events, staking, LiqEthFlows.TopUpEvent),
        ...(vault != null ? LiqEthEvents.named(events, vault, LiqEthFlows.ExitRequestedEvent) : [])
      ],
      blockTimes = new Map((await LiqEthEvents.withTimes(inspector.provider, timed, concurrency)).map(event => [event.block, event.time])),
      exiting = validators.filter(validator => validator.index != null && BeaconTime.isSet(validator.withdrawableEpoch)),
      exitInfos = await reader.callEach(
        LiqEthContract.StakingModule,
        ExitInfoFunction,
        exiting.map(validator => [validator.index])
      ),
      exitBalances = new Map(
        exiting
          .map((validator, position) => [String(validator.index), exitBalanceOf(exitInfos[position])] as const)
          .filter(([, gwei]) => gwei != null)
      ),
      slots = uniq(
        targets.flatMap(target => {
          const previous = previousTarget(finalizedTargets, target)
          return [time.slotAt(BeaconTime.toDate(target)), ...(previous != null ? [time.slotAt(BeaconTime.toDate(previous))] : [])]
        })
      ).map(Number),
      reveals = new Map(
        (await mapConcurrent(earningsTargets, concurrency, async target => [target, await readReveal(inspector, events, oracle, target)] as const)).filter(
          ([, reveal]) => reveal != null
        )
      )
    return {
      oracle,
      ...(token != null && { token }),
      events,
      blockTimes,
      ...(openTarget != null && { openTarget }),
      time,
      validators,
      exitBalances,
      balances: new Map(slots.map(slot => [slot, store.balancesAt(slot)])),
      reveals,
      targets,
      earningsTargets,
      addressBook
    }
  }

  /**
   * The beacon chain's clock as StakingModule records it ({@link GenesisTimeView},
   * {@link SecondsPerSlotView}, {@link SlotsPerEpochView}), so round targets map
   * to slots without a beacon node.
   *
   * @param reader - Reads the deployment at its pinned block.
   * @returns The clock.
   * @throws When the StakingModule does not record all three.
   */
  export async function readClock(reader: LiqEthReader): Promise<BeaconTime> {
    const [genesisTime, secondsPerSlot, slotsPerEpoch] = await mapSeries(ClockViews, async view =>
      StateEntry.bigintOf(await reader.call(LiqEthContract.StakingModule, view))
    )
    Assert.ok(
      genesisTime != null && secondsPerSlot != null && slotsPerEpoch != null,
      `the ${LiqEthContract.StakingModule} does not record the beacon chain's clock (${ClockViews.join(", ")})`
    )
    return new BeaconTime(genesisTime, secondsPerSlot, slotsPerEpoch)
  }

  /**
   * The rounds to list and those whose earnings to list: the latest
   * `last` finalized rounds, then the open one; the earnings of every listed
   * finalized round when asked, otherwise of the latest finalized one.
   *
   * @param finalizedTargets - Every finalized round's target, in the order finalized.
   * @param openTarget - The open round's target, if any.
   * @param selection - Which rounds.
   * @returns The listed targets (oldest first) and the earnings targets.
   */
  export function selectTargets(
    finalizedTargets: bigint[],
    openTarget: Inputs["openTarget"],
    selection: StakingRoundsOptions = {}
  ): Selection {
    const { last = DefaultLast, allEarnings = false } = selection,
      open = openTarget != null && !finalizedTargets.includes(openTarget) ? [openTarget] : [],
      finalized = takeRight(finalizedTargets, Math.max(0, last - open.length))
    return {
      targets: [...finalized, ...open],
      earningsTargets: allEarnings ? finalized : takeRight(finalized, 1)
    }
  }

  /**
   * The rounds.
   *
   * @param inputs - What was read.
   * @returns The listed rounds, oldest first, and how many were finalized.
   */
  export function build(inputs: Inputs): Omit<StakingRound.List, keyof StakingSource> {
    const finalizedTargets = targetsOf(LiqEthEvents.named(inputs.events, inputs.oracle, LiqEthYieldRounds.FinalizedEvent))
    return {
      rounds: inputs.targets.map(target => roundOf(inputs, target, previousTarget(finalizedTargets, target))),
      finalized: finalizedTargets.length
    }
  }

  /**
   * A winning report's revealed balances: V3's from its {@link RevealedEvent},
   * V2's from the arguments of the {@link RevealFunction} call that emitted it.
   *
   * @param inspector - Decodes a V2 reveal's call.
   * @param events - The deployment's events.
   * @param oracle - The oracle's address.
   * @param target - The round's target.
   * @returns The reveal; absent when the winner never revealed (a round without a challenge) or its call cannot be read.
   */
  export async function readReveal(
    inspector: ChainInspectorEVM,
    events: LiqEthEvents.Located[],
    oracle: string,
    target: bigint
  ): Promise<Reveal> {
    const winner = LiqEthDiscovery.eventRecords(LiqEthEvents.named(events, oracle, LiqEthYieldRounds.FinalizedEvent), LiqEthYieldRounds.FinalizedEvent).find(
        record => DecodedValue.toBigInt(record[LiqEthYieldRounds.TargetMember]) === target
      )?.[LiqEthYieldRounds.WinnerMember],
      revealed = LiqEthEvents.named(events, oracle, RevealedEvent).find(event => {
        const record = LiqEthDiscovery.eventRecords([event], RevealedEvent)[0]
        return (
          DecodedValue.toBigInt(record[LiqEthYieldRounds.TargetMember]) === target &&
          String(record[LiqEthYieldRounds.ProposerMember]).toLowerCase() === String(winner).toLowerCase()
        )
      })
    if (winner == null || revealed == null) return undefined
    const fromEvent = revealOf(LiqEthDiscovery.eventRecords([revealed], RevealedEvent)[0])
    if (fromEvent != null) return fromEvent
    try {
      const call = await inspector.transactionCall(revealed.transactionHash)
      return call.function === RevealFunction
        ? revealOf(Object.fromEntries(call.arguments.map(argument => [argument.name, argument.value])))
        : undefined
    } catch (error) {
      log.warn(`[explorer] round ${target}'s reveal ${revealed.transactionHash} could not be read: ${(error as Error).message}`)
      return undefined
    }
  }

  /**
   * What one validator earned between two round targets. The balance a
   * validator leaves with counts as withdrawn in the round its recorded balance
   * falls to nothing: from its withdrawable epoch it earns nothing more, but
   * the beacon chain pays it out only when its turn comes, which can be rounds
   * later.
   *
   * @param inputs - What was read.
   * @param validator - The validator (with its index).
   * @param target - The round's target.
   * @param previous - The previous round's target, if any.
   * @returns Its earnings.
   */
  export function earningsOf(inputs: Inputs, validator: StakingValidator, target: bigint, previous: bigint): StakingRound.Earnings {
    const index = String(validator.index),
      { time } = inputs,
      afterSlot = slotOf(inputs, target),
      previousSlot = previous != null ? slotOf(inputs, previous) : undefined,
      withinRound = (when: Date): boolean => inSeconds(when) <= target && (previous == null || inSeconds(when) > previous),
      exitGwei = inputs.exitBalances.get(index),
      afterGwei = inputs.balances.get(afterSlot)?.get(index) ?? (withdrawableBy(inputs, validator, target) && exitGwei != null ? 0n : undefined),
      recordedBefore = previousSlot != null ? inputs.balances.get(previousSlot)?.get(index) : undefined,
      activatedWithin = !BeaconTime.isSet(validator.activationEpoch) || previous == null || inSeconds(time.epochTime(validator.activationEpoch)) > previous,
      [beforeGwei, basis] =
        recordedBefore != null
          ? [recordedBefore, StakingEarningsBasis.recorded]
          : activatedWithin
            ? [DepositGwei, StakingEarningsBasis.deposit]
            : [undefined, undefined],
      left = withdrawableBy(inputs, validator, target) && afterGwei === 0n && beforeGwei !== 0n,
      pubkey = validator.pubkey.toLowerCase(),
      ofValidator = (event: DecodedEvent): boolean => String(DecodedEvent.argument(event, LiqEthFlows.PubkeyMember)).toLowerCase() === pubkey,
      timedWithin = (event: LiqEthEvents.Located): boolean => withinRound(inputs.blockTimes.get(event.block)),
      amountOf = (event: DecodedEvent): bigint => DecodedValue.toBigInt(DecodedEvent.argument(event, LiqEthFlows.AmountMember)) ?? 0n,
      topUps = inputs.events
        .filter(event => event.name === LiqEthFlows.TopUpEvent && inputs.blockTimes.has(event.block))
        .filter(event => ofValidator(event) && timedWithin(event))
        .reduce((sum, event) => sum + amountOf(event), 0n),
      partialExits = inputs.events
        .filter(event => event.name === LiqEthFlows.ExitRequestedEvent && inputs.blockTimes.has(event.block))
        .filter(event => ofValidator(event) && timedWithin(event))
        .reduce((sum, event) => sum + amountOf(event), 0n),
      withdrawals = partialExits + (left ? (exitGwei ?? 0n) : 0n) * unitUtils.WeiPerGwei,
      reference: StakingFlows.ValidatorReference = { pubkey: validator.pubkey, index: validator.index },
      base = { validator: reference, topUps: unitUtils.ether(topUps), withdrawals: unitUtils.ether(withdrawals) }
    if (afterGwei == null || beforeGwei == null || (left && exitGwei == null)) {
      const unrecorded = [...(beforeGwei == null ? [previousSlot] : []), ...(afterGwei == null ? [afterSlot] : [])]
      return {
        ...base,
        ...(beforeGwei != null && { before: unitUtils.etherFromGwei(beforeGwei), basis }),
        ...(afterGwei != null && { after: unitUtils.etherFromGwei(afterGwei) }),
        missing: unrecorded.length > 0 ? missingText(unrecorded) : MissingExitBalance
      }
    }
    const changeGwei = afterGwei - beforeGwei,
      change = changeGwei * unitUtils.WeiPerGwei,
      reveal = inputs.reveals.get(target),
      position = reveal?.indexes.indexOf(index) ?? -1,
      oracleGwei = position >= 0 ? reveal.current[position] - reveal.previous[position] : undefined
    return {
      ...base,
      before: unitUtils.etherFromGwei(beforeGwei),
      basis,
      after: unitUtils.etherFromGwei(afterGwei),
      change: unitUtils.ether(change),
      earned: unitUtils.ether(change - topUps + withdrawals),
      ...(oracleGwei != null && oracleGwei !== changeGwei && { oracle: unitUtils.etherFromGwei(oracleGwei) })
    }
  }

  /**
   * Why a validator's earnings are unknown: the slots whose balance the store lacks.
   *
   * @param slots - The slots, earlier first.
   * @returns `no balance recorded at slot 4048064` or `… at slots 4048064 and 4053728`.
   */
  export function missingText(slots: number[]): string {
    return `${MissingBalance} ${slots.length === 1 ? SlotWord : SlotsWord} ${slots.join(SlotsJoiner)}`
  }

  /** One round. */
  function roundOf(inputs: Inputs, target: bigint, previous: bigint): StakingRound {
    const { events, oracle, time, addressBook } = inputs,
      ofTarget = (name: string): LiqEthEvents.Located[] =>
        LiqEthEvents.named(events, oracle, name).filter(event => DecodedValue.toBigInt(DecodedEvent.argument(event, LiqEthYieldRounds.TargetMember)) === target),
      disproved = ofTarget(DisprovedEvent).map(event => String(DecodedEvent.argument(event, SubmitterMember)).toLowerCase()),
      submissions = ofTarget(LiqEthYieldRounds.SubmittedEvent).map(event => {
        const submitter = String(DecodedEvent.argument(event, LiqEthYieldRounds.ProposerMember))
        return {
          submitter: addressBook.reference(ChainKind.EVM, ethers.getAddress(submitter.toLowerCase())),
          time: inputs.blockTimes.get(event.block),
          transaction: event.transactionHash,
          disproved: disproved.includes(submitter.toLowerCase())
        }
      }),
      finalized = ofTarget(LiqEthYieldRounds.FinalizedEvent)[0],
      roundValidators = inputs.validators.filter(validator => validator.index != null && belongsTo(inputs, validator, target, previous)),
      earnings = roundValidators.map(validator => earningsOf(inputs, validator, target, previous)),
      stake =
        previous != null && earnings.length > 0 && earnings.every(entry => entry.before != null)
          ? unitUtils.ether(earnings.reduce((sum, entry) => sum + entry.before.value, 0n))
          : undefined,
      base = {
        target: BeaconTime.toDate(target),
        slot: time.slotAt(BeaconTime.toDate(target)),
        submissions,
        ...(previous != null && { periodSeconds: Number(target - previous) }),
        ...(stake != null && { stake }),
        ...(inputs.earningsTargets.includes(target) && { earnings })
      }
    if (finalized == null) return { ...base, state: StakingRoundState.open }
    const sameTransaction = events.filter(event => event.transactionHash === finalized.transactionHash),
      applied = sameTransaction.find(event => event.name === AppliedEvent && event.emitter.address.toLowerCase() === oracle.toLowerCase()),
      indexEvent = sameTransaction.find(
        event =>
          (event.name === IndexIncreasedEvent || event.name === IndexDecreasedEvent) &&
          (inputs.token == null || event.emitter.address.toLowerCase() === inputs.token.toLowerCase())
      ),
      distributed = indexEvent != null ? indexMove(indexEvent) : undefined,
      roundYield =
        applied != null
          ? (DecodedValue.toBigInt(DecodedEvent.argument(applied, GainMember)) ?? 0n) - (DecodedValue.toBigInt(DecodedEvent.argument(applied, LossMember)) ?? 0n)
          : (distributed ?? (DecodedValue.toBigInt(DecodedEvent.argument(finalized, YieldDeltaMember)) === 0n ? 0n : undefined))
    return {
      ...base,
      state: StakingRoundState.finalized,
      winner: addressBook.reference(ChainKind.EVM, ethers.getAddress(String(DecodedEvent.argument(finalized, LiqEthYieldRounds.WinnerMember)).toLowerCase())),
      finalizedAt: inputs.blockTimes.get(finalized.block),
      transaction: finalized.transactionHash,
      ...(roundYield != null && { yield: unitUtils.ether(roundYield) }),
      ...(distributed != null && distributed !== roundYield && { distributed: unitUtils.ether(distributed) }),
      ...(indexEvent != null && { index: DecodedValue.toBigInt(DecodedEvent.argument(indexEvent, NewIndexMember)) })
    }
  }

  /**
   * Whether a validator takes part in a round: it has a balance recorded at
   * one of the round's two targets, or it was activated by the round's target
   * and did not become withdrawable by the previous one.
   */
  function belongsTo(inputs: Inputs, validator: StakingValidator, target: bigint, previous: bigint): boolean {
    const { time, balances } = inputs,
      targets = [target, ...(previous != null ? [previous] : [])],
      holds = targets.some(timestamp => (balances.get(slotOf(inputs, timestamp))?.get(String(validator.index)) ?? 0n) > 0n),
      activated = BeaconTime.isSet(validator.activationEpoch) && inSeconds(time.epochTime(validator.activationEpoch)) <= target
    return holds || (activated && (previous == null || !withdrawableBy(inputs, validator, previous)))
  }

  /** Whether a validator's balance was withdrawable by a round target. */
  function withdrawableBy(inputs: Inputs, validator: StakingValidator, target: bigint): boolean {
    return BeaconTime.isSet(validator.withdrawableEpoch) && inSeconds(inputs.time.epochTime(validator.withdrawableEpoch)) <= target
  }

  /** The slot of a round target. */
  function slotOf(inputs: Inputs, target: bigint): number {
    return Number(inputs.time.slotAt(BeaconTime.toDate(target)))
  }

  /** The balance an exit record proves a validator left with, in gwei; absent until its withdrawal was proven. */
  function exitBalanceOf(exitInfo: StateEntry): bigint {
    const value = exitInfo?.value
    return LiqEthDiscovery.member(value, WithdrawnMember) === true ? DecodedValue.toBigInt(LiqEthDiscovery.member(value, ExitBalanceMember)) : undefined
  }

  /** A token index event's move of the holders' value, in wei: the reward, or the penalty negated. */
  function indexMove(event: DecodedEvent): bigint {
    return event.name === IndexIncreasedEvent
      ? (DecodedValue.toBigInt(DecodedEvent.argument(event, RewardMember)) ?? 0n)
      : -(DecodedValue.toBigInt(DecodedEvent.argument(event, PenaltyMember)) ?? 0n)
  }

  /** A reveal's balances from a record of its members; absent when it carries none. */
  function revealOf(record: DecodedValueRecord): Reveal {
    const [indexes, previous, current] = [IndexesMember, PreviousBalancesMember, CurrentBalancesMember].map(name => record[name])
    if (!Array.isArray(indexes) || !Array.isArray(previous) || !Array.isArray(current)) return undefined
    return {
      indexes: indexes.map(index => String(DecodedValue.toBigInt(index))),
      previous: previous.map(balance => DecodedValue.toBigInt(balance) ?? 0n),
      current: current.map(balance => DecodedValue.toBigInt(balance) ?? 0n)
    }
  }

  /** The targets the events name, in their order. */
  function targetsOf(events: DecodedEvent[]): bigint[] {
    return uniq(events.map(event => DecodedValue.toBigInt(DecodedEvent.argument(event, LiqEthYieldRounds.TargetMember))))
  }

  /** The finalized target before `target`, if any. */
  function previousTarget(finalizedTargets: bigint[], target: bigint): bigint {
    return finalizedTargets.filter(candidate => candidate < target).at(-1)
  }

  /** A time in whole seconds. */
  function inSeconds(time: Date): bigint {
    return BigInt(Math.floor(time.getTime() / ProtocolTiming.MsPerSecond))
  }

}
