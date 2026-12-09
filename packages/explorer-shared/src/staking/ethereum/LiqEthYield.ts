import { ProtocolTiming } from "@wireio/cluster-tool"
import { getLogger } from "@wireio/shared"
import { match } from "ts-pattern"

import type { ChainInspectorEVM } from "../../inspectors/evm/index.js"
import {
  DecodedEvent,
  DecodedValue,
  StakingRound,
  StakingRoundState,
  StakingYield,
  StakingYieldWindow,
  StateEntry,
  type StakingSource
} from "../../model/index.js"
import { TimeWindow } from "../../time/index.js"
import { unitUtils } from "../../utils/index.js"
import { LiqEthContract } from "./LiqEthContract.js"
import { LiqEthEvents } from "./LiqEthEvents.js"
import type { LiqEthReader } from "./LiqEthReader.js"
import { LiqEthRounds } from "./LiqEthRounds.js"

const log = getLogger(__filename)

/**
 * Ethereum's yield of a liqETH pool: the validators' yield of every finalized
 * round (from {@link LiqEthRounds}), the holders' index history from the
 * token's events (every event that moves it carries `newIndex`), the value
 * shifted to the holders (`ValueShiftedFrom`: the subsidy's `distributeYield`
 * and any other shift), DepositManager's deposit fees, and its configured
 * subsidy rate — and the annual rates over the last round, 7 days, 30 days and
 * since the pool started.
 */
export namespace LiqEthYield {
  /** The argument every token event that moves the holders' index carries. */
  export const NewIndexMember = LiqEthRounds.NewIndexMember
  /** The token's event of value shifted from one holder to the others. */
  export const ShiftedEvent = "ValueShiftedFrom"
  /** {@link ShiftedEvent}'s shifted amount. */
  export const ShiftedAmountMember = "liqEthAmount"
  /** DepositManager's event of a deposit. */
  export const DepositedEvent = "Deposited"
  /** DepositManager's {@link DepositedEvent} fee, in wei. */
  export const FeeMember = "fee"
  /** DepositManager's configured subsidy rate, a year, in basis points (named "daily", it is annual). */
  export const SubsidyRateView = "dailyRateBPS"
  /** The days of {@link StakingYieldWindow.week}. */
  export const WeekDays = 7
  /** The days of {@link StakingYieldWindow.month}. */
  export const MonthDays = 30
  /** The holders' index before it ever moved (1, scaled by 10^27). */
  export const UnitIndex = 10n ** BigInt(StakingRound.IndexDecimals)
  /** The fixed-point precision an annual rate is worked out to. */
  export const RatePrecision = 1_000_000_000_000n

  /** The holders' index after an event. */
  export interface IndexPoint {
    /** When. */
    time: Date
    /** The index after it. */
    index: bigint
  }

  /** An amount at a time. */
  export interface TimedAmount {
    /** When. */
    time: Date
    /** The amount, in wei. */
    amount: bigint
  }

  /** What the yield is built from. */
  export interface Inputs {
    /** Every finalized round, oldest first. */
    rounds: StakingRound[]
    /** The holders' index after each event that moved it, in chain order. */
    indexHistory: IndexPoint[]
    /** Value shifted to the holders. */
    shifts: TimedAmount[]
    /** Deposit fees. */
    depositFees: TimedAmount[]
    /** The configured subsidy rate, in basis points, when the deployment records one. */
    subsidyRateBasisPoints?: number
    /** Why the configured subsidy rate could not be read, when its read failed. */
    subsidyRateError?: string
    /** When the pool started (its first event). */
    start?: Date
    /** The time the contracts were read at. */
    readAt: Date
  }

