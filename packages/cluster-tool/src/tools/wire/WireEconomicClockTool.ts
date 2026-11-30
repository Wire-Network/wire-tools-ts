/**
 * WireEconomicClockTool — the depot's two clocks, read and awaited together. The economic clock
 * (`sysio.epoch::economycfg` / `economystate`) is a fixed wall-clock grid the batch operators'
 * `tickeconomy` crank opens; emissions, collateral-withdrawal maturity and producer pay run on it,
 * and it never waits on outpost consensus. Each outpost chain runs its own consensus epoch (its
 * `epochstate` row), which advances only once that outpost has reached consensus, on that chain's
 * own cadence, and stops while that chain is paused.
 *
 * {@link WireEconomicClockTool.planAwaitEconomicEpochsOpened} observes economic epochs open,
 * recording a {@link WireEconomicClockTool.Reading} of both clocks at each one,
 * {@link WireEconomicClockTool.planAwaitEconomicClockBehind} records the reading at which an
 * economic boundary has passed unopened, and
 * {@link WireEconomicClockTool.planRecordClockReading} records a single reading. The verify Steps
 * assert over what was observed: {@link WireEconomicClockTool.planVerifyEconomicGrid} (each
 * economic epoch opened on its own grid) and {@link WireEconomicClockTool.planVerifyConsensusHeld}
 * (one chain's consensus stayed paused at one index while the economic clock kept opening epochs).
 */

import Assert from "node:assert"

import type { SysioContracts } from "@wireio/sdk-core"
import { getLogger } from "@wireio/shared"

import {
  describeOutpostChains,
  mapOutpostChains,
  type PerOutpostChain
} from "@wireio/cluster-tool-shared"

import { WireClient } from "../../clients/wire/WireClient.js"
import { Constants, ProtocolTiming } from "../../Constants.js"
import { ClusterBuildContext } from "../../orchestration/ClusterBuildContext.js"
import {
  ClusterBuildStep,
  type ClusterBuildStepOptions
} from "../../orchestration/ClusterBuildStep.js"
import { outputKey, type OutputKey } from "../../orchestration/OutputStore.js"
import type { StepInput } from "../../orchestration/StepRunner.js"
import { pollFor, pollUntil } from "../../orchestration/StepTools.js"
import { EpochContractSteps } from "../../orchestration/steps/contracts/sysio/EpochContractSteps.js"
import { Report } from "../../report/Report.js"

const log = getLogger(__filename)

/** Reads, awaits and verify Steps over the depot's economic clock and each chain's consensus epoch. */
export namespace WireEconomicClockTool {
  /**
   * Gap between clock reads (ms). Far below the economic clock's 60 s floor and a chain's 10 s
   * consensus floor, so an await sees
   * every economic epoch open on its own and a reading lands within seconds of the tick.
   */
  export const PollIntervalMs = 2_000

  /** One outpost chain's consensus epoch at one instant (its `epochstate` row). */
  export interface ConsensusReading {
    /** The chain's `epochstate.current_epoch_index`. */
    readonly epochIndex: number
    /** The chain's `epochstate.current_epoch_start` in epoch ms on the chain's clock. */
    readonly epochStartMs: number
    /** The chain's `epochstate.next_epoch_start` in epoch ms — the boundary its epoch may close at. */
    readonly nextEpochStartMs: number
    /** The chain's `epochstate.is_paused` — a pause stops that chain's consensus epoch only. */
    readonly paused: boolean
  }

  /** Every outpost chain's consensus epoch at one instant, keyed by its codename. */
  export type ConsensusReadings = Readonly<PerOutpostChain<ConsensusReading>>

  /** Both clocks at one instant, every time in epoch ms on the chain's own clock. */
  export interface Reading {
    /** `economystate.current_epoch_index` — 0 before the first economic epoch opens. */
    readonly economicEpochIndex: number
    /** `economystate.current_epoch_start`; `null` before the first economic epoch opens. */
    readonly economicEpochStartMs: number
    /** When the next economic epoch may open: `economystate.next_epoch_start`, else `economycfg.start_time`. */
    readonly economicNextEpochStartMs: number
    /** Every outpost chain's consensus epoch. */
    readonly consensus: ConsensusReadings
    /**
     * The chain's `head_block_time`, read after both clocks, so it is never older than the block
     * they reflect.
     */
    readonly headBlockTimeMs: number
  }

