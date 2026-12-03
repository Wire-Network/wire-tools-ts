import Assert from "node:assert"

import { SysioContracts } from "@wireio/sdk-core"
import { getLogger } from "@wireio/shared"

import {
  OutpostChainCodename,
  OutpostChainCodenames,
  type PerOutpostChain
} from "@wireio/cluster-tool-shared"
import {
  ClusterBuildStep,
  MinBatchOperatorGroups,
  Steps,
  outputKey,
  type ClusterBuildContext,
  type ClusterBuildStepOptions,
  type OutputKey,
  type Report,
  type StepInput
} from "@wireio/cluster-tool"

import { FixedBatchOpGroupScenarioConstants as Constants } from "../FixedBatchOpGroupScenarioConstants.js"

const log = getLogger(__filename)

/**
 * The fixed-batch-op-group scenario's Steps: the checks and waits over each outpost chain's fixed
 * schedule (`sysio.epoch::epochstate`). A fixed schedule keeps its one group across advances; once
 * a member leaves the serving pool, the next advance announces the replacement group
 * (`next_group`) while the old group stays on duty, and the advance after puts it on duty: the
 * replacement serves the epoch right after the one it was announced in. Waits
 * that need an advance keep their chain due (`EpochAdvanceSteps.pollUntilKeepingDue`). Steps carry
 * durable operator labels; runners resolve their accounts from `ctx.keyStore`. Every pure check is
 * exported on its own so the unit tests drive it without a chain.
 */
export namespace FixedBatchOpGroupSteps {
  // ── Pure checks ───────────────────────────────────────────────────────────

  /**
   * Whether two groups seat the same accounts, in any order — pure.
   *
   * @param group - A group's accounts.
   * @param expected - The accounts it must seat.
   * @returns True when both hold exactly the same accounts.
   */
  export function sameMembers(group: readonly string[], expected: readonly string[]): boolean {
    const sortedExpected = [...expected].sort()
    return (
      group.length === sortedExpected.length &&
      [...group].sort().every((account, index) => account === sortedExpected[index])
    )
  }

  /**
   * Assert one chain's schedule is a fixed schedule holding `group` — pure: one group in its window,
   * seating exactly `group`, no announced group, and `standby` seated nowhere.
   *
   * @param state - The chain's `epochstate` row.
   * @param chain - The outpost chain, for the messages.
   * @param group - The accounts the group must seat.
   * @param standby - An account the schedule must not seat.
   * @throws When any of the above does not hold.
   */
  export function assertGroupHolds(
    state: SysioContracts.SysioEpochEpochStateType,
    chain: OutpostChainCodename,
    group: readonly string[],
    standby: string
  ): void {
    Assert.ok(state != null, `the ${chain} chain has no epochstate row`)
    Assert.strictEqual(
      state.batch_op_groups.length,
      MinBatchOperatorGroups,
      `the ${chain} schedule holds ${state.batch_op_groups.length} groups, not a fixed schedule's one`
    )
    Assert.ok(
      sameMembers(state.batch_op_groups[0], group),
      `the ${chain} group on duty is [${state.batch_op_groups[0].join(", ")}], expected [${group.join(", ")}]`
    )
    Assert.deepStrictEqual(
      state.next_group,
      [],
      `the ${chain} schedule announced [${state.next_group.join(", ")}] with no member gone`
    )
    Assert.ok(
      !Steps.contracts.sysio.epoch.isSeated(state, standby),
      `the ${chain} schedule seats the standby ${standby}`
    )
  }

  /**
   * Whether one chain's fixed schedule announced `next` one advance ahead — pure: `next_group`
   * seats exactly `next`. An announcement precedes the duty it names, so the group on duty must
   * still be `current` then.
   *
   * @param state - The chain's `epochstate` row (absent while unread).
   * @param chain - The outpost chain, for the message.
   * @param current - The accounts of the group on duty.
   * @param next - The accounts the announcement must seat.
   * @returns True once `next` is announced.
   * @throws When `next` is announced while another group is on duty.
   */
  export function isAnnouncedAhead(
    state: SysioContracts.SysioEpochEpochStateType,
    chain: OutpostChainCodename,
    current: readonly string[],
    next: readonly string[]
  ): boolean {
    if (state == null || !sameMembers(state.next_group, next)) return false
    Assert.ok(
      sameMembers(state.batch_op_groups[0] ?? [], current),
      `the ${chain} schedule announced [${next.join(", ")}] while [${(state.batch_op_groups[0] ?? []).join(", ")}] ` +
        `is on duty, not [${current.join(", ")}]`
    )
    return true
  }

