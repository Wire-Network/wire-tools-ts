import Assert from "node:assert"

import {
  describeOutpostChains,
  OutpostChainCodenames,
  type ClusterConfig,
  type PerOutpostChain
} from "@wireio/cluster-tool-shared"

import { SysioContracts } from "@wireio/sdk-core"

import { type Constants, ProtocolTiming } from "../../Constants.js"
import { getLogger } from "../../logging/Logger.js"
import { Report } from "../../report/Report.js"
import { mapSeries } from "../../utils/asyncUtils.js"
import { ClusterBuildContext } from "../ClusterBuildContext.js"
import {
  ClusterBuildStep,
  type ClusterBuildStepOptions
} from "../ClusterBuildStep.js"
import { outputKey, type OutputKey } from "../OutputStore.js"
import type { StepInput } from "../StepRunner.js"
import { pollFor, pollUntil } from "../StepTools.js"
import { EpochContractSteps } from "./contracts/sysio/EpochContractSteps.js"
import { MsgchContractSteps } from "./contracts/sysio/MsgchContractSteps.js"

const log = getLogger(__filename)

/**
 * Steps and waits over every outpost chain's depot-paced consensus epoch. A chain advances only
 * once it is due — it has traffic, its minimum duration has passed since its epoch start and its
 * traffic wait (`epochcfg.traffic_wait_sec`) since that traffic — so an idle chain stays in its
 * decided epoch, and a wait that needs a chain to advance must give it traffic.
 * {@link EpochAdvanceSteps.keepChainsDue} is THE one pump that does: it pushes
 * `sysio.epoch::notetraffic` (signed `sysio.msgch@active`, traffic since now) for each awaited
 * chain that is idle, and {@link EpochAdvanceSteps.pollUntilKeepingDue}
 * / {@link EpochAdvanceSteps.pollForKeepingDue} run it beside a wait's predicate. The pump never
 * touches the chain's `rostersent`, so an advance it brings queues the roster only when the
 * roster changed: governance `sysio.epoch::resendroster` stays the roster-recovery action, never
 * a pump. A message either side queues needs no pump: the depot's own outbound queue gives its
 * chain traffic (`sysio.msgch::queueout`), and the relays report each outpost's outbound backlog to
 * the depot (`sysio.msgch::reportqueue`), which gives the chain traffic once eligible members
 * holding a strict majority of the seats of its group on duty, or of its next group, reported, so a
 * wait on an outpost → depot
 * delivery polls without the pump. The pump is for waits that need an advance nothing queued
 * would bring.
 *
 * The bootstrap's per-chain gate ({@link EpochAdvanceSteps.planAwaitEpochDecided}) waits for
 * each chain's genesis epoch to be decided — one full round trip, which needs no traffic — and
 * a snapshot of every chain's epoch index ({@link EpochAdvanceSteps.planRecordEpochIndices}) is
 * verified decided past by a later Step ({@link EpochAdvanceSteps.planVerifyEpochIndicesAdvanced})
 * that keeps each chain due until it advances. Every wait returns the moment its condition holds,
 * and logs and retries a read that fails transiently. `ClusterManager.run`'s relaunch liveness gate
 * is {@link EpochAdvanceSteps.awaitEpochIndicesAdvanced}, the same pumped poll.
 */
export namespace EpochAdvanceSteps {
  /**
   * The epoch the bootstrap gate waits to be decided on each chain. `sysio.msgch::bootstrap`
   * takes every chain 0 → 1 inline and ships epoch 1 with the roster and groups, so a decided
   * epoch 1 — the outpost answered and the depot accepted its envelope — is OPP circulating on
   * that outpost, not merely bootstrapped. It needs no traffic: an idle chain stays at 1.
   */
  export const BootstrapDecidedEpochIndex = 1

  /**
   * The epoch-advance budget of one outpost chain (ms) — {@link ProtocolTiming.epochAdvanceBudgetMs}
   * of the chain's minimum duration: {@link ProtocolTiming.EpochVerifyEpochCount} effective
   * epochs counted from the chain's traffic, never less than the OPP circulation (re)start.
   *
   * @param config - The resolved cluster config (its `outpostEpochDurationSec`).
   * @param chain - The outpost chain whose epoch is awaited.
   * @returns The budget (ms).
   */
  export function epochAdvanceBudgetMs(
    config: ClusterConfig,
    chain: Constants.OutpostChainCodename
  ): number {
    return ProtocolTiming.epochAdvanceBudgetMs(config.outpostEpochDurationSec[chain])
  }

