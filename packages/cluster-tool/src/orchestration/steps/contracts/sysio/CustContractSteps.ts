import Assert from "node:assert"
import { SysioContracts } from "@wireio/sdk-core"
import { WireClient } from "../../../../clients/wire/WireClient.js"
import { Report } from "../../../../report/Report.js"
import type { ClusterBuildContext } from "../../../ClusterBuildContext.js"
import {
  ClusterBuildStep,
  type ClusterBuildStepOptions
} from "../../../ClusterBuildStep.js"
import type { OutputKey } from "../../../OutputStore.js"
import type { StepInput } from "../../../StepRunner.js"

const { SysioContractName, SysioContractAccount } = SysioContracts
const Governance = SysioContractAccount[SysioContractName.system]

/** User, governance and permissionless actions for the plain SPL ledger. */
export namespace CustContractSteps {
  export interface SetconfigInput extends StepInput {
    readonly kind: "CustContractSteps.SetconfigInput"
    readonly data: SysioContracts.SysioCustSetconfigAction
  }

  export function planSetconfig<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioCustSetconfigAction
  ): ClusterBuildStep<C, SetconfigInput> {
    return ClusterBuildStep.create<C, SetconfigInput>(
      actor,
      name,
      description,
      options,
      { kind: "CustContractSteps.SetconfigInput", data },
      runSetconfig
    )
  }

  export async function runSetconfig<C extends ClusterBuildContext>(
    ctx: C,
    input: SetconfigInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.cust)
      .actions.setconfig.invoke(input.data, {
        authorization: WireClient.activeAuthorization(Governance)
      })
  }

  export interface CrankInput extends StepInput {
    readonly kind: "CustContractSteps.CrankInput"
    readonly data: SysioContracts.SysioCustCrankAction
    readonly signer: string
  }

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

  export interface SweepInput extends StepInput {
    readonly kind: "CustContractSteps.SweepInput"
    readonly data: SysioContracts.SysioCustSweepAction
    readonly signer: string
  }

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

  export interface TransferInput extends StepInput {
    readonly kind: "CustContractSteps.TransferInput"
    readonly data: SysioContracts.SysioCustTransferAction
  }

  export function planTransfer<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioCustTransferAction
  ): ClusterBuildStep<C, TransferInput> {
    return ClusterBuildStep.create<C, TransferInput>(
      actor,
      name,
      description,
      options,
      { kind: "CustContractSteps.TransferInput", data },
      runTransfer
    )
  }

  export async function runTransfer<C extends ClusterBuildContext>(
    ctx: C,
    input: TransferInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.cust)
      .actions.transfer.invoke(input.data, {
        authorization: WireClient.activeAuthorization(input.data.from)
      })
  }

  export interface QuoteInput extends StepInput {
    readonly kind: "CustContractSteps.QuoteInput"
    readonly data: SysioContracts.SysioCustQuoteAction
    readonly signer: string
    readonly output: OutputKey<SysioContracts.SysioCustWithdrawalQuoteType>
  }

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

  export interface WithdrawInput extends StepInput {
    readonly kind: "CustContractSteps.WithdrawInput"
    readonly data: SysioContracts.SysioCustWithdrawAction
  }

  export function planWithdraw<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    data: SysioContracts.SysioCustWithdrawAction
  ): ClusterBuildStep<C, WithdrawInput> {
    return ClusterBuildStep.create<C, WithdrawInput>(
      actor,
      name,
      description,
      options,
      { kind: "CustContractSteps.WithdrawInput", data },
      runWithdraw
    )
  }

  export async function runWithdraw<C extends ClusterBuildContext>(
    ctx: C,
    input: WithdrawInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await ctx.wire
      .getSysioContract(SysioContractName.cust)
      .actions.withdraw.invoke(input.data, {
        authorization: WireClient.activeAuthorization(input.data.holder)
      })
  }

  export interface CanceldesyndInput extends StepInput {
    readonly kind: "CustContractSteps.CanceldesyndInput"
    readonly data: SysioContracts.SysioCustCanceldesyndAction
  }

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

  export interface RecreditInput extends StepInput {
    readonly kind: "CustContractSteps.RecreditInput"
    readonly data: SysioContracts.SysioCustRecreditAction
    readonly signer: string
  }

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

  export interface RefundInput extends StepInput {
    readonly kind: "CustContractSteps.RefundInput"
    readonly data: SysioContracts.SysioCustRefundAction
    readonly authorizer: RefundAuthorizer
  }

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
