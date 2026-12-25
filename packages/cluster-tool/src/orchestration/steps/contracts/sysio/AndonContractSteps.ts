import { SysioContracts } from "@wireio/sdk-core"
import { Report } from "../../../../report/Report.js"
import { ClusterBuildContext } from "../../../ClusterBuildContext.js"
import {
  ClusterBuildStep,
  type ClusterBuildStepOptions
} from "../../../ClusterBuildStep.js"
import type { StepInput } from "../../../StepRunner.js"

const { SysioContractName, SysioContractAccount } = SysioContracts

/**
 * Steps for `sysio.andon` actions — the depot's emergency stop (the Andon cord).
 *
 * Pull and clear declare their linked native permissions. The signer must satisfy
 * the delegated authority configured during bootstrap.
 */
export namespace AndonContractSteps {
  /** Native child permissions linked to the corresponding Andon action. */
  export enum Permission {
    pull = "pull",
    clear = "clear"
  }

  /**
   * The account-creation cord's actions (`pullacct(reason)`, `clearacct(note)`).
   * They share the custody cord's authority: each is linked to an existing
   * {@link Permission}, never one of its own.
   */
  export enum AccountCreationAction {
    pullacct = "pullacct",
    clearacct = "clearacct"
  }

  /** The existing {@link Permission} each account-creation action is linked to. */
  export const AccountCreationActionPermission: Readonly<
    Record<AccountCreationAction, Permission>
  > = {
    [AccountCreationAction.pullacct]: Permission.pull,
    [AccountCreationAction.clearacct]: Permission.clear
  }

  /** Input for {@link planPull} — the generated `sysio.andon::pull` data. */
  export interface PullInput extends StepInput {
    readonly kind: "AndonContractSteps.PullInput"
    readonly data: SysioContracts.SysioAndonPullAction
  }

  /**
   * `sysio.andon::pull` — pull the cord: every contract that reads it stops
   * moving funds out until it is cleared. Authorized by the delegated pull permission.
   */
  export function planPull<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioAndonPullAction
  ): ClusterBuildStep<C, PullInput> {
    return ClusterBuildStep.create<C, PullInput>(
      actor,
      name,
      description,
      options,
      { kind: "AndonContractSteps.PullInput", data },
      runPull
    )
  }

  /** Named runner — `sysio.andon::pull`, declaring the linked pull permission. */
  export async function runPull<C extends ClusterBuildContext>(
    ctx: C,
    input: PullInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.andon)
      .actions.pull.invoke(input.data, {
        authorization: [
          {
            actor: SysioContractAccount[SysioContractName.andon],
            permission: Permission.pull
          }
        ]
      })
  }

  /** Input for {@link planClear} — the generated `sysio.andon::clear` data. */
  export interface ClearInput extends StepInput {
    readonly kind: "AndonContractSteps.ClearInput"
    readonly data: SysioContracts.SysioAndonClearAction
  }

  /**
   * `sysio.andon::clear` — clear the cord. Authorized by the delegated clear permission.
   */
  export function planClear<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioAndonClearAction
  ): ClusterBuildStep<C, ClearInput> {
    return ClusterBuildStep.create<C, ClearInput>(
      actor,
      name,
      description,
      options,
      { kind: "AndonContractSteps.ClearInput", data },
      runClear
    )
  }

  /** Named runner — `sysio.andon::clear`, declaring the linked clear permission. */
  export async function runClear<C extends ClusterBuildContext>(
    ctx: C,
    input: ClearInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.andon)
      .actions.clear.invoke(input.data, {
        authorization: [
          {
            actor: SysioContractAccount[SysioContractName.andon],
            permission: Permission.clear
          }
        ]
      })
  }

  /** Input for {@link planPullacct} — the generated `sysio.andon::pullacct` data. */
  export interface PullacctInput extends StepInput {
    readonly kind: "AndonContractSteps.PullacctInput"
    readonly data: SysioContracts.SysioAndonPullacctAction
  }

  /**
   * `sysio.andon::pullacct` — pull the account-creation cord: `sysio.roa::newuser`
   * is refused until it is cleared. Authorized by the delegated pull permission
   * the action is linked to ({@link AccountCreationActionPermission}).
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param data - The pull's reason.
   * @returns The definition step.
   */
  export function planPullacct<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioAndonPullacctAction
  ): ClusterBuildStep<C, PullacctInput> {
    return ClusterBuildStep.create<C, PullacctInput>(
      actor,
      name,
      description,
      options,
      { kind: "AndonContractSteps.PullacctInput", data },
      runPullacct
    )
  }

  /**
   * Named runner — `sysio.andon::pullacct`, declaring the pull permission it is
   * linked to.
   *
   * @param ctx - The build context.
   * @param input - The pull's reason.
   * @param signal - The step's cancellation.
   */
  export async function runPullacct<C extends ClusterBuildContext>(
    ctx: C,
    input: PullacctInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.andon)
      .actions.pullacct.invoke(input.data, {
        authorization: [
          {
            actor: SysioContractAccount[SysioContractName.andon],
            permission:
              AccountCreationActionPermission[AccountCreationAction.pullacct]
          }
        ]
      })
  }

  /** Input for {@link planClearacct} — the generated `sysio.andon::clearacct` data. */
  export interface ClearacctInput extends StepInput {
    readonly kind: "AndonContractSteps.ClearacctInput"
    readonly data: SysioContracts.SysioAndonClearacctAction
  }

  /**
   * `sysio.andon::clearacct` — clear the account-creation cord, restarting
   * `sysio.roa`'s rate window. Authorized by the delegated clear permission the
   * action is linked to ({@link AccountCreationActionPermission}).
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param data - The clear's note.
   * @returns The definition step.
   */
  export function planClearacct<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioAndonClearacctAction
  ): ClusterBuildStep<C, ClearacctInput> {
    return ClusterBuildStep.create<C, ClearacctInput>(
      actor,
      name,
      description,
      options,
      { kind: "AndonContractSteps.ClearacctInput", data },
      runClearacct
    )
  }

  /**
   * Named runner — `sysio.andon::clearacct`, declaring the clear permission it
   * is linked to.
   *
   * @param ctx - The build context.
   * @param input - The clear's note.
   * @param signal - The step's cancellation.
   */
  export async function runClearacct<C extends ClusterBuildContext>(
    ctx: C,
    input: ClearacctInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.andon)
      .actions.clearacct.invoke(input.data, {
        authorization: [
          {
            actor: SysioContractAccount[SysioContractName.andon],
            permission:
              AccountCreationActionPermission[AccountCreationAction.clearacct]
          }
        ]
      })
  }
}