  /**
   * The budget of a wait on EVERY outpost chain's epoch advancing (ms) —
   * {@link ProtocolTiming.epochAdvanceBudgetMs} of the slowest chain's minimum duration, since
   * the wait ends only once that chain has advanced too.
   *
   * @param config - The resolved cluster config (its `outpostEpochDurationSec`).
   * @returns The budget (ms).
   */
  export function everyChainAdvanceBudgetMs(config: ClusterConfig): number {
    return ProtocolTiming.epochAdvanceBudgetMs(
      ProtocolTiming.slowestOutpostEpochSec(config.outpostEpochDurationSec)
    )
  }

  // ── The keep-due pump ────────────────────────────────────────────────────

  /**
   * The chains among `chains` the pump gives traffic, in `chains` order — pure over one
   * `epochstate` read: each that is idle ({@link EpochContractSteps.isIdle}: past its genesis
   * with no traffic) and not paused. A chain with traffic is already due or will be, a paused one
   * cannot advance until it resumes, and a chain before its genesis needs no traffic.
   *
   * @param states - Each outpost chain's `epochstate` row (`EpochContractSteps.readEpochStates`).
   * @param chains - The chains a wait needs to advance.
   * @returns The chains to give traffic now.
   */
  export function chainsToKeepDue(
    states: Readonly<PerOutpostChain<SysioContracts.SysioEpochEpochStateType>>,
    chains: readonly Constants.OutpostChainCodename[]
  ): Constants.OutpostChainCodename[] {
    return chains.filter(
      chain => EpochContractSteps.isIdle(states[chain]) && !states[chain].is_paused
    )
  }

  /**
   * The `sysio.epoch::notetraffic` input the pump pushes for `chain`: traffic since now
   * (`EpochContractSteps.TrafficSinceNow`), so the chain is due within one minimum duration of the
   * block the push lands in: the later of its epoch start plus its minimum and that block plus its
   * traffic wait.
   *
   * @param chain - The chain given traffic.
   * @returns The named runner's input.
   */
  export function keepDueTrafficInput(
    chain: Constants.OutpostChainCodename
  ): EpochContractSteps.NotetrafficInput {
    return {
      kind: "EpochContractSteps.NotetrafficInput",
      data: { chain_code: chain, since: EpochContractSteps.TrafficSinceNow }
    }
  }

  /**
   * The `epochstate` snapshot one pump pass decides on, read BEFORE the wait's predicate (see
   * {@link pollUntilKeepingDue}). A failed read is logged and yields no snapshot, so that pass
   * pushes nothing. No chains, no read.
   *
   * @param ctx - The build context.
   * @param chains - The chains a wait needs to advance.
   * @returns Each outpost chain's `epochstate` row, or `null` without chains or on a failed read.
   */
  export async function readKeepDueSnapshot<C extends ClusterBuildContext>(
    ctx: C,
    chains: readonly Constants.OutpostChainCodename[]
  ): Promise<PerOutpostChain<SysioContracts.SysioEpochEpochStateType>> {
    if (chains.length === 0) return null
    try {
      return await EpochContractSteps.readEpochStates(ctx)
    } catch (error) {
      log.warn(`[epoch-advance] keep-due epoch-state read failed: ${errorMessage(error)}`)
      return null
    }
  }

