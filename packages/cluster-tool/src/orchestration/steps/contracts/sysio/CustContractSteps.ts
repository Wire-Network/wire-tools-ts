import Assert from "node:assert"
import { SysioContracts } from "@wireio/sdk-core"
import { NestedError } from "@wireio/shared"
import { WireClient } from "../../../../clients/wire/WireClient.js"
import { getLogger } from "../../../../logging/Logger.js"
import { Report } from "../../../../report/Report.js"
import { WireCustodyTool } from "../../../../tools/wire/WireCustodyTool.js"
import { matchesProtoEnum } from "../../../../utils/predicateUtils.js"
import type { ClusterBuildContext } from "../../../ClusterBuildContext.js"
import {
  ClusterBuildStep,
  type ClusterBuildStepOptions
} from "../../../ClusterBuildStep.js"
import type { OutputKey } from "../../../OutputStore.js"
import type { StepInput } from "../../../StepRunner.js"

const {
  SysioContractName,
  SysioContractAccount,
  SysioCustDesyndicationPurpose
} = SysioContracts
const Governance = SysioContractAccount[SysioContractName.system]
const log = getLogger(__filename)

/**
 * Await a custody write that may be expected to fail: with no refusal the
 * write must succeed; with one, it must fail with a message carrying it.
 *
 * @param action the ABI action name, for the log and the error
 * @param write the pushed action
 * @param refusal the refusal text the write must fail with, if any
 * @return once the write met its expectation
 */
async function settleRefusal(
  action: string,
  write: Promise<unknown>,
  refusal: string
): Promise<void> {
  try {
    await write
  } catch (error) {
    log.info(`sysio.cust::${action} refused: ${error}`)
    if (!refusal || !String(error).includes(refusal))
      throw new NestedError(`Unexpected sysio.cust::${action} failure`, {
        cause: error,
        context: { action, refusal }
      })
    return
  }
  Assert.ok(
    !refusal,
    `sysio.cust::${action} unexpectedly succeeded; expected ${refusal}`
  )
}

/** User, governance and permissionless actions for the token custody ledger. */
export namespace CustContractSteps {
  /** A governance `setconfig` of one custody pair's policy. */
  export interface SetconfigInput extends StepInput {
    readonly kind: "CustContractSteps.SetconfigInput"
    readonly data: SysioContracts.SysioCustSetconfigAction
    /** The refusal the proposal must fail with, when the step expects one. */
    readonly refusal?: string
  }