  /**
   * Read what the yield is built from.
   *
   * @param reader - Reads the deployment at its pinned block.
   * @param inspector - Reads block times.
   * @param events - The deployment's events, in chain order.
   * @param rounds - Every round (only the finalized ones are counted).
   * @param readAt - The time the contracts were read at.
   * @returns The inputs.
   */
  export async function read(
    reader: LiqEthReader,
    inspector: ChainInspectorEVM,
    events: LiqEthEvents.Located[],
    rounds: StakingRound[],
    readAt: Date
  ): Promise<Inputs> {
    const { deployment, concurrency } = reader,
      address = (contract: LiqEthContract): string => (deployment.has(contract) ? deployment.assert(contract).registered.address : undefined),
      from = (contract: LiqEthContract): LiqEthEvents.Located[] =>
        address(contract) == null ? [] : events.filter(event => event.emitter.address.toLowerCase() === address(contract).toLowerCase()),
      indexMoves = from(LiqEthContract.LiqEthToken).filter(event => DecodedEvent.argument(event, NewIndexMember) != null),
      shifts = from(LiqEthContract.LiqEthToken).filter(event => event.name === ShiftedEvent),
      deposits = from(LiqEthContract.DepositManager).filter(event => event.name === DepositedEvent && DecodedEvent.argument(event, FeeMember) != null),
      timed = await LiqEthEvents.withTimes(inspector.provider, [...events.slice(0, 1), ...indexMoves, ...shifts, ...deposits], concurrency),
      times = new Map(timed.map(event => [event.block, event.time])),
      amounts = (located: LiqEthEvents.Located[], member: string): TimedAmount[] =>
        located.map(event => ({ time: times.get(event.block), amount: DecodedValue.toBigInt(DecodedEvent.argument(event, member)) ?? 0n })),
      rateEntry = await reader.call(LiqEthContract.DepositManager, SubsidyRateView),
      subsidyRate = StateEntry.bigintOf(rateEntry),
      rateError = rateEntry?.error == null ? undefined : [rateEntry.error.name, rateEntry.error.message].filter(part => part != null).join(": ")
    if (rateError != null) log.warn(`[explorer] ${LiqEthContract.DepositManager}.${SubsidyRateView} was not read: ${rateError}`)
    return {
      rounds: rounds.filter(round => round.state === StakingRoundState.finalized),
      indexHistory: indexMoves.map(event => ({
        time: times.get(event.block),
        index: DecodedValue.toBigInt(DecodedEvent.argument(event, NewIndexMember))
      })),
      shifts: amounts(shifts, ShiftedAmountMember),
      depositFees: amounts(deposits, FeeMember),
      ...(subsidyRate != null && { subsidyRateBasisPoints: Number(subsidyRate) }),
      ...(rateError != null && { subsidyRateError: rateError }),
      ...(events.length > 0 && { start: times.get(events[0].block) }),
      readAt
    }
  }

  /**
   * The yield.
   *
   * @param inputs - What was read.
   * @returns The totals and each window's rates.
   */
  export function build(inputs: Inputs): Omit<StakingYield, keyof StakingSource> {
    const { rounds } = inputs,
      total = rounds.reduce((sum, round) => sum + (round.yield?.value ?? 0n), 0n),
      index = inputs.indexHistory.at(-1)?.index
    return {
      rounds: rounds.length,
      total: unitUtils.ether(total),
      ...(rounds.length > 0 && { averagePerRound: unitUtils.ether(total / BigInt(rounds.length)) }),
      ...(index != null && { index }),
      ...(inputs.subsidyRateBasisPoints != null && { subsidyRateBasisPoints: inputs.subsidyRateBasisPoints }),
      ...(inputs.subsidyRateError != null && { subsidyRateError: inputs.subsidyRateError }),
      ...(inputs.start != null && { start: inputs.start }),
      windows: periodsOf(inputs).map(([window, from, to]) => windowOf(inputs, window, from, to))
    }
  }