  /**
   * One pass of THE keep-due pump over a snapshot: push `sysio.epoch::notetraffic` (traffic since
   * now, {@link keepDueTrafficInput}) for each chain of `chains` the snapshot shows idle
   * ({@link chainsToKeepDue}), so it is due within one minimum duration. Each push is
   * `EpochContractSteps.runNotetraffic`, the named runner of `planNotetraffic`, signed
   * `sysio.msgch@active` (on a local cluster, through `sysio@active`'s key, exactly as
   * `sysio.epoch@active` is), so it lands in the waiting Step's Report. The pump leaves
   * `rostersent` alone: an advance it brings queues the roster only when the roster changed.
   *
   * Writes inside a wait: rule `tools-return-orchestration-units` makes every write its own Step,
   * and this is the one sanctioned exception. A wait that needs a chain to advance cannot know at
   * plan time how many advances (so how many traffic pushes) it takes — the number depends on
   * when its predicate holds — so the pushes cannot be planned as Steps; they run inside the
   * waiting Step instead, each through the named runner of `planNotetraffic`, so the Report still
   * attributes every one.
   *
   * A chain the snapshot shows with traffic gets nothing, so calling the pump on every poll pushes
   * at most once per advance. A failed push is logged and left to the next pass. No snapshot (a
   * failed read), no push.
   *
   * @param ctx - The build context.
   * @param chains - The chains a wait needs to advance.
   * @param states - The snapshot the pass decides on ({@link readKeepDueSnapshot}).
   * @param signal - Abort signal.
   * @returns The chains given traffic.
   */
  export async function keepChainsDue<C extends ClusterBuildContext>(
    ctx: C,
    chains: readonly Constants.OutpostChainCodename[],
    states: Readonly<PerOutpostChain<SysioContracts.SysioEpochEpochStateType>>,
    signal: AbortSignal
  ): Promise<Constants.OutpostChainCodename[]> {
    signal.throwIfAborted()
    if (states == null) return []
    const pushed = await mapSeries(chainsToKeepDue(states, chains), async chain => {
      try {
        await EpochContractSteps.runNotetraffic(ctx, keepDueTrafficInput(chain), signal)
        log.info(`[epoch-advance] ${chain} is idle: notetraffic gives it traffic`)
        return chain
      } catch (error) {
        signal.throwIfAborted()
        log.warn(`[epoch-advance] keep-due notetraffic for ${chain} failed: ${errorMessage(error)}`)
        return null
      }
    })
    return pushed.filter(chain => chain != null)
  }

  /**
   * {@link pollUntil} that keeps `chains` due while it waits. Each check reads the `epochstate`
   * snapshot FIRST ({@link readKeepDueSnapshot}), then runs `predicate` on it, and only while the
   * predicate does not hold runs one {@link keepChainsDue} pass on that snapshot. The order closes
   * the race of a chain that advances between the predicate and the pump's read: the snapshot
   * still shows its traffic, so the pump adds none, and a wait that is already satisfied never
   * pumps. `predicate` gets the snapshot the pump decides on, so a wait on `epochstate` judges
   * that snapshot instead of reading again. THE form of every wait that needs a chain to advance
   * with nothing queued on either side; a wait on a queued message (depot outbound, or an outpost
   * → depot delivery the relays report as the outpost's backlog) polls without it.
   *
   * @param ctx - The build context.
   * @param chains - The chains the wait needs to advance.
   * @param label - What is awaited (the timeout message).
   * @param predicate - Async check of the pass's snapshot (`null` when its read failed); `true`
   *   ends the wait.
   * @param timeoutMs - Deadline from now (ms).
   * @param intervalMs - Delay between checks (ms).
   * @param signal - Abort signal.
   * @throws When the deadline passes before `predicate` holds.
   */
  export async function pollUntilKeepingDue<C extends ClusterBuildContext>(
    ctx: C,
    chains: readonly Constants.OutpostChainCodename[],
    label: string,
    predicate: (snapshot: PerOutpostChain<SysioContracts.SysioEpochEpochStateType>) => Promise<boolean>,
    timeoutMs: number,
    intervalMs: number,
    signal: AbortSignal
  ): Promise<void> {
    await pollUntil(
      label,
      async () => {
        const snapshot = await readKeepDueSnapshot(ctx, chains)
        if (await predicate(snapshot)) return true
        await keepChainsDue(ctx, chains, snapshot, signal)
        return false
      },
      timeoutMs,
      intervalMs
    )
  }