  /**
   * What an await observed: the reading it started from, then one reading per economic epoch it
   * saw open, in order. A recorded reading is an observation with no ticks.
   */
  export interface Observation {
    /** The reading the observation started from (the clock caught up with its grid). */
    readonly start: Reading
    /** One reading per economic epoch seen opening, taken as it opened. */
    readonly ticks: readonly Reading[]
  }

  /** Name prefix of every {@link observationKey}; the observation's name follows it. */
  export const ObservationKeyPrefix = "WireEconomicClockTool.observation."

  /**
   * The `ctx.outputs` key an observation is stored under, one per name, so the Steps of one
   * scenario can keep several apart and a later verify Step can read them back.
   *
   * @param observationName - The observation's name within the scenario.
   * @returns The typed key.
   */
  export function observationKey(
    observationName: string
  ): OutputKey<Observation> {
    return outputKey<Observation>(
      `${ObservationKeyPrefix}${observationName}`,
      `the economic clock and consensus epoch readings observed as "${observationName}"`
    )
  }

  /**
   * Every outpost chain's consensus epoch from one `epochstate` read — pure over the rows.
   *
   * @param states - Each outpost chain's `sysio.epoch::epochstate` row
   *   (`EpochContractSteps.readEpochStates`).
   * @returns Each outpost chain's consensus reading.
   * @throws When an outpost chain has no `epochstate` row.
   */
  export function toConsensusReadings(
    states: Readonly<PerOutpostChain<SysioContracts.SysioEpochEpochStateType>>
  ): ConsensusReadings {
    return mapOutpostChains(chain => {
      const row = states[chain]
      Assert.ok(
        row != null,
        `WireEconomicClockTool: sysio.epoch::epochstate has no ${chain} row`
      )
      return {
        epochIndex: row.current_epoch_index,
        epochStartMs: WireClient.chainTimeMs(row.current_epoch_start),
        nextEpochStartMs: WireClient.chainTimeMs(row.next_epoch_start),
        paused: row.is_paused
      }
    })
  }

  /**
   * READ both clocks, then the chain head. The head is read once both table reads have resolved,
   * so it is never older than the block they reflect: an economic epoch the tables show open was
   * ticked at or after its boundary, so the head is too. Before the first economic epoch opens,
   * the next boundary is the grid's start (`economycfg.start_time`).
   *
   * @param ctx - The build context.
   * @returns The reading.
   * @throws When an outpost chain's consensus epoch or the economic clock is not configured.
   */
  export async function readReading<C extends ClusterBuildContext>(
    ctx: C
  ): Promise<Reading> {
    const [economy, epochStates] = await Promise.all([
        EpochContractSteps.readEconomyState(ctx),
        EpochContractSteps.readEpochStates(ctx)
      ]),
      info = await ctx.wire.getInfo()
    return {
      economicEpochIndex: economy?.current_epoch_index ?? 0,
      economicEpochStartMs:
        economy != null
          ? WireClient.chainTimeMs(economy.current_epoch_start)
          : null,
      economicNextEpochStartMs:
        economy != null
          ? WireClient.chainTimeMs(economy.next_epoch_start)
          : await readGridStartMs(ctx),
      consensus: toConsensusReadings(epochStates),
      headBlockTimeMs: WireClient.chainTimeMs(info.head_block_time)
    }
  }

  /** `economycfg.start_time` in epoch ms — the next boundary before the first economic epoch opens. */
  async function readGridStartMs<C extends ClusterBuildContext>(
    ctx: C
  ): Promise<number> {
    const config = await EpochContractSteps.readEconomyConfig(ctx)
    Assert.ok(
      config != null,
      "WireEconomicClockTool: the economic clock is not configured"
    )
    return WireClient.chainTimeMs(config.start_time)
  }

  /** The mark {@link describeConsensusReading} puts after a paused chain's epoch index. */
  export const PausedMark = " (paused)"

  /**
   * One chain's consensus reading as text — its epoch index, marked when the chain is paused
   * (`2 (paused)`). The per-chain describer of `describeOutpostChains`, which spells every
   * chain's alike: `ETHEREUM 4, SOLANA 2 (paused)`.
   *
   * @param reading - One outpost chain's consensus reading.
   * @returns The chain's fragment.
   */
  export function describeConsensusReading(reading: ConsensusReading): string {
    return `${reading.epochIndex}${reading.paused ? PausedMark : ""}`
  }