  /**
   * The periods measured: the last round (from the previous round's
   * finalization, or the pool's start, to the latest one's) when a round was
   * finalized, the last 7 and 30 days, and since the start — none reaching
   * before the start.
   *
   * @param inputs - What was read.
   * @returns Each window with its start and end.
   */
  export function periodsOf(inputs: Inputs): Array<[StakingYieldWindow, Date, Date]> {
    const { readAt, start } = inputs,
      finalizedAt = inputs.rounds.map(round => round.finalizedAt).filter(time => time != null),
      clamp = (time: Date): Date => (start != null && time.getTime() < start.getTime() ? start : time),
      daysBefore = (days: number): Date => clamp(new Date(readAt.getTime() - days * TimeWindow.DurationUnitMs[TimeWindow.DurationUnit.d]))
    return [
      ...(finalizedAt.length > 0
        ? [[StakingYieldWindow.lastRound, finalizedAt.at(-2) ?? start ?? finalizedAt.at(-1), finalizedAt.at(-1)] as [StakingYieldWindow, Date, Date]]
        : []),
      [StakingYieldWindow.week, daysBefore(WeekDays), readAt],
      [StakingYieldWindow.month, daysBefore(MonthDays), readAt],
      ...(start != null ? [[StakingYieldWindow.sinceStart, start, readAt] as [StakingYieldWindow, Date, Date]] : [])
    ]
  }

  /**
   * The holders' index at a time: after the last move at or before it, or
   * {@link UnitIndex} before the first.
   *
   * @param history - The index after each move, in chain order.
   * @param time - The time.
   * @returns The index.
   */
  export function indexAt(history: IndexPoint[], time: Date): bigint {
    return history.filter(point => point.time.getTime() <= time.getTime()).at(-1)?.index ?? UnitIndex
  }

  /**
   * An amount over a time, scaled to a year, as a fraction of a base.
   *
   * @param gain - The amount gained.
   * @param base - What it was gained on, times the seconds it was held (a plain base when `seconds` is given).
   * @param seconds - The seconds the gain took, when `base` is not already times them.
   * @returns The annual rate (0.03 for 3%); absent for a zero base.
   */
  export function annualRate(gain: bigint, base: bigint, seconds = 1n): number {
    const denominator = base * seconds
    return denominator <= 0n
      ? undefined
      : Number((gain * BigInt(StakingYield.SecondsPerYear) * RatePrecision) / denominator) / Number(RatePrecision)
  }

  /** One window's yield and rates: the last round's for {@link StakingYieldWindow.lastRound}, else those finalized in it. */
  function windowOf(inputs: Inputs, window: StakingYieldWindow, from: Date, to: Date): StakingYield.Window {
    const within = (time: Date): boolean => time != null && time.getTime() > from.getTime() && time.getTime() <= to.getTime(),
      rounds = match(window)
        .with(StakingYieldWindow.lastRound, () => inputs.rounds.slice(-1))
        .otherwise(() => inputs.rounds.filter(round => within(round.finalizedAt))),
      staked = rounds.filter(round => round.stake != null && round.periodSeconds != null && round.yield != null),
      seconds = BigInt(Math.floor((to.getTime() - from.getTime()) / ProtocolTiming.MsPerSecond)),
      [indexFrom, indexTo] = [indexAt(inputs.indexHistory, from), indexAt(inputs.indexHistory, to)],
      validatorRate =
        staked.length > 0
          ? annualRate(
              staked.reduce((sum, round) => sum + round.yield.value, 0n),
              staked.reduce((sum, round) => sum + round.stake.value * BigInt(round.periodSeconds), 0n)
            )
          : undefined,
      holderRate = seconds > 0n ? annualRate(indexTo - indexFrom, indexFrom, seconds) : undefined,
      sumWithin = (amounts: TimedAmount[]): bigint => amounts.filter(entry => within(entry.time)).reduce((sum, entry) => sum + entry.amount, 0n)
    return {
      window,
      from,
      to,
      rounds: rounds.length,
      validatorYield: unitUtils.ether(rounds.reduce((sum, round) => sum + (round.yield?.value ?? 0n), 0n)),
      ...(validatorRate != null && { validatorRate }),
      ...(holderRate != null && { holderRate }),
      shifted: unitUtils.ether(sumWithin(inputs.shifts)),
      depositFees: unitUtils.ether(sumWithin(inputs.depositFees))
    }
  }
}