  /**
   * {@link pollFor} that keeps `chains` due while it waits ({@link pollUntilKeepingDue}'s
   * read-and-capture form, with the same order: snapshot, then `read` on it, then a pump on the
   * snapshot only while `read` yields nothing). `read` gets the snapshot the pump decides on, so a
   * wait on `epochstate` judges that snapshot instead of reading again.
   *
   * @param ctx - The build context.
   * @param chains - The chains the wait needs to advance.
   * @param label - What is awaited (the timeout message).
   * @param read - Async read given the pass's snapshot (`null` when its read failed); a value
   *   (anything but `null` / `undefined`) ends the wait.
   * @param timeoutMs - Deadline from now (ms).
   * @param intervalMs - Delay between reads (ms).
   * @param signal - Abort signal.
   * @return The first value `read` yields.
   * @throws When the deadline passes before `read` yields a value.
   */
  export async function pollForKeepingDue<C extends ClusterBuildContext, T>(
    ctx: C,
    chains: readonly Constants.OutpostChainCodename[],
    label: string,
    read: (snapshot: PerOutpostChain<SysioContracts.SysioEpochEpochStateType>) => Promise<T>,
    timeoutMs: number,
    intervalMs: number,
    signal: AbortSignal
  ): Promise<T> {
    return pollFor(
      label,
      async () => {
        const snapshot = await readKeepDueSnapshot(ctx, chains),
          value = await read(snapshot)
        if (value == null) await keepChainsDue(ctx, chains, snapshot, signal)
        return value
      },
      timeoutMs,
      intervalMs
    )
  }

  /** A caught error's message, for the pump's and the polls' logs. */
  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  // ── Step: one chain's genesis epoch is decided ───────────────────────────

  /**
   * Whether a chain's `sysio.msgch::outpcons` row records an accepted winner for `epochIndex`
   * or a later epoch — pure.
   *
   * @param row - The chain's `outpcons` row (absent before its first accepted winner).
   * @param epochIndex - The epoch that must be decided.
   * @returns True once the depot accepted a winner for that epoch or a later one.
   */
  export function hasDecidedEpoch(
    row: SysioContracts.SysioMsgchOutpostConsensusEntryType,
    epochIndex: number
  ): boolean {
    return row != null && row.epoch_index >= epochIndex
  }

  /**
   * Whether EVERY outpost chain decided an epoch past its index in `before` — pure: each chain's
   * `sysio.msgch::outpcons` row records an accepted winner for a later epoch
   * ({@link hasDecidedEpoch} of `before + 1`). A chain's epoch `before` may have been decided before
   * the snapshot, so its advance alone can run on that old consensus; a winner for a later epoch
   * answers an envelope the depot built after the snapshot. One chain alone does not satisfy it.
   *
   * @param consensus - Each outpost chain's `outpcons` row (absent before its first accepted winner).
   * @param before - Each outpost chain's `current_epoch_index` at the snapshot.
   * @returns True once every chain decided an epoch after its `before` index.
   */
  export function everyChainDecidedPast(
    consensus: Readonly<PerOutpostChain<SysioContracts.SysioMsgchOutpostConsensusEntryType>>,
    before: Readonly<PerOutpostChain<number>>
  ): boolean {
    return OutpostChainCodenames.every(chain =>
      hasDecidedEpoch(consensus[chain], before[chain] + 1)
    )
  }

  /** Input for {@link planAwaitEpochDecided}. */
  export interface AwaitEpochDecidedInput extends StepInput {
    readonly kind: "EpochAdvanceSteps.AwaitEpochDecidedInput"
    /** The outpost chain whose epoch the gate watches. */
    readonly chain: Constants.OutpostChainCodename
  }