  /**
   * Governance writes a pair's next config revision (admission, policy, drain or an incident clear).
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param data the `setconfig` action data
   * @param refusal the refusal the proposal must fail with, when the step expects one
   * @return the `setconfig` step
   */
  export function planSetconfig<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioCustSetconfigAction,
    refusal?: string
  ): ClusterBuildStep<C, SetconfigInput> {
    return ClusterBuildStep.create<C, SetconfigInput>(
      actor,
      name,
      description,
      options,
      { kind: "CustContractSteps.SetconfigInput", data, refusal },
      runSetconfig
    )
  }

  /**
   * Push `sysio.cust::setconfig` under governance authority.
   *
   * @param ctx the build context
   * @param input the step input
   * @param signal aborts the step
   * @return once the action is irreversible, or failed with the refusal the step expects
   */
  export async function runSetconfig<C extends ClusterBuildContext>(
    ctx: C,
    input: SetconfigInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await settleRefusal(
      "setconfig",
      ctx.wire
        .getSysioContract(SysioContractName.cust)
        .actions.setconfig.invoke(input.data, {
          authorization: WireClient.activeAuthorization(Governance)
        }),
      input.refusal
    )
  }

  /** A permissionless `crank` of the custody ledger. */
  export interface CrankInput extends StepInput {
    readonly kind: "CustContractSteps.CrankInput"
    readonly data: SysioContracts.SysioCustCrankAction
    readonly signer: string
  }

  /**
   * Anyone advances the pair's pending deposits and bond requests.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param data the `crank` action data
   * @param signer the account that signs the crank
   * @return the `crank` step
   */
  export function planCrank<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioCustCrankAction,
    signer: string
  ): ClusterBuildStep<C, CrankInput> {
    return ClusterBuildStep.create<C, CrankInput>(
      actor,
      name,
      description,
      options,
      { kind: "CustContractSteps.CrankInput", data, signer },
      runCrank
    )
  }

  /**
   * Push `sysio.cust::crank` under the signer's authority.
   *
   * @param ctx the build context
   * @param input the step input
   * @param signal aborts the step
   * @return once the action is irreversible
   */
  export async function runCrank<C extends ClusterBuildContext>(
    ctx: C,
    input: CrankInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.cust)
      .actions.crank.invoke(input.data, {
        authorization: WireClient.activeAuthorization(input.signer)
      })
  }

  /** A `sweep` of parked custody credits to a linked holder. */
  export interface SweepInput extends StepInput {
    readonly kind: "CustContractSteps.SweepInput"
    readonly data: SysioContracts.SysioCustSweepAction
    readonly signer: string
  }

  /**
   * Sweeps credits parked under an outpost address to the WIRE account now linked to it.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param data the `sweep` action data
   * @param signer the account that signs the sweep
   * @return the `sweep` step
   */
  export function planSweep<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioCustSweepAction,
    signer: string
  ): ClusterBuildStep<C, SweepInput> {
    return ClusterBuildStep.create<C, SweepInput>(
      actor,
      name,
      description,
      options,
      { kind: "CustContractSteps.SweepInput", data, signer },
      runSweep
    )
  }

  /**
   * Push `sysio.cust::sweep` under the signer's authority.
   *
   * @param ctx the build context
   * @param input the step input
   * @param signal aborts the step
   * @return once the action is irreversible
   */
  export async function runSweep<C extends ClusterBuildContext>(
    ctx: C,
    input: SweepInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.cust)
      .actions.sweep.invoke(input.data, {
        authorization: WireClient.activeAuthorization(input.signer)
      })
  }

  /** A holder `transfer` of custody units. */
  export interface TransferInput extends StepInput {
    readonly kind: "CustContractSteps.TransferInput"
    readonly data: SysioContracts.SysioCustTransferAction
    /** The refusal the transfer must fail with, when the step expects one. */
    readonly refusal?: string
  }

  /**
   * The holder transfers custody units to another WIRE account.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param data the transfer
   * @param refusal the refusal the transfer must fail with, if any
   * @return the holder-signed `transfer` step
   */
  export function planTransfer<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioCustTransferAction,
    refusal?: string
  ): ClusterBuildStep<C, TransferInput> {
    return ClusterBuildStep.create<C, TransferInput>(
      actor,
      name,
      description,
      options,
      { kind: "CustContractSteps.TransferInput", data, refusal },
      runTransfer
    )
  }

  /** Push `sysio.cust::transfer` under the sender's authority. */
  export async function runTransfer<C extends ClusterBuildContext>(
    ctx: C,
    input: TransferInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await settleRefusal(
      "transfer",
      ctx.wire
        .getSysioContract(SysioContractName.cust)
        .actions.transfer.invoke(input.data, {
          authorization: WireClient.activeAuthorization(input.data.from)
        }),
      input.refusal
    )
  }

  /** A withdrawal `quote` whose result is stored in an output. */
  export interface QuoteInput extends StepInput {
    readonly kind: "CustContractSteps.QuoteInput"
    readonly data: SysioContracts.SysioCustQuoteAction
    readonly signer: string
    readonly output: OutputKey<SysioContracts.SysioCustWithdrawalQuoteType>
  }

  /**
   * Quotes a withdrawal's fee and net amount and stores the result for later steps.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param data the `quote` action data
   * @param signer the account that signs the quote
   * @param output the output key the quote is stored under
   * @return the `quote` step
   */
  export function planQuote<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioCustQuoteAction,
    signer: string,
    output: OutputKey<SysioContracts.SysioCustWithdrawalQuoteType>
  ): ClusterBuildStep<C, QuoteInput> {
    return ClusterBuildStep.create<C, QuoteInput>(
      actor,
      name,
      description,
      options,
      { kind: "CustContractSteps.QuoteInput", data, signer, output },
      runQuote
    )
  }

  /**
   * Push `sysio.cust::quote` under the signer's authority and store its decoded result.
   *
   * @param ctx the build context
   * @param input the step input
   * @param signal aborts the step
   * @return once the action is irreversible
   */
  export async function runQuote<C extends ClusterBuildContext>(
    ctx: C,
    input: QuoteInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const receipt = await ctx.wire
      .getSysioContract(SysioContractName.cust)
      .actions.quote.invoke(input.data, {
        authorization: WireClient.activeAuthorization(input.signer)
      })
    ctx.outputs.set(
      input.output,
      decodeQuote(receipt.processed.action_traces[0]?.return_value_data)
    )
  }

  /** A holder `withdraw` of custody units to the outpost. */
  export interface WithdrawInput extends StepInput {
    readonly kind: "CustContractSteps.WithdrawInput"
    readonly data: SysioContracts.SysioCustWithdrawAction
    /** The refusal the withdrawal must fail with, when the step expects one. */
    readonly refusal?: string
  }

  /**
   * The holder withdraws custody units to its linked outpost address.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param data the withdrawal
   * @param refusal the refusal the withdrawal must fail with, if any
   * @return the holder-signed `withdraw` step
   */
  export function planWithdraw<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioCustWithdrawAction,
    refusal?: string
  ): ClusterBuildStep<C, WithdrawInput> {
    return ClusterBuildStep.create<C, WithdrawInput>(
      actor,
      name,
      description,
      options,
      { kind: "CustContractSteps.WithdrawInput", data, refusal },
      runWithdraw
    )
  }

  /** Push `sysio.cust::withdraw` under the holder's authority. */
  export async function runWithdraw<C extends ClusterBuildContext>(
    ctx: C,
    input: WithdrawInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await settleRefusal(
      "withdraw",
      ctx.wire
        .getSysioContract(SysioContractName.cust)
        .actions.withdraw.invoke(input.data, {
          authorization: WireClient.activeAuthorization(input.data.holder)
        }),
      input.refusal
    )
  }

  /** A governance `canceldesynd` of a sent desyndication. */
  export interface CanceldesyndInput extends StepInput {
    readonly kind: "CustContractSteps.CanceldesyndInput"
    readonly data: SysioContracts.SysioCustCanceldesyndAction
  }

  /**
   * Governance cancels a sent withdrawal, on a pair of any risk tier. When the
   * outpost's cancellation result arrives, a solvent pair credits the holder's
   * net inline; under an incident, a pulled cord, a held chain or a backing gap
   * the row turns `credit_pending` and {@link planRecredit} pays it later.
   * {@link planCanceldesyndRefund} cancels a deposit refund.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param data the pair and the desyndication to cancel
   * @return the governance `canceldesynd` step
   */
  export function planCanceldesynd<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioCustCanceldesyndAction
  ): ClusterBuildStep<C, CanceldesyndInput> {
    return ClusterBuildStep.create<C, CanceldesyndInput>(
      actor,
      name,
      description,
      options,
      { kind: "CustContractSteps.CanceldesyndInput", data },
      runCanceldesynd
    )
  }

  /**
   * Push `sysio.cust::canceldesynd` under governance authority.
   *
   * @param ctx the build context
   * @param input the step input
   * @param signal aborts the step
   * @return once the action is irreversible
   */
  export async function runCanceldesynd<C extends ClusterBuildContext>(
    ctx: C,
    input: CanceldesyndInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.cust)
      .actions.canceldesynd.invoke(input.data, {
        authorization: WireClient.activeAuthorization(Governance)
      })
  }

  /** A governance `canceldesynd` of a sent deposit refund. */
  export interface CanceldesyndRefundInput extends StepInput {
    readonly kind: "CustContractSteps.CanceldesyndRefundInput"
    readonly data: SysioContracts.SysioCustCanceldesyndAction
  }

  /**
   * Governance cancels a sent deposit refund the depositor's wallet cannot
   * receive (a frozen token account). Only an issuer-risk pair allows it. The
   * outpost's cancellation result returns the deposit to held units as
   * `REFUND_CANCELLED`, or as `SCREENED` when its depositor is screened; no
   * holder is credited, and a governance {@link planRefund} re-queues it.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param data the pair and the refund desyndication to cancel
   * @return the governance `canceldesynd` step of a refund
   */
  export function planCanceldesyndRefund<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioCustCanceldesyndAction
  ): ClusterBuildStep<C, CanceldesyndRefundInput> {
    return ClusterBuildStep.create<C, CanceldesyndRefundInput>(
      actor,
      name,
      description,
      options,
      { kind: "CustContractSteps.CanceldesyndRefundInput", data },
      runCanceldesyndRefund
    )
  }

  /**
   * Push `sysio.cust::canceldesynd` under governance authority, once the named
   * desyndication is confirmed to be a refund.
   *
   * @param ctx the build context
   * @param input the step input
   * @param signal aborts the step
   * @return once the action is irreversible
   */
  export async function runCanceldesyndRefund<C extends ClusterBuildContext>(
    ctx: C,
    { data }: CanceldesyndRefundInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const desyndication = await WireCustodyTool.readReturn(
      ctx.wire,
      data,
      BigInt(data.desyndication_id)
    )
    Assert.ok(
      desyndication,
      `sysio.cust has no desyndication ${data.desyndication_id} of ${data.token_code}`
    )
    Assert.ok(
      matchesProtoEnum(
        desyndication.purpose,
        SysioCustDesyndicationPurpose,
        SysioCustDesyndicationPurpose.DESYNDICATE_TOKEN_PURPOSE_REFUND
      ),
      `sysio.cust desyndication ${data.desyndication_id} of ${data.token_code} is not a refund`
    )
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.cust)
      .actions.canceldesynd.invoke(data, {
        authorization: WireClient.activeAuthorization(Governance)
      })
  }

  /** A governance `screen` of the token custody ledger. */
  export interface ScreenInput extends StepInput {
    readonly kind: "CustContractSteps.ScreenInput"
    readonly data: SysioContracts.SysioCustScreenAction
  }

  /**
   * Governance screens addresses: a screened WIRE holder can neither transfer nor
   * withdraw on a screening pair, and a screened depositor's deposit is held.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param data the addresses to screen, each with its chain kind
   * @return the governance `screen` step
   */
  export function planScreen<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioCustScreenAction
  ): ClusterBuildStep<C, ScreenInput> {
    return ClusterBuildStep.create<C, ScreenInput>(
      actor,
      name,
      description,
      options,
      { kind: "CustContractSteps.ScreenInput", data },
      runScreen
    )
  }

  /** Push `sysio.cust::screen` under governance authority. */
  export async function runScreen<C extends ClusterBuildContext>(
    ctx: C,
    input: ScreenInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.cust)
      .actions.screen.invoke(input.data, {
        authorization: WireClient.activeAuthorization(Governance)
      })
  }

  /** A governance `unscreen` of the token custody ledger. */
  export interface UnscreenInput extends StepInput {
    readonly kind: "CustContractSteps.UnscreenInput"
    readonly data: SysioContracts.SysioCustUnscreenAction
  }

  /**
   * Governance lifts the screen from addresses previously screened.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param data the addresses to unscreen, each with its chain kind
   * @return the governance `unscreen` step
   */
  export function planUnscreen<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioCustUnscreenAction
  ): ClusterBuildStep<C, UnscreenInput> {
    return ClusterBuildStep.create<C, UnscreenInput>(
      actor,
      name,
      description,
      options,
      { kind: "CustContractSteps.UnscreenInput", data },
      runUnscreen
    )
  }

  /** Push `sysio.cust::unscreen` under governance authority. */
  export async function runUnscreen<C extends ClusterBuildContext>(
    ctx: C,
    input: UnscreenInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.cust)
      .actions.unscreen.invoke(input.data, {
        authorization: WireClient.activeAuthorization(Governance)
      })
  }

  /** A governance `clear` of the token custody ledger. */
  export interface ClearInput extends StepInput {
    readonly kind: "CustContractSteps.ClearInput"
    readonly data: SysioContracts.SysioCustClearAction
  }

  /**
   * Governance erases a pair's incident once the outpost clear applied, no
   * underwriting is invalid and a solvency report followed the incident.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param data the pair whose incident to clear
   * @return the governance `clear` step
   */
  export function planClear<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioCustClearAction
  ): ClusterBuildStep<C, ClearInput> {
    return ClusterBuildStep.create<C, ClearInput>(
      actor,
      name,
      description,
      options,
      { kind: "CustContractSteps.ClearInput", data },
      runClear
    )
  }

  /** Push `sysio.cust::clear` under governance authority. */
  export async function runClear<C extends ClusterBuildContext>(
    ctx: C,
    input: ClearInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.cust)
      .actions.clear.invoke(input.data, {
        authorization: WireClient.activeAuthorization(Governance)
      })
  }

  /** A `recredit` of a cancelled withdrawal whose credit is pending. */
  export interface RecreditInput extends StepInput {
    readonly kind: "CustContractSteps.RecreditInput"
    readonly data: SysioContracts.SysioCustRecreditAction
    readonly signer: string
  }

  /**
   * Credits a holder's net of a cancelled withdrawal that could not be credited
   * when its cancellation result arrived (`credit_pending`). A solvent pair
   * credits inline and needs no recredit; a cancelled refund never uses it.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param data the `recredit` action data
   * @param signer the account that signs the recredit
   * @return the `recredit` step
   */
  export function planRecredit<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioCustRecreditAction,
    signer: string
  ): ClusterBuildStep<C, RecreditInput> {
    return ClusterBuildStep.create<C, RecreditInput>(
      actor,
      name,
      description,
      options,
      { kind: "CustContractSteps.RecreditInput", data, signer },
      runRecredit
    )
  }

  /**
   * Push `sysio.cust::recredit` under the signer's authority.
   *
   * @param ctx the build context
   * @param input the step input
   * @param signal aborts the step
   * @return once the action is irreversible
   */
  export async function runRecredit<C extends ClusterBuildContext>(
    ctx: C,
    input: RecreditInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.cust)
      .actions.recredit.invoke(input.data, {
        authorization: WireClient.activeAuthorization(input.signer)
      })
  }

  /** Refund authorization follows the deposit state checked by sysio.cust. */
  export enum RefundAuthorizer {
    holder = "holder",
    governance = "governance"
  }

  /** A `refund` of a held deposit back to its outpost depositor. */
  export interface RefundInput extends StepInput {
    readonly kind: "CustContractSteps.RefundInput"
    readonly data: SysioContracts.SysioCustRefundAction
    readonly authorizer: RefundAuthorizer
  }

  /**
   * Refunds a held deposit; the deposit state decides whether the holder or governance authorizes it.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param data the `refund` action data
   * @param authorizer who signs the refund
   * @return the `refund` step
   */
  export function planRefund<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioCustRefundAction,
    authorizer: RefundAuthorizer
  ): ClusterBuildStep<C, RefundInput> {
    return ClusterBuildStep.create<C, RefundInput>(
      actor,
      name,
      description,
      options,
      { kind: "CustContractSteps.RefundInput", data, authorizer },
      runRefund
    )
  }

  /**
   * Push `sysio.cust::refund` under the holder's or governance authority.
   *
   * @param ctx the build context
   * @param input the step input
   * @param signal aborts the step
   * @return once the action is irreversible
   */
  export async function runRefund<C extends ClusterBuildContext>(
    ctx: C,
    input: RefundInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.cust)
      .actions.refund.invoke(input.data, {
        authorization: WireClient.activeAuthorization(
          input.authorizer === RefundAuthorizer.governance
            ? Governance
            : input.data.holder
        )
      })
  }

  /** Decode the ABI result carried by the irreversible quote transaction. */
  export function decodeQuote(
    value: unknown
  ): SysioContracts.SysioCustWithdrawalQuoteType {
    Assert.ok(
      value && typeof value === "object" && "fee" in value && "net" in value,
      "sysio.cust::quote did not return an ABI-decoded quote"
    )
    return { fee: quoteUnits(value.fee), net: quoteUnits(value.net) }
  }

  function quoteUnits(value: unknown): string {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
      return String(value)
    Assert.ok(
      typeof value === "string" && /^\d+$/.test(value),
      "Invalid custody quote units"
    )
    return value
  }
}
