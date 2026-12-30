import { SYSIO_PAYER_NAME, SysioContracts } from "@wireio/sdk-core"
import { WireClient } from "../../../../clients/wire/WireClient.js"
import { Report } from "../../../../report/Report.js"
import { ClusterBuildContext } from "../../../ClusterBuildContext.js"
import {
  ClusterBuildStep,
  type ClusterBuildStepOptions
} from "../../../ClusterBuildStep.js"
import type { StepInput } from "../../../StepRunner.js"

const { SysioContractName } = SysioContracts

/** Steps for `sysio.roa` (resource-owner allocation) actions. */
export namespace RoaContractSteps {
  /** Input for {@link planActivateroa} — the generated `roa::activateroa` data. */
  export interface ActivateroaInput extends StepInput {
    readonly kind: "RoaContractSteps.ActivateroaInput"
    readonly data: SysioContracts.SysioRoaActivateroaAction
  }

  /** `sysio.roa::activateroa` — activate ROA (seeds the sysio pool, makes sysio.* accounts finite). */
  export function planActivateroa<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioRoaActivateroaAction
  ): ClusterBuildStep<C, ActivateroaInput> {
    return ClusterBuildStep.create<C, ActivateroaInput>(
      actor,
      name,
      description,
      options,
      { kind: "RoaContractSteps.ActivateroaInput", data },
      runActivateroa
    )
  }

  /** Named runner — `sysio.roa::activateroa`. */
  export async function runActivateroa<C extends ClusterBuildContext>(
    ctx: C,
    input: ActivateroaInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.roa)
      .actions.activateroa.invoke(input.data)
  }

  /** Input for {@link planNewnameduser} — the generated `roa::newnameduser` data. */
  export interface NewnameduserInput extends StepInput {
    readonly kind: "RoaContractSteps.NewnameduserInput"
    readonly data: SysioContracts.SysioRoaNewnameduserAction
  }

  /**
   * `sysio.roa::newnameduser` — create a privileged fixture account with a
   * finite, pool-gifted RAM allocation. NFT claims use nodeownreg instead;
   * accounts created separately are ineligible for that claim path.
   */
  export function planNewnameduser<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioRoaNewnameduserAction
  ): ClusterBuildStep<C, NewnameduserInput> {
    return ClusterBuildStep.create<C, NewnameduserInput>(
      actor,
      name,
      description,
      options,
      { kind: "RoaContractSteps.NewnameduserInput", data },
      runNewnameduser
    )
  }

  /** Named runner — `sysio.roa::newnameduser`. */
  export async function runNewnameduser<C extends ClusterBuildContext>(
    ctx: C,
    input: NewnameduserInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.roa)
      .actions.newnameduser.invoke(input.data)
  }

  /** Input for {@link planNodeownreg} — the generated `roa::nodeownreg` data. */
  export interface NodeownregInput extends StepInput {
    readonly kind: "RoaContractSteps.NodeownregInput"
    readonly data: SysioContracts.SysioRoaNodeownregAction
  }

  /**
   * `sysio.roa::nodeownreg` — create and register a new node owner at a tier (the production
   * claim path: records the ETH key as a `sysio.authex` link and allocates the
   * tier's ROA reserve, which policies are then issued from). Claim-payload
   * problems SOFT-FAIL into a `nodeownerreg` audit row rather than throwing —
   * follow with a verify step that asserts the `nodeowners` row exists.
   */
  export function planNodeownreg<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioRoaNodeownregAction
  ): ClusterBuildStep<C, NodeownregInput> {
    return ClusterBuildStep.create<C, NodeownregInput>(
      actor,
      name,
      description,
      options,
      { kind: "RoaContractSteps.NodeownregInput", data },
      runNodeownreg
    )
  }

  /** Named runner — `sysio.roa::nodeownreg`. */
  export async function runNodeownreg<C extends ClusterBuildContext>(
    ctx: C,
    input: NodeownregInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.roa)
      .actions.nodeownreg.invoke(input.data)
  }

  /** Input for {@link planForcereg} — the generated `roa::forcereg` data. */
  export interface ForceregInput extends StepInput {
    readonly kind: "RoaContractSteps.ForceregInput"
    readonly data: SysioContracts.SysioRoaForceregAction
  }

  /**
   * `sysio.roa::forcereg` — register an existing account as a node owner at a
   * tier without an NFT claim, under `sysio.roa@active`. A repeat registration
   * is refused.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param data - The owner and its tier.
   * @returns The definition step.
   */
  export function planForcereg<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioRoaForceregAction
  ): ClusterBuildStep<C, ForceregInput> {
    return ClusterBuildStep.create<C, ForceregInput>(
      actor,
      name,
      description,
      options,
      { kind: "RoaContractSteps.ForceregInput", data },
      runForcereg
    )
  }

  /**
   * Named runner — `sysio.roa::forcereg`, authorized by `sysio.roa@active`.
   *
   * @param ctx - The build context.
   * @param input - The owner and its tier.
   * @param signal - The step's cancellation.
   */
  export async function runForcereg<C extends ClusterBuildContext>(
    ctx: C,
    input: ForceregInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.roa)
      .actions.forcereg.invoke(input.data)
  }

  /** Input for {@link planSetacctrate} — the generated `roa::setacctrate` data. */
  export interface SetacctrateInput extends StepInput {
    readonly kind: "RoaContractSteps.SetacctrateInput"
    readonly data: SysioContracts.SysioRoaSetacctrateAction
  }

  /**
   * `sysio.roa::setacctrate` — set the account-creation cord's trip rate: the
   * `newuser` call that brings the sliding window's count to `threshold` pulls
   * the cord. `window_sec` must be a positive multiple of 60. Governance, under
   * `sysio.roa@active`.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param data - The threshold and the window length in seconds.
   * @returns The definition step.
   */
  export function planSetacctrate<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioRoaSetacctrateAction
  ): ClusterBuildStep<C, SetacctrateInput> {
    return ClusterBuildStep.create<C, SetacctrateInput>(
      actor,
      name,
      description,
      options,
      { kind: "RoaContractSteps.SetacctrateInput", data },
      runSetacctrate
    )
  }

  /**
   * Named runner — `sysio.roa::setacctrate`, authorized by `sysio.roa@active`.
   *
   * @param ctx - The build context.
   * @param input - The threshold and the window.
   * @param signal - The step's cancellation.
   */
  export async function runSetacctrate<C extends ClusterBuildContext>(
    ctx: C,
    input: SetacctrateInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.roa)
      .actions.setacctrate.invoke(input.data)
  }

  /** Input for {@link planNewuser} — the generated `roa::newuser` data. */
  export interface NewuserInput extends StepInput {
    readonly kind: "RoaContractSteps.NewuserInput"
    readonly data: SysioContracts.SysioRoaNewuserAction
  }

  /**
   * `sysio.roa::newuser` — a tier-1 node owner (`creator`) sponsors a new
   * account named `<creator>.<generated>`, recorded in its `sponsors` scope
   * under `nonce`. Counted toward the account-creation rate window, and refused
   * while the account-creation cord is pulled.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param data - The creator, a nonce unique to it and the new account's key.
   * @returns The definition step.
   */
  export function planNewuser<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioRoaNewuserAction
  ): ClusterBuildStep<C, NewuserInput> {
    return ClusterBuildStep.create<C, NewuserInput>(
      actor,
      name,
      description,
      options,
      { kind: "RoaContractSteps.NewuserInput", data },
      runNewuser
    )
  }

  /**
   * Named runner — `sysio.roa::newuser`. The creator pays for the rows it
   * creates, so the action carries `creator@sysio.payer` beside
   * `creator@active`; both ride one transaction.
   *
   * @param ctx - The build context.
   * @param input - The creator, nonce and key.
   * @param signal - The step's cancellation.
   */
  export async function runNewuser<C extends ClusterBuildContext>(
    ctx: C,
    input: NewuserInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire.invokeTransaction(newuserAction(ctx.wire, input.data))
  }

  /**
   * The `sysio.roa::newuser` payload for `data`, authorized by
   * `creator@sysio.payer` and `creator@active`.
   *
   * @param wire - The WIRE client.
   * @param data - The creator, nonce and key.
   * @returns The payload, ready for {@link WireClient.invokeTransaction}.
   */
  export function newuserAction(
    wire: WireClient,
    data: SysioContracts.SysioRoaNewuserAction
  ): WireClient.ActionPayload<SysioContracts.SysioContractName.roa, "newuser"> {
    return wire.getSysioContract(SysioContractName.roa).actions.newuser.prepare(
      data,
      {
        authorization: [
          { actor: data.creator, permission: SYSIO_PAYER_NAME },
          { actor: data.creator, permission: WireClient.ActivePermission }
        ]
      }
    )
  }
}
