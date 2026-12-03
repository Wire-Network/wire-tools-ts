import { Constants } from "../../Constants.js"
import { Report } from "../../report/Report.js"
import { StepExtraRecorder } from "../../report/tools/StepExtraRecorder.js"
import { provisionWireUser } from "../../tools/wire/WireUserTool.js"
import { ClusterBuildContext } from "../ClusterBuildContext.js"
import {
  ClusterBuildStep,
  type ClusterBuildStepOptions
} from "../ClusterBuildStep.js"
import type { StepInput } from "../StepRunner.js"

/**
 * Steps that provision the WIRE-side user identities a flow scenario acts
 * as: a swap depositor, a swap-to-WIRE recipient, a reserve owner, a liq
 * holder. The harness ships {@link provisionWireUser} as the flow-layer
 * plumbing (create the account under the dev key, optionally fund it from
 * the treasury); these factories lift it into ONE Report-validated step per
 * user.
 */
export namespace UserSteps {
  /** Input for {@link planProvisionWire}. */
  export interface ProvisionWireInput extends StepInput {
    readonly kind: "UserSteps.ProvisionWireInput"
    /** WIRE account name to provision. */
    readonly account: string
    /** Raw 9-dec WIRE base units funded from the `sysio` treasury; `0n` creates the account unfunded. */
    readonly fundWireAmount: bigint
    /** The public key on the account's `owner` and `active`. */
    readonly publicKey: string
  }

  /**
   * Provision a WIRE user account, funded from the treasury when
   * `fundWireAmount` is positive.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param account - WIRE account name to provision.
   * @param fundWireAmount - Treasury funding in raw WIRE base units.
   * @param publicKey - The key on the account's `owner` and `active`; the dev K1 key by default.
   * @returns The definition step.
   */
  export function planProvisionWire<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    account: string,
    fundWireAmount: bigint,
    publicKey: string = Constants.DEV_K1_PUBLIC_KEY
  ): ClusterBuildStep<C, ProvisionWireInput> {
    return ClusterBuildStep.create<C, ProvisionWireInput>(
      actor,
      name,
      description,
      options,
      { kind: "UserSteps.ProvisionWireInput", account, fundWireAmount, publicKey },
      runProvisionWire
    )
  }

  /** Named runner — create + fund via {@link provisionWireUser}. */
  export async function runProvisionWire<C extends ClusterBuildContext>(
    ctx: C,
    input: ProvisionWireInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    await provisionWireUser(ctx.wire, input.account, {
      fundWireAmount: input.fundWireAmount,
      publicKey: input.publicKey
    })
  }

  /** Input for {@link planProvisionDelegate}. */
  export interface ProvisionDelegateInput extends StepInput {
    readonly kind: "UserSteps.ProvisionDelegateInput"
    readonly account: Constants.DelegateAccount
    /** Raw 9-dec WIRE base units funded from the `sysio` treasury; `0n` creates the account unfunded. */
    readonly fundWireAmount: bigint
    /** The key the caller named for the account (`judgePublicKey` / `panicPublicKey`), if any. */
    readonly namedPublicKey: string
  }

  /**
   * Provision a delegate account ({@link Constants.DELEGATE_ACCOUNTS}) under the key
   * {@link delegatePublicKey} resolves when the step runs, so a key an earlier step
   * stored in the key store is the one used.
   *
   * @param actor - The narrative subject.
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Step option overrides.
   * @param account - The delegate account.
   * @param fundWireAmount - Treasury funding in raw WIRE base units.
   * @param namedPublicKey - The key the caller named for it, if any.
   * @returns The definition step.
   */
  export function planProvisionDelegate<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    account: Constants.DelegateAccount,
    fundWireAmount: bigint,
    namedPublicKey: string
  ): ClusterBuildStep<C, ProvisionDelegateInput> {
    return ClusterBuildStep.create<C, ProvisionDelegateInput>(
      actor,
      name,
      description,
      options,
      { kind: "UserSteps.ProvisionDelegateInput", account, fundWireAmount, namedPublicKey },
      runProvisionDelegate
    )
  }

  /** Named runner — resolve the account's key ({@link delegatePublicKey}), then create + fund it. */
  export async function runProvisionDelegate<C extends ClusterBuildContext>(
    ctx: C,
    input: ProvisionDelegateInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const publicKey = delegatePublicKey(ctx, input.account, input.namedPublicKey)
    StepExtraRecorder.note(`creating ${input.account} under ${publicKey}`, {
      account: input.account,
      publicKey
    })
    await provisionWireUser(ctx.wire, input.account, {
      fundWireAmount: input.fundWireAmount,
      publicKey
    })
  }

  /**
   * The key a delegate account is created under: its KMS key, stored in the key store
   * by `KeySteps.runAdoptOrCreateDelegateKey`, else the key the caller named, else the
   * cluster's initial key.
   *
   * @param ctx - The build context (its key store and config).
   * @param account - The delegate account.
   * @param namedPublicKey - The caller's key for it, if any.
   * @returns The public key to create the account under.
   */
  export function delegatePublicKey(
    ctx: ClusterBuildContext,
    account: Constants.DelegateAccount,
    namedPublicKey: string
  ): string {
    return (
      ctx.keyStore.operator(account)?.wire.publicKey ??
      namedPublicKey ??
      ctx.config.initialKey
    )
  }
}