  /**
   * Whether `group` is on duty on one chain's fixed schedule with nothing announced — pure.
   *
   * @param state - The chain's `epochstate` row (absent while unread).
   * @param group - The accounts the group on duty must seat.
   * @returns True once the one group seats exactly `group` and `next_group` is empty.
   */
  export function isOnDuty(
    state: SysioContracts.SysioEpochEpochStateType,
    group: readonly string[]
  ): boolean {
    return (
      state != null &&
      state.batch_op_groups.length === MinBatchOperatorGroups &&
      sameMembers(state.batch_op_groups[0], group) &&
      state.next_group.length === 0
    )
  }

  /**
   * Whether the group announced in `announcedEpoch` took duty on one chain's fixed schedule in the
   * epoch right after it — pure. The first read past `announcedEpoch` decides: it must be epoch
   * `announcedEpoch + 1` with `group` on duty and nothing announced ({@link isOnDuty}).
   *
   * @param state - The chain's `epochstate` row (absent while unread).
   * @param chain - The outpost chain, for the messages.
   * @param group - The accounts of the announced group.
   * @param announcedEpoch - The epoch the group was announced in ({@link announcedEpochKey}).
   * @returns False while the chain is still in `announcedEpoch`; true once the group took duty in
   *   the epoch after it.
   * @throws When the first read past `announcedEpoch` is a later epoch, or shows another group on
   *   duty or an announcement.
   */
  export function isOnDutyAfterAnnouncement(
    state: SysioContracts.SysioEpochEpochStateType,
    chain: OutpostChainCodename,
    group: readonly string[],
    announcedEpoch: number
  ): boolean {
    if (state == null || state.current_epoch_index <= announcedEpoch) return false
    const dutyEpoch = announcedEpoch + 1
    Assert.strictEqual(
      state.current_epoch_index,
      dutyEpoch,
      `the ${chain} schedule announced [${group.join(", ")}] in epoch ${announcedEpoch}, but the first read ` +
        `past it is epoch ${state.current_epoch_index}: epoch ${dutyEpoch} went unobserved`
    )
    Assert.ok(
      isOnDuty(state, group),
      `in ${chain} epoch ${dutyEpoch}, the one after the announcement, [${(state.batch_op_groups[0] ?? []).join(", ")}] ` +
        `is on duty with [${state.next_group.join(", ")}] announced, not [${group.join(", ")}] with nothing announced`
    )
    return true
  }

  /** Name prefix of every {@link announcedEpochKey}; the chain follows it. */
  export const AnnouncedEpochKeyPrefix = "FixedBatchOpGroupSteps.announcedEpoch."

  /**
   * The `ctx.outputs` key the epoch one chain's fixed schedule announced its replacement group in
   * (`current_epoch_index` while `next_group` holds it) is stored under, one per chain.
   *
   * @param chain - The outpost chain.
   * @returns The typed key.
   */
  export function announcedEpochKey(chain: OutpostChainCodename): OutputKey<number> {
    return outputKey<number>(
      `${AnnouncedEpochKeyPrefix}${chain}`,
      `the epoch the ${chain} fixed schedule announced its replacement group in`
    )
  }

  /**
   * The on-chain accounts of durable operator labels, from `ctx.keyStore`.
   *
   * @param ctx - The build context.
   * @param labels - The operators' labels.
   * @returns Their accounts, in `labels` order.
   */
  export function accountsOf(ctx: ClusterBuildContext, labels: readonly string[]): string[] {
    return labels.map(label => ctx.keyStore.assertOperator(label).account)
  }

  /**
   * Every outpost chain's `epochstate` row, or `null` when the read fails (logged): a poll retries.
   *
   * @param ctx - The build context.
   * @returns The rows, or `null`.
   */
  async function tryReadEpochStates(
    ctx: ClusterBuildContext
  ): Promise<PerOutpostChain<SysioContracts.SysioEpochEpochStateType>> {
    try {
      return await Steps.contracts.sysio.epoch.readEpochStates(ctx)
    } catch (error) {
      log.debug(
        `[fixed-batch-op-group] epochstate read transient: ${error instanceof Error ? error.message : String(error)}`
      )
      return null
    }
  }