  /**
   * The bootstrap success gate of one outpost chain: wait for its epoch
   * {@link BootstrapDecidedEpochIndex} to be decided ({@link runAwaitEpochDecided}). The poll
   * owns the whole {@link epochAdvanceBudgetMs} (no Step ceiling is needed), so the Report
   * carries the poll's chain-named timeout message rather than a racing Step abort.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param chain - The outpost chain whose epoch the gate watches.
   * @returns The gate step.
   */
  export function planAwaitEpochDecided<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: Constants.OutpostChainCodename
  ): ClusterBuildStep<C, AwaitEpochDecidedInput> {
    return ClusterBuildStep.create<C, AwaitEpochDecidedInput>(
      actor,
      name,
      description,
      options,
      { kind: "EpochAdvanceSteps.AwaitEpochDecidedInput", chain },
      runAwaitEpochDecided
    )
  }

  /**
   * Named runner — poll the chain's `sysio.msgch::outpcons` row until it records a winner for
   * {@link BootstrapDecidedEpochIndex} or later ({@link hasDecidedEpoch}), within
   * {@link epochAdvanceBudgetMs} of the chain. Only that chain's row decides: another chain's
   * consensus does not satisfy it. No traffic is added: the genesis epoch ships without any.
   *
   * @param ctx - The build context.
   * @param input - The chain whose epoch the gate watches.
   * @param signal - Abort signal.
   * @throws When the chain's genesis epoch is not decided by the deadline.
   */
  export async function runAwaitEpochDecided<C extends ClusterBuildContext>(
    ctx: C,
    input: AwaitEpochDecidedInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { chain } = input
    await pollUntil(
      `the ${chain} epoch ${BootstrapDecidedEpochIndex} is decided (sysio.msgch::outpcons)`,
      async () => {
        try {
          return hasDecidedEpoch(
            (await MsgchContractSteps.readOutpostConsensus(ctx))[chain],
            BootstrapDecidedEpochIndex
          )
        } catch (error) {
          log.debug(`[epoch-advance] outpcons read transient: ${errorMessage(error)}`)
          return false
        }
      },
      epochAdvanceBudgetMs(ctx.config, chain),
      ProtocolTiming.EpochVerifyPollIntervalMs
    )
  }

  // ── Wait: one chain decided and idle ─────────────────────────────────────

  /**
   * Whether a chain's current epoch is decided and the chain idle — pure: `outpcons` records the
   * winner of its current epoch ({@link hasDecidedEpoch}) and it has no traffic
   * (`EpochContractSteps.isIdle`). Its outpost has then answered the depot's current envelope and
   * emits its next one only on the depot's next envelope, which needs traffic and then one minimum
   * duration: outpost writes made now all ride that next outpost envelope together.
   *
   * @param state - The chain's `epochstate` row.
   * @param consensus - The chain's `outpcons` row (absent before its first accepted winner).
   * @returns True when the current epoch is decided and the chain has no traffic.
   */
  export function isDecidedAndIdle(
    state: SysioContracts.SysioEpochEpochStateType,
    consensus: SysioContracts.SysioMsgchOutpostConsensusEntryType
  ): boolean {
    return (
      state != null &&
      hasDecidedEpoch(consensus, state.current_epoch_index) &&
      EpochContractSteps.isIdle(state)
    )
  }

  /**
   * Wait until `chain`'s current epoch is decided and the chain idle ({@link isDecidedAndIdle}),
   * within {@link epochAdvanceBudgetMs} of the chain. Adds no traffic: a chain with traffic first
   * advances on its own and its next epoch is decided by its round trip. A read that throws is
   * logged at debug and polled again. The form of a wait whose following outpost writes must share
   * one outpost envelope — waiting for a new epoch instead returns before the outpost has answered
   * it, so writes could straddle that answer.
   *
   * @param ctx - The build context.
   * @param chain - The outpost chain.
   * @param intervalMs - Delay between reads (ms).
   * @throws When the chain is not decided and idle by the deadline.
   */
  export async function awaitDecidedAndIdle<C extends ClusterBuildContext>(
    ctx: C,
    chain: Constants.OutpostChainCodename,
    intervalMs: number
  ): Promise<void> {
    await pollUntil(
      `the ${chain} epoch is decided and the chain idle`,
      async () => {
        try {
          const [states, consensus] = await Promise.all([
            EpochContractSteps.readEpochStates(ctx),
            MsgchContractSteps.readOutpostConsensus(ctx)
          ])
          return isDecidedAndIdle(states[chain], consensus[chain])
        } catch (error) {
          log.debug(`[epoch-advance] decided-and-idle read transient: ${errorMessage(error)}`)
          return false
        }
      },
      epochAdvanceBudgetMs(ctx.config, chain),
      intervalMs
    )
  }

  // ── Wait: every chain decides an epoch past a snapshot ───────────────────

  /**
   * The chains a wait on {@link everyChainDecidedPast} may still give traffic — pure over one poll's
   * `epochstate` and `outpcons` reads: each outpost chain still waiting (its `outpcons` row records
   * no winner past its index in `before`) and still at or below that index. A chain past it has
   * advanced and only waits for that epoch's consensus, which needs no traffic, and a chain decided
   * past it waits for nothing, so traffic to either could only bring an extra advance. A chain
   * without an `epochstate` row is left out, and every chain when either read is missing.
   *
   * @param states - Each outpost chain's `epochstate` row (`EpochContractSteps.readEpochStates`).
   * @param consensus - Each outpost chain's `outpcons` row (`MsgchContractSteps.readOutpostConsensus`).
   * @param before - Each outpost chain's `current_epoch_index` at the snapshot.
   * @returns The chains neither decided nor advanced past `before`, in `OutpostChainCodenames` order.
   */
  export function chainsAwaitingAdvance(
    states: Readonly<PerOutpostChain<SysioContracts.SysioEpochEpochStateType>>,
    consensus: Readonly<PerOutpostChain<SysioContracts.SysioMsgchOutpostConsensusEntryType>>,
    before: Readonly<PerOutpostChain<number>>
  ): Constants.OutpostChainCodename[] {
    return OutpostChainCodenames.filter(
      chain =>
        consensus != null &&
        !hasDecidedEpoch(consensus[chain], before[chain] + 1) &&
        states?.[chain] != null &&
        states[chain].current_epoch_index <= before[chain]
    )
  }

  /**
   * Wait until EVERY outpost chain decided an epoch past its index in `before`
   * ({@link everyChainDecidedPast}: its `sysio.msgch::outpcons` row records a winner for a later
   * epoch), within {@link everyChainAdvanceBudgetMs}. An advance alone is not enough: an epoch
   * decided before the snapshot lets `chkcons` advance the chain on that old consensus, so only a
   * winner for a later epoch proves the outpost answered an envelope built after the snapshot.
   * Each check runs {@link pollUntilKeepingDue}'s order (the `epochstate` snapshot, then the
   * `outpcons` read, then a {@link keepChainsDue} pass while it fails) but pumps only the chains
   * that same check shows still waiting and still at or below their `before` index
   * ({@link chainsAwaitingAdvance}): a chain that has advanced waits for that epoch's consensus
   * without traffic. A read that throws is logged at debug and polled again; a check without its
   * `outpcons` read pumps nothing. Shared by {@link runVerifyEpochIndicesAdvanced} and
   * `ClusterManager.run`'s relaunch liveness gate.
   *
   * @param ctx - The build context.
   * @param before - Each outpost chain's `current_epoch_index` at the snapshot.
   * @param signal - Abort signal.
   * @throws When some chain has not decided an epoch past its index by the deadline.
   */
  export async function awaitEpochIndicesAdvanced<C extends ClusterBuildContext>(
    ctx: C,
    before: Readonly<PerOutpostChain<number>>,
    signal: AbortSignal
  ): Promise<void> {
    await pollUntil(
      `every outpost chain decides an epoch past ${describeOutpostChains(before)} (sysio.msgch::outpcons)`,
      async () => {
        const snapshot = await readKeepDueSnapshot(ctx, OutpostChainCodenames),
          consensus = await MsgchContractSteps.readOutpostConsensus(ctx).catch(error => {
            log.debug(`[epoch-advance] outpcons read transient: ${errorMessage(error)}`)
            return null
          })
        if (consensus != null && everyChainDecidedPast(consensus, before)) return true
        await keepChainsDue(ctx, chainsAwaitingAdvance(snapshot, consensus, before), snapshot, signal)
        return false
      },
      everyChainAdvanceBudgetMs(ctx.config),
      ProtocolTiming.EpochVerifyPollIntervalMs
    )
  }

  // ── Step: record every chain's epoch index ───────────────────────────────

  /** Name prefix of every {@link epochIndicesKey}; the snapshot's name follows it. */
  export const EpochIndicesKeyPrefix = "EpochAdvanceSteps.epochIndices."

  /**
   * The `ctx.outputs` key a snapshot of every chain's epoch index is stored under, one per name,
   * so one scenario can keep several apart.
   *
   * @param snapshotName - The snapshot's name within the scenario.
   * @returns The typed key.
   */
  export function epochIndicesKey(
    snapshotName: string
  ): OutputKey<PerOutpostChain<number>> {
    return outputKey<PerOutpostChain<number>>(
      `${EpochIndicesKeyPrefix}${snapshotName}`,
      `every outpost chain's current_epoch_index, recorded as "${snapshotName}"`
    )
  }

  /** Input for {@link planRecordEpochIndices}. */
  export interface RecordEpochIndicesInput extends StepInput {
    readonly kind: "EpochAdvanceSteps.RecordEpochIndicesInput"
    /** The name the snapshot is stored under ({@link epochIndicesKey}). */
    readonly snapshotName: string
  }

  /**
   * Record every outpost chain's `current_epoch_index` now under {@link epochIndicesKey} — a
   * read, carried by a Step because a later {@link planVerifyEpochIndicesAdvanced} compares
   * against it. Every chain must have started its consensus epoch.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param snapshotName - The name the snapshot is stored under.
   * @returns The record step.
   */
  export function planRecordEpochIndices<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    snapshotName: string
  ): ClusterBuildStep<C, RecordEpochIndicesInput> {
    return ClusterBuildStep.create<C, RecordEpochIndicesInput>(
      actor,
      name,
      description,
      options,
      { kind: "EpochAdvanceSteps.RecordEpochIndicesInput", snapshotName },
      runRecordEpochIndices
    )
  }

  /**
   * Named runner — read every chain's index, assert each has started, store the snapshot.
   *
   * @param ctx - The build context.
   * @param input - The snapshot's name.
   * @param signal - Abort signal.
   * @throws When a chain's consensus epoch has not started (index 0): advancing past 0 proves
   *   only its genesis advance, never circulation.
   */
  export async function runRecordEpochIndices<C extends ClusterBuildContext>(
    ctx: C,
    input: RecordEpochIndicesInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const indices = await EpochContractSteps.readCurrentEpochIndices(ctx)
    OutpostChainCodenames.forEach(chain =>
      Assert.ok(
        indices[chain] >= 1,
        `EpochAdvanceSteps: the ${chain} consensus epoch has not started — the bootstrap's EpochBootstrap must precede the snapshot`
      )
    )
    ctx.outputs.set(epochIndicesKey(input.snapshotName), indices)
  }

  // ── Step: verify every chain decided an epoch past the snapshot ──────────

  /** Input for {@link planVerifyEpochIndicesAdvanced}. */
  export interface VerifyEpochIndicesAdvancedInput extends StepInput {
    readonly kind: "EpochAdvanceSteps.VerifyEpochIndicesAdvancedInput"
    /** The snapshot every chain must decide an epoch past ({@link epochIndicesKey}). */
    readonly snapshotName: string
  }

  /**
   * Assert every outpost chain decides an epoch past its index in a recorded snapshot
   * ({@link awaitEpochIndicesAdvanced}, which keeps each chain due until it advances): a poll, so
   * it returns the moment the slowest chain's later epoch is decided. Pair it with
   * `ProtocolTiming.pollStepOptions(everyChainAdvanceBudgetMs(config))` for the Step's ceiling.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param snapshotName - The snapshot every chain must decide an epoch past.
   * @returns The verify step.
   */
  export function planVerifyEpochIndicesAdvanced<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    snapshotName: string
  ): ClusterBuildStep<C, VerifyEpochIndicesAdvancedInput> {
    return ClusterBuildStep.create<C, VerifyEpochIndicesAdvancedInput>(
      actor,
      name,
      description,
      options,
      { kind: "EpochAdvanceSteps.VerifyEpochIndicesAdvancedInput", snapshotName },
      runVerifyEpochIndicesAdvanced
    )
  }

  /**
   * Named runner — read the snapshot back and wait for every chain to decide an epoch past it,
   * keeping each chain due until it advances.
   *
   * @param ctx - The build context.
   * @param input - The snapshot's name.
   * @param signal - Abort signal.
   * @throws When the snapshot was never recorded, or a chain has not decided an epoch past it by
   *   the deadline.
   */
  export async function runVerifyEpochIndicesAdvanced<C extends ClusterBuildContext>(
    ctx: C,
    input: VerifyEpochIndicesAdvancedInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await awaitEpochIndicesAdvanced(
      ctx,
      ctx.outputs.assert(epochIndicesKey(input.snapshotName)),
      signal
    )
  }
}
