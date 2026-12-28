import { existsSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import Bluebird from "bluebird"
import { match } from "ts-pattern"
import { eachSeries, setLongTimeout, type LongTimeout } from "../utils/asyncUtils.js"
import { pollUntil } from "./StepTools.js"
import { Report } from "../report/Report.js"
import { StepExtraRecorder } from "../report/tools/StepExtraRecorder.js"
import type { ClusterBuildContext } from "./ClusterBuildContext.js"
import {
  ClusterBuildPhaseBase,
  type ClusterBuildParent
} from "./ClusterBuildPhaseBase.js"
import { ClusterBuildStep, type ClusterBuildTaskOptions } from "./ClusterBuildStep.js"

/** Per-phase tuning (extends the shared base). `timeoutMs` is applied to each
 *  step lacking its own. */
export interface ClusterBuildPhaseOptions extends ClusterBuildTaskOptions {
  /** Run steps concurrently (shared AbortController) instead of in series. */
  parallelize?: boolean
  /**
   * Max steps in flight when `parallelize` — the Bluebird `map` concurrency.
   * Defaults to {@link ClusterBuildPhase.UnboundedConcurrency} (every step at
   * once, matching a bare `Promise.all`). Bound it when the steps contend for a
   * shared external resource that degrades under a thundering herd — see
   * {@link ClusterBuildPhaseGroupOptions.concurrency} for the motivating case.
   */
  concurrency?: number
}

/**
 * A phase — a GROUP of STEPS; a step is one unit of work. Built by the
 * {@link ClusterBuildPhase.create} factory (never `new`), generic over the
 * context `C`; the factory self-registers on the owning {@link ClusterBuildParent}
 * (`parent.push(this)`) and adopts its context. Steps run sequentially, or in
 * parallel when `options.parallelize` — a shared {@link AbortController} (linked
 * to the parent `signal`) short-circuits the remainder (sequential) / cancels
 * in-flight siblings (parallel) on the first failure. Steps never throw out of
 * here: each becomes a {@link Report.StepResult}.
 */
export class ClusterBuildPhase<
  C extends ClusterBuildContext = ClusterBuildContext
> extends ClusterBuildPhaseBase<C> {
  private readonly stepList: ClusterBuildStep.Any<C>[] = []

  private constructor(
    context: C,
    name: string,
    description: string,
    readonly options: ClusterBuildPhaseOptions
  ) {
    super(context, name, description)
  }

  /**
   * Factory — specify the context generic on the phase
   * (`ClusterBuildPhase.create<MyFlowContext>(parent, …)`); steps infer `C` when
   * added inline. Self-registers on `parent` (the build root or an enclosing group).
   */
  static create<C extends ClusterBuildContext = ClusterBuildContext>(
    parent: ClusterBuildParent<C>,
    name: string,
    description: string,
    steps: ClusterBuildStep.Any<C>[] = [],
    options: ClusterBuildPhaseOptions = {}
  ): ClusterBuildPhase<C> {
    const phase = new ClusterBuildPhase<C>(parent.context, name, description, options)
    phase.push(...steps)
    parent.push(phase)
    return phase
  }

  /** Externally read-only view of the registered steps. */
  get steps(): ReadonlyArray<ClusterBuildStep.Any<C>> {
    return this.stepList
  }

  /** Append step definitions (chainable). */
  push(...steps: ClusterBuildStep.Any<C>[]): this {
    this.stepList.push(...steps)
    return this
  }

  /**
   * Run every step and assemble a single {@link Report.Phase} node (returned
   * as a one-element array to satisfy the {@link ClusterBuildPhaseBase}
   * contract). Sequential by default; parallel when `options.parallelize`. A
   * pre-aborted `signal` skips every step.
   */
  async run(signal: AbortSignal): Promise<Report.Node[]> {
    const builder = new Report.PhaseBuilder(this.name, this.description, Date.now()),
      controller = new AbortController(),
      onAbort = () => controller.abort()
    if (signal.aborted) controller.abort()
    else signal.addEventListener("abort", onAbort, { once: true })
    try {
      await match(this.options.parallelize ?? false)
        .with(true, async () => {
          const results = await Bluebird.map(
            this.stepList,
            step => this.runStep(step, controller),
            {
              concurrency:
                this.options.concurrency ?? ClusterBuildPhase.UnboundedConcurrency
            }
          )
          builder.push(...results)
        })
        .with(false, () =>
          eachSeries(this.stepList, async step =>
            builder.push(await this.runStep(step, controller))
          )
        )
        .exhaustive()
    } finally {
      signal.removeEventListener("abort", onAbort)
    }
    const phase = builder.build()
    // Record the finished phase on the shared context BEFORE returning it: the
    // caller nests it into a group node that only reaches the root Report when
    // the whole top-level child returns, so this flat list is the only narrative
    // a run killed mid-group leaves behind (see `ClusterBuildContext.completedPhases`).
    this.context.completedPhases.push(phase)
    const clusterPath = this.context.config?.clusterPath
    if (this.context.trackBootstrapProgress && !controller.signal.aborted &&
        clusterPath && existsSync(join(clusterPath, "cluster-config.json"))) {
      const destination = join(clusterPath, "bootstrap-progress.json")
      const temporary = destination + ".tmp"
      writeFileSync(temporary, JSON.stringify({
        completedPhases: this.context.completedPhases.length,
        completedAt: Date.now()
      }))
      renameSync(temporary, destination)
    }
    return [phase]
  }

  /**
   * Run one step under the shared controller. Abort-aware (an earlier sibling's
   * failure → `skipped`), timed, and total: it resolves to a StepResult and never
   * rejects, aborting the controller on failure so the phase short-circuits.
   */
  private async runStep(
    step: ClusterBuildStep.Any<C>,
    controller: AbortController
  ): Promise<Report.StepResult> {
    if (controller.signal.aborted) {
      this.context.log.info(
        `↷ Abort signalled by an earlier failure — step "${step.name}" will not be executed (skipped)`
      )
      return Report.StepResult.skipped(step)
    }

    const startedAt = performance.now()
    // One recorder per step: client wrappers record every action/tx/CLI call
    // into it via AsyncLocalStorage, landing in `StepResult.extra`. Parallel
    // steps each get their own async scope, so captures never cross steps.
    const recorder = new StepExtraRecorder()
    this.context.log.info(`▶ ${step.actor}: ${step.description}`)
    try {
      await StepExtraRecorder.runWith(recorder, () =>
        runWithTimeout(
          signal => step.runner(this.context, step.input, signal),
          // Step ceilings are wall-clock constants calibrated like the poll
          // budgets — the flow-wide timing scale applies to BOTH (run
          // 28691422161: deploy-solana crossed its 180s ceiling under a
          // co-running heavy flow while every poll was scaled).
          scaledTimeoutMs(step.options.timeoutMs ?? this.options.timeoutMs ?? null),
          controller
        )
      )
      return Report.StepResult.ok(
        step,
        performance.now() - startedAt,
        recorder.toExtra() ?? StepExtraRecorder.fallbackExtra(step.description)
      )
    } catch (error) {
      controller.abort() // first-error: cancel siblings / skip the rest
      this.context.log.error(
        `✖ ${step.name}: ${error instanceof Error ? error.message : String(error)}`
      )
      return Report.StepResult.failed(
        step,
        performance.now() - startedAt,
        error,
        recorder.toExtra() ?? StepExtraRecorder.fallbackExtra(step.description)
      )
    }
  }
}

/**
 * Race a step body against its timeout while threading the phase's AbortSignal.
 * A `null` budget means "no timeout". The body receives the signal so a
 * well-behaved step can bail cooperatively. The timer is a {@link setLongTimeout},
 * so a ceiling past Node's 32-bit timer limit still fires on time.
 */
function runWithTimeout(
  body: (signal: AbortSignal) => Promise<void>,
  timeoutMs: number | null,
  controller: AbortController
): Promise<void> {
  if (!timeoutMs) return body(controller.signal)
  let timeout: LongTimeout
  const timer = new Promise<never>((_resolve, reject) => {
    timeout = setLongTimeout(() => {
      controller.abort()
      reject(new Error(`step exceeded ${timeoutMs}ms`))
    }, timeoutMs)
    controller.signal.addEventListener("abort", () => timeout.clear(), {
      once: true
    })
  })
  // Settling the race MUST disarm the timer: a stale timeout left over from a
  // completed step would later fire and abort the SHARED phase controller,
  // silently skipping every remaining step in the phase.
  return Promise.race([body(controller.signal), timer]).finally(() =>
    timeout.clear()
  )
}

/** A step/phase ceiling multiplied by the flow-wide timing scale (null passes through). */
function scaledTimeoutMs(timeoutMs: number | null): number {
  return timeoutMs != null ? Math.round(timeoutMs * pollUntil.timeoutScale()) : null
}

export namespace ClusterBuildPhase {
  /**
   * Every step in flight at once — the `concurrency` default, preserving the
   * `Promise.all` semantics parallelized phases had before the option existed.
   */
  export const UnboundedConcurrency = Infinity
}