  /**
   * Whether the economic clock is caught up with its grid: its next boundary is still ahead of the
   * chain head, so no due economic epoch is waiting for the crank. A clock behind its grid (a
   * start in the past, or a stalled crank) opens one epoch per `tickeconomy` until it is.
   *
   * @param reading - A reading of both clocks.
   * @returns `true` when no economic boundary has passed unopened.
   */
  export function isCaughtUp(reading: Reading): boolean {
    return reading.economicNextEpochStartMs > reading.headBlockTimeMs
  }

  /**
   * Every reading of an observation, in order: its start, then its ticks.
   *
   * @param observation - The observation.
   * @returns `[start, ...ticks]`.
   */
  export function readingsOf(observation: Observation): Reading[] {
    return [observation.start, ...observation.ticks]
  }

  /**
   * The latest reading of an observation: its last tick, else its start.
   *
   * @param observation - The observation.
   * @returns The reading taken last.
   */
  export function latestReading(observation: Observation): Reading {
    return observation.ticks.at(-1) ?? observation.start
  }

  /**
   * One economic epoch's wait (ms): its duration plus the delivery extension margin, which also
   * covers the crank poll between a boundary and the tick that opens it.
   *
   * @param economicEpochDurationSec - The cluster's economic epoch duration (s).
   * @returns The extension-inclusive wait for one economic epoch to open (ms).
   */
  export function economicEpochWaitMs(
    economicEpochDurationSec: number
  ): number {
    return (
      ProtocolTiming.effectiveEpochSec(economicEpochDurationSec) *
      ProtocolTiming.MsPerSecond
    )
  }

  /**
   * Economic epochs {@link planAwaitEconomicEpochsOpened} allows the clock to catch up with its
   * grid before it counts: one, since the batch operators' crank opens up to ten due epochs per
   * poll.
   */
  export const CatchUpEconomicEpochs = 1

  /**
   * The Step ceiling of {@link planAwaitEconomicEpochsOpened} (ms): {@link CatchUpEconomicEpochs}
   * for the clock to catch up with its grid, one per epoch awaited, and the poll deadline margin.
   *
   * @param economicEpochDurationSec - The cluster's economic epoch duration (s) — pass the value
   *   the runner reads as `ctx.config.economicEpochDurationSec`.
   * @param count - The economic epochs the Step awaits.
   * @returns The Step's `timeoutMs`.
   */
  export function awaitEconomicEpochsStepTimeoutMs(
    economicEpochDurationSec: number,
    count: number
  ): number {
    return (
      (count + CatchUpEconomicEpochs) *
        economicEpochWaitMs(economicEpochDurationSec) +
      ProtocolTiming.PollDeadlineBufferMs
    )
  }

  // ── Step: record a reading ────────────────────────────────────────────────

  /** Input for {@link planRecordClockReading}. */
  export interface RecordClockReadingInput extends StepInput {
    readonly kind: "WireEconomicClockTool.RecordClockReadingInput"
    /** The name the reading is stored under ({@link observationKey}). */
    readonly observationName: string
  }