  /**
   * The budget of a wait on one advance of `chain` (ms): its epoch-advance budget.
   *
   * @param ctx - The build context.
   * @param chain - The outpost chain.
   * @returns The budget (ms).
   */
  function advanceBudgetMs(ctx: ClusterBuildContext, chain: OutpostChainCodename): number {
    return Steps.epochAdvance.epochAdvanceBudgetMs(ctx.config, chain)
  }

  // ── Step: the fixed group holds ───────────────────────────────────────────

  /** Input for {@link planVerifyGroupHolds}. */
  export interface GroupHoldsInput extends StepInput {
    readonly kind: "FixedBatchOpGroupSteps.GroupHoldsInput"
    /** Labels of the operators the one group must seat. */
    readonly groupLabels: readonly string[]
    /** Label of an operator the schedule must seat nowhere. */
    readonly standbyLabel: string
  }

  /**
   * Verify every outpost chain runs a fixed schedule whose one group seats exactly the operators of
   * `groupLabels`, with nothing announced and the operator of `standbyLabel` seated nowhere
   * ({@link assertGroupHolds}).
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param groupLabels - Labels of the operators the group must seat.
   * @param standbyLabel - Label of the operator the schedule must not seat.
   * @returns The verify step.
   */
  export function planVerifyGroupHolds<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    groupLabels: readonly string[],
    standbyLabel: string
  ): ClusterBuildStep<C, GroupHoldsInput> {
    return ClusterBuildStep.create<C, GroupHoldsInput>(
      actor,
      name,
      description,
      options,
      { kind: "FixedBatchOpGroupSteps.GroupHoldsInput", groupLabels, standbyLabel },
      runVerifyGroupHolds
    )
  }

  /**
   * Named runner — one `epochstate` read, then {@link assertGroupHolds} for every outpost chain.
   *
   * @param ctx - The build context.
   * @param input - The group's and the standby's labels.
   * @param signal - Abort signal.
   * @throws When a chain's schedule is not the expected fixed group.
   */
  export async function runVerifyGroupHolds<C extends ClusterBuildContext>(
    ctx: C,
    input: GroupHoldsInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const states = await Steps.contracts.sysio.epoch.readEpochStates(ctx),
      group = accountsOf(ctx, input.groupLabels),
      [standby] = accountsOf(ctx, [input.standbyLabel])
    OutpostChainCodenames.forEach(chain => assertGroupHolds(states[chain], chain, group, standby))
  }

  // ── Step: one chain announces the replacement group ───────────────────────

  /** Input for {@link planAwaitGroupAnnounced}. */
  export interface GroupAnnouncedInput extends StepInput {
    readonly kind: "FixedBatchOpGroupSteps.GroupAnnouncedInput"
    /** The outpost chain. */
    readonly chain: OutpostChainCodename
    /** Labels of the operators of the group on duty. */
    readonly currentLabels: readonly string[]
    /** Labels of the operators the announced group must seat. */
    readonly nextLabels: readonly string[]
  }

  /**
   * Wait, keeping `chain` due, until its fixed schedule announces the group of `nextLabels`
   * (`epochstate.next_group`) while the group of `currentLabels` stays on duty
   * ({@link isAnnouncedAhead}), and record the epoch it announced it in under
   * {@link announcedEpochKey}. Pair it with
   * `ProtocolTiming.pollStepOptions(EpochAdvanceSteps.epochAdvanceBudgetMs(config, chain))`.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param chain - The outpost chain.
   * @param currentLabels - Labels of the operators of the group on duty.
   * @param nextLabels - Labels of the operators the announced group must seat.
   * @returns The await step.
   */
  export function planAwaitGroupAnnounced<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: OutpostChainCodename,
    currentLabels: readonly string[],
    nextLabels: readonly string[]
  ): ClusterBuildStep<C, GroupAnnouncedInput> {
    return ClusterBuildStep.create<C, GroupAnnouncedInput>(
      actor,
      name,
      description,
      options,
      { kind: "FixedBatchOpGroupSteps.GroupAnnouncedInput", chain, currentLabels, nextLabels },
      runAwaitGroupAnnounced
    )
  }

  /**
   * Named runner — poll the chain's `epochstate`, keeping it due, until the announcement holds, then
   * store the epoch of the read that showed it.
   *
   * @param ctx - The build context.
   * @param input - The chain and both groups' labels.
   * @param signal - Abort signal.
   * @throws When the announcement does not come within the chain's epoch-advance budget, or comes
   *   while another group is on duty.
   */
  export async function runAwaitGroupAnnounced<C extends ClusterBuildContext>(
    ctx: C,
    input: GroupAnnouncedInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { chain } = input,
      current = accountsOf(ctx, input.currentLabels),
      next = accountsOf(ctx, input.nextLabels),
      announced = await Steps.epochAdvance.pollForKeepingDue(
        ctx,
        [chain],
        `the ${chain} schedule announces [${next.join(", ")}] while [${current.join(", ")}] is on duty`,
        async () => {
          const state = (await tryReadEpochStates(ctx))?.[chain]
          return isAnnouncedAhead(state, chain, current, next) ? state : null
        },
        advanceBudgetMs(ctx, chain),
        Constants.PollIntervalMs,
        signal
      )
    log.info(
      `[fixed-batch-op-group] the ${chain} schedule announced [${next.join(", ")}] in epoch ${announced.current_epoch_index}`
    )
    ctx.outputs.set(announcedEpochKey(chain), announced.current_epoch_index)
  }

  // ── Step: the announced group takes duty on one chain ─────────────────────

  /** Input for {@link planAwaitGroupOnDuty}. */
  export interface GroupOnDutyInput extends StepInput {
    readonly kind: "FixedBatchOpGroupSteps.GroupOnDutyInput"
    /** The outpost chain. */
    readonly chain: OutpostChainCodename
    /** Labels of the operators the group on duty must seat. */
    readonly groupLabels: readonly string[]
  }

  /**
   * Wait, keeping `chain` due, until its fixed schedule advances past the epoch
   * {@link planAwaitGroupAnnounced} recorded the announcement of the group of `groupLabels` in
   * ({@link announcedEpochKey}), and require that group on duty, with nothing announced, in the
   * epoch right after it ({@link isOnDutyAfterAnnouncement}). Pair it with
   * `ProtocolTiming.pollStepOptions(EpochAdvanceSteps.epochAdvanceBudgetMs(config, chain))`.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param chain - The outpost chain.
   * @param groupLabels - Labels of the operators the group on duty must seat.
   * @returns The await step.
   */
  export function planAwaitGroupOnDuty<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: OutpostChainCodename,
    groupLabels: readonly string[]
  ): ClusterBuildStep<C, GroupOnDutyInput> {
    return ClusterBuildStep.create<C, GroupOnDutyInput>(
      actor,
      name,
      description,
      options,
      { kind: "FixedBatchOpGroupSteps.GroupOnDutyInput", chain, groupLabels },
      runAwaitGroupOnDuty
    )
  }

  /**
   * Named runner — poll the chain's `epochstate`, keeping it due, until it advances past the
   * recorded announcement epoch, then require the group on duty in the epoch after it.
   *
   * @param ctx - The build context.
   * @param input - The chain and the group's labels.
   * @param signal - Abort signal.
   * @throws When no announcement epoch was recorded for the chain, when the chain does not advance
   *   past it within the chain's epoch-advance budget, or when the epoch after it is unobserved or
   *   has another group on duty.
   */
  export async function runAwaitGroupOnDuty<C extends ClusterBuildContext>(
    ctx: C,
    input: GroupOnDutyInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { chain } = input,
      group = accountsOf(ctx, input.groupLabels),
      announcedEpoch = ctx.outputs.assert(announcedEpochKey(chain))
    await Steps.epochAdvance.pollUntilKeepingDue(
      ctx,
      [chain],
      `[${group.join(", ")}] takes duty on the ${chain} fixed schedule in epoch ${announcedEpoch + 1}, ` +
        `the one after its announcement`,
      async () =>
        isOnDutyAfterAnnouncement((await tryReadEpochStates(ctx))?.[chain], chain, group, announcedEpoch),
      advanceBudgetMs(ctx, chain),
      Constants.PollIntervalMs,
      signal
    )
  }
}