  /**
   * Record both clocks now as an observation with no ticks — a read, carried by a Step because
   * a later Step compares against it.
   */
  export function planRecordClockReading<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    observationName: string
  ): ClusterBuildStep<C, RecordClockReadingInput> {
    return ClusterBuildStep.create<C, RecordClockReadingInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "WireEconomicClockTool.RecordClockReadingInput",
        observationName
      },
      runRecordClockReading
    )
  }

  /** Named runner — read both clocks and store them under {@link observationKey}. */
  export async function runRecordClockReading<C extends ClusterBuildContext>(
    ctx: C,
    input: RecordClockReadingInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    ctx.outputs.set(observationKey(input.observationName), {
      start: await readReading(ctx),
      ticks: []
    })
  }

  // ── Step: await economic epochs opening ───────────────────────────────────

  /** Input for {@link planAwaitEconomicEpochsOpened}. */
  export interface AwaitEconomicEpochsOpenedInput extends StepInput {
    readonly kind: "WireEconomicClockTool.AwaitEconomicEpochsOpenedInput"
    /** The economic epochs that must open after the observation starts. */
    readonly count: number
    /** The name the observation is stored under ({@link observationKey}). */
    readonly observationName: string
  }

  /**
   * Wait for the economic clock to catch up with its grid, then for `count` more economic epochs
   * to open, recording a reading as each one opens. A poll, so the wait returns the moment the
   * last epoch opens; the observation it stores is what the verify Steps assert over. Pair it with
   * {@link awaitEconomicEpochsStepTimeoutMs} for the Step's `timeoutMs`.
   *
   * @throws If `count` is not a positive integer.
   */
  export function planAwaitEconomicEpochsOpened<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    count: number,
    observationName: string
  ): ClusterBuildStep<C, AwaitEconomicEpochsOpenedInput> {
    Assert.ok(
      Number.isInteger(count) && count >= 1,
      `WireEconomicClockTool: await at least one economic epoch, not ${count}`
    )
    return ClusterBuildStep.create<C, AwaitEconomicEpochsOpenedInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "WireEconomicClockTool.AwaitEconomicEpochsOpenedInput",
        count,
        observationName
      },
      runAwaitEconomicEpochsOpened
    )
  }

  /** Named runner — catch up, then poll until `count` economic epochs opened, recording each. */
  export async function runAwaitEconomicEpochsOpened<
    C extends ClusterBuildContext
  >(
    ctx: C,
    input: AwaitEconomicEpochsOpenedInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const epochWaitMs = economicEpochWaitMs(
        ctx.config.economicEpochDurationSec
      ),
      start = await pollFor(
        "the economic clock catches up with its grid",
        async () => {
          const reading = await readReading(ctx)
          return isCaughtUp(reading) ? reading : null
        },
        CatchUpEconomicEpochs * epochWaitMs,
        PollIntervalMs
      ),
      ticks: Reading[] = []
    await pollUntil(
      `${input.count} economic epoch(s) open after economic epoch ${start.economicEpochIndex}`,
      async () => {
        const reading = await readReading(ctx),
          previous = ticks.at(-1) ?? start
        if (reading.economicEpochIndex > previous.economicEpochIndex) {
          ticks.push(reading)
          log.info(
            `[economic-clock] economic epoch ${reading.economicEpochIndex} opened ` +
              `(${new Date(reading.economicEpochStartMs).toISOString()}); consensus ` +
              describeOutpostChains(reading.consensus, describeConsensusReading)
          )
        }
        return (
          latestReading({ start, ticks }).economicEpochIndex -
            start.economicEpochIndex >=
          input.count
        )
      },
      input.count * epochWaitMs,
      PollIntervalMs
    )
    ctx.outputs.set(observationKey(input.observationName), { start, ticks })
  }

  // ── Step: await an economic boundary passing unopened ────────────────────

  /** Input for {@link planAwaitEconomicClockBehind}. */
  export interface AwaitEconomicClockBehindInput extends StepInput {
    readonly kind: "WireEconomicClockTool.AwaitEconomicClockBehindInput"
    /** The name the reading is stored under ({@link observationKey}). */
    readonly observationName: string
  }

  /**
   * Wait for an economic boundary to pass unopened — the clock behind its grid, so not
   * {@link isCaughtUp} — and record that reading as an observation with no ticks. Place it while
   * nothing cranks `tickeconomy` (every batch-operator relay stopped): the next boundary then
   * passes within one economic epoch. Pair it with {@link awaitEconomicClockBehindStepTimeoutMs}.
   */
  export function planAwaitEconomicClockBehind<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    observationName: string
  ): ClusterBuildStep<C, AwaitEconomicClockBehindInput> {
    return ClusterBuildStep.create<C, AwaitEconomicClockBehindInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "WireEconomicClockTool.AwaitEconomicClockBehindInput",
        observationName
      },
      runAwaitEconomicClockBehind
    )
  }

  /** Named runner — poll until a reading is behind the grid, then store it under {@link observationKey}. */
  export async function runAwaitEconomicClockBehind<
    C extends ClusterBuildContext
  >(
    ctx: C,
    input: AwaitEconomicClockBehindInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const behind = await pollFor(
      "an economic boundary passes unopened",
      async () => {
        const reading = await readReading(ctx)
        return isCaughtUp(reading) ? null : reading
      },
      economicEpochWaitMs(ctx.config.economicEpochDurationSec),
      PollIntervalMs
    )
    log.info(
      `[economic-clock] the boundary of economic epoch ${behind.economicEpochIndex + 1} ` +
        `(${new Date(behind.economicNextEpochStartMs).toISOString()}) passed unopened; consensus ` +
        describeOutpostChains(behind.consensus, describeConsensusReading)
    )
    ctx.outputs.set(observationKey(input.observationName), {
      start: behind,
      ticks: []
    })
  }

  /**
   * The Step ceiling of {@link planAwaitEconomicClockBehind} (ms): one economic epoch for the next
   * boundary to pass, and the poll deadline margin.
   *
   * @param economicEpochDurationSec - The cluster's economic epoch duration (s) — pass the value
   *   the runner reads as `ctx.config.economicEpochDurationSec`.
   * @returns The Step's `timeoutMs`.
   */
  export function awaitEconomicClockBehindStepTimeoutMs(
    economicEpochDurationSec: number
  ): number {
    return (
      economicEpochWaitMs(economicEpochDurationSec) +
      ProtocolTiming.PollDeadlineBufferMs
    )
  }

  // ── Verify: the economic grid ─────────────────────────────────────────────

  /** Input for {@link planVerifyEconomicGrid}. */
  export interface VerifyEconomicGridInput extends StepInput {
    readonly kind: "WireEconomicClockTool.VerifyEconomicGridInput"
    /** The observation to verify ({@link observationKey}). */
    readonly observationName: string
  }

  /**
   * Assert every economic epoch the observation saw opened on the clock's own grid
   * ({@link assertEconomicGrid}): epoch N starts at `start_time + (N - 1) × duration`, spans
   * exactly one duration, and the epochs opened one at a time, each no earlier than its boundary.
   */
  export function planVerifyEconomicGrid<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    observationName: string
  ): ClusterBuildStep<C, VerifyEconomicGridInput> {
    return ClusterBuildStep.create<C, VerifyEconomicGridInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "WireEconomicClockTool.VerifyEconomicGridInput",
        observationName
      },
      runVerifyEconomicGrid
    )
  }

  /** Named runner — read `economycfg` and assert the stored observation against its grid. */
  export async function runVerifyEconomicGrid<C extends ClusterBuildContext>(
    ctx: C,
    input: VerifyEconomicGridInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const config = await EpochContractSteps.readEconomyConfig(ctx)
    Assert.ok(
      config != null,
      "WireEconomicClockTool: the economic clock is not configured"
    )
    assertEconomicGrid(
      config,
      ctx.outputs.assert(observationKey(input.observationName))
    )
  }

  /**
   * Assert an observation's economic epochs lie on the grid `config` defines. Every opened epoch
   * N (its start, and each tick) starts at `start_time + (N - 1) × epoch_duration_sec` and its next
   * boundary is one duration later; each tick opens exactly the epoch after the previous reading,
   * at or after its boundary on the chain's clock.
   *
   * @param config - The `economycfg` row.
   * @param observation - The observation to check.
   * @throws When the observation saw no economic epoch open, or any reading is off the grid.
   */
  export function assertEconomicGrid(
    config: SysioContracts.SysioEpochEconomicConfigType,
    observation: Observation
  ): void {
    const gridStartMs = WireClient.chainTimeMs(config.start_time),
      durationMs = config.epoch_duration_sec * ProtocolTiming.MsPerSecond
    Assert.ok(
      observation.ticks.length >= 1,
      "WireEconomicClockTool: no economic epoch opened"
    )
    readingsOf(observation)
      .filter(reading => reading.economicEpochIndex >= 1)
      .forEach(reading => {
        Assert.strictEqual(
          reading.economicEpochStartMs,
          gridStartMs + (reading.economicEpochIndex - 1) * durationMs,
          `economic epoch ${reading.economicEpochIndex} starts off the grid of ${config.epoch_duration_sec} s epochs from ${config.start_time}`
        )
        Assert.strictEqual(
          reading.economicNextEpochStartMs - reading.economicEpochStartMs,
          durationMs,
          `economic epoch ${reading.economicEpochIndex} does not span one ${config.epoch_duration_sec} s duration`
        )
      })
    observation.ticks.forEach((tick, index) => {
      const previous =
        index === 0 ? observation.start : observation.ticks[index - 1]
      Assert.strictEqual(
        tick.economicEpochIndex,
        previous.economicEpochIndex + 1,
        `economic epoch ${tick.economicEpochIndex} opened right after ${previous.economicEpochIndex}; the clock opens one epoch at a time`
      )
      Assert.ok(
        tick.headBlockTimeMs >= tick.economicEpochStartMs,
        `economic epoch ${tick.economicEpochIndex} was read open before its boundary`
      )
    })
  }

  // ── Verify: one chain's consensus held while the economic clock runs ──────

  /** Input for {@link planVerifyConsensusHeld}. */
  export interface VerifyConsensusHeldInput extends StepInput {
    readonly kind: "WireEconomicClockTool.VerifyConsensusHeldInput"
    /** The outpost chain whose consensus epoch was held. */
    readonly chain: Constants.OutpostChainCodename
    /** The observations that must all show the chain's consensus paused at one epoch, in order. */
    readonly observationNames: readonly string[]
  }

  /**
   * Assert one chain's consensus stayed paused at one index across every reading of the named
   * observations, while the economic clock kept opening epochs ({@link assertConsensusHeld}).
   */
  export function planVerifyConsensusHeld<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: Constants.OutpostChainCodename,
    observationNames: readonly string[]
  ): ClusterBuildStep<C, VerifyConsensusHeldInput> {
    return ClusterBuildStep.create<C, VerifyConsensusHeldInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "WireEconomicClockTool.VerifyConsensusHeldInput",
        chain,
        observationNames
      },
      runVerifyConsensusHeld
    )
  }

  /** Named runner — assert the stored observations with {@link assertConsensusHeld}. */
  export async function runVerifyConsensusHeld<C extends ClusterBuildContext>(
    ctx: C,
    input: VerifyConsensusHeldInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    assertConsensusHeld(
      input.observationNames.map(observationName =>
        ctx.outputs.assert(observationKey(observationName))
      ),
      input.chain
    )
  }

  /**
   * Assert every reading of `observations`, taken in order, shows `chain`'s consensus paused at
   * one index, while the economic epoch index never moved back and ended above where it
   * started — the economic clock kept running while the chain's consensus was held.
   *
   * @param observations - The observations, in the order they were taken.
   * @param chain - The outpost chain whose consensus was held.
   * @throws When the chain's consensus was unpaused or moved, or the economic clock opened no epoch.
   */
  export function assertConsensusHeld(
    observations: readonly Observation[],
    chain: Constants.OutpostChainCodename
  ): void {
    const readings = observations.flatMap(readingsOf)
    Assert.ok(
      readings.length >= 2,
      "WireEconomicClockTool: too few readings to compare"
    )
    const [first] = readings,
      last = readings.at(-1)
    readings.forEach(reading => {
      Assert.ok(
        reading.consensus[chain].paused,
        `the ${chain} consensus was not paused at economic epoch ${reading.economicEpochIndex}`
      )
      Assert.strictEqual(
        reading.consensus[chain].epochIndex,
        first.consensus[chain].epochIndex,
        `the ${chain} consensus moved from epoch ${first.consensus[chain].epochIndex} while it was held`
      )
    })
    readings
      .slice(1)
      .forEach((reading, index) =>
        Assert.ok(
          reading.economicEpochIndex >= readings[index].economicEpochIndex,
          `the economic epoch index moved back from ${readings[index].economicEpochIndex} to ${reading.economicEpochIndex}`
        )
      )
    Assert.ok(
      last.economicEpochIndex > first.economicEpochIndex,
      `the economic clock opened no epoch while the ${chain} consensus was held at epoch ${first.consensus[chain].epochIndex}`
    )
  }

  // ── Verify: one chain's consensus advanced ────────────────────────────────

  /** Input for {@link planVerifyConsensusAdvanced}. */
  export interface VerifyConsensusAdvancedInput extends StepInput {
    readonly kind: "WireEconomicClockTool.VerifyConsensusAdvancedInput"
    /** The outpost chain whose consensus must have advanced. */
    readonly chain: Constants.OutpostChainCodename
    /** The earlier observation ({@link observationKey}); its latest reading opens the window. */
    readonly fromObservationName: string
    /** The later observation; its latest reading closes the window. */
    readonly toObservationName: string
  }

  /**
   * Assert one chain's consensus ran unpaused and advanced on its own cadence between two
   * observations ({@link assertConsensusAdvanced}, measured against the chain's `epochcfg`
   * duration) — e.g. while another chain's consensus was held.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param chain - The outpost chain whose consensus must have advanced.
   * @param fromObservationName - The earlier observation; its latest reading opens the window.
   * @param toObservationName - The later observation; its latest reading closes the window.
   * @returns The verify step.
   */
  export function planVerifyConsensusAdvanced<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: Constants.OutpostChainCodename,
    fromObservationName: string,
    toObservationName: string
  ): ClusterBuildStep<C, VerifyConsensusAdvancedInput> {
    return ClusterBuildStep.create<C, VerifyConsensusAdvancedInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "WireEconomicClockTool.VerifyConsensusAdvancedInput",
        chain,
        fromObservationName,
        toObservationName
      },
      runVerifyConsensusAdvanced
    )
  }

  /**
   * Named runner — assert the two stored observations' latest readings for the chain, against
   * the chain's `epochcfg` duration.
   *
   * @param ctx - The build context.
   * @param input - The chain and the two observations.
   * @param signal - Abort signal.
   * @throws When an observation was never recorded, the chain has no `epochcfg` row, or the
   *   chain did not advance on its cadence ({@link assertConsensusAdvanced}).
   */
  export async function runVerifyConsensusAdvanced<C extends ClusterBuildContext>(
    ctx: C,
    input: VerifyConsensusAdvancedInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const advanced = assertConsensusAdvanced(
      latestReading(ctx.outputs.assert(observationKey(input.fromObservationName))),
      latestReading(ctx.outputs.assert(observationKey(input.toObservationName))),
      input.chain,
      await EpochContractSteps.readEpochDurationSec(ctx, input.chain)
    )
    log.info(
      `[economic-clock] the ${input.chain} consensus advanced ${advanced} epoch(s) between ` +
        `"${input.fromObservationName}" and "${input.toObservationName}"`
    )
  }

  // ── Pure: consensus advance ───────────────────────────────────────────────

  /**
   * The fewest consensus epochs of one chain that must close within a window: each closes
   * within the chain's duration plus the delivery extension ({@link ProtocolTiming.effectiveEpochSec}),
   * so a window of length W holds at least `floor(W / effective)` closes.
   *
   * @param windowMs - The window's length on the chain's clock (ms).
   * @param consensusEpochDurationSec - The chain's consensus epoch duration (s).
   * @returns The lower bound on the consensus epochs the window advances.
   */
  export function consensusAdvanceLowerBound(
    windowMs: number,
    consensusEpochDurationSec: number
  ): number {
    return Math.floor(
      windowMs /
        (ProtocolTiming.effectiveEpochSec(consensusEpochDurationSec) *
          ProtocolTiming.MsPerSecond)
    )
  }

  /**
   * Assert `chain`'s consensus ran unpaused from `from` to `to` and advanced at least
   * {@link consensusAdvanceLowerBound} epochs over the window between them.
   *
   * @param from - The earlier reading.
   * @param to - The later reading.
   * @param chain - The outpost chain whose consensus is measured.
   * @param consensusEpochDurationSec - The chain's consensus epoch duration (s).
   * @returns The chain's consensus epochs advanced between the readings.
   * @throws When either reading shows the chain paused, the window is shorter than one effective
   *   consensus epoch of the chain (nothing could be measured), or the chain advanced fewer
   *   epochs than the bound.
   */
  export function assertConsensusAdvanced(
    from: Reading,
    to: Reading,
    chain: Constants.OutpostChainCodename,
    consensusEpochDurationSec: number
  ): number {
    const before = from.consensus[chain],
      after = to.consensus[chain]
    Assert.ok(
      !before.paused && !after.paused,
      `the ${chain} consensus was paused between its epochs ${before.epochIndex} and ${after.epochIndex}`
    )
    const windowMs = to.headBlockTimeMs - from.headBlockTimeMs,
      lowerBound = consensusAdvanceLowerBound(
        windowMs,
        consensusEpochDurationSec
      ),
      advanced = after.epochIndex - before.epochIndex
    Assert.ok(
      lowerBound >= 1,
      `a ${windowMs} ms window spans no whole ${ProtocolTiming.effectiveEpochSec(consensusEpochDurationSec)} s ${chain} consensus epoch`
    )
    Assert.ok(
      advanced >= lowerBound,
      `the ${chain} consensus advanced ${advanced} epoch(s) in ${windowMs} ms; its epoch closes within ` +
        `${ProtocolTiming.effectiveEpochSec(consensusEpochDurationSec)} s, so at least ${lowerBound}`
    )
    return advanced
  }
}
