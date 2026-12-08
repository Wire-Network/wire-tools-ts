/**
 * EthereumTokenCustodyTool — Step factories and reads for the Ethereum outpost's
 * plain token custody (`TokenCustody`) and the Circle-shaped mock token
 * (`MockFiatToken` behind `MockFiatTokenProxy`) a local cluster custodies.
 * Every on-chain WRITE is its OWN {@link ClusterBuildStep}:
 *
 * - {@link EthereumTokenCustodyTool.planDeployTokenImplementation} /
 *   {@link EthereumTokenCustodyTool.planDeployToken} — the mock token;
 * - {@link EthereumTokenCustodyTool.planSetCustodyToken} — names the token the
 *   contract custodies, signed by the deploy owner;
 * - {@link EthereumTokenCustodyTool.planMint},
 *   {@link EthereumTokenCustodyTool.planSetPaused} and
 *   {@link EthereumTokenCustodyTool.planSetBlacklisted} — the token issuer;
 * - {@link EthereumTokenCustodyTool.planApprove} and
 *   {@link EthereumTokenCustodyTool.planSyndicate} — the depositor;
 * - {@link EthereumTokenCustodyTool.planPayPendingDesyndication} — the
 *   permissionless payout of a stored desyndication.
 *
 * `deployLocal.ts` deploys and registers `TokenCustody` with the rest of the
 * outpost and never climbs the outpost's upgrade ladder, so ladder step
 * `outpost_20269999.03_token_custody` does not run on a harness cluster: a flow
 * that custodies a token plans {@link EthereumTokenCustodyTool.planSetCustodyToken}
 * instead, and every other flow leaves the contract unconfigured.
 */

import Assert from "node:assert"
import Fs from "node:fs"
import Path from "node:path"

import { ethers } from "ethers"
import { match } from "ts-pattern"
import { SlugName, SysioContracts } from "@wireio/sdk-core"
import { NestedError } from "@wireio/shared"

import { EthereumWallet } from "../../clients/ethereum/EthereumWallet.js"
import { getLogger } from "../../logging/Logger.js"
import { ClusterBuildContext } from "../../orchestration/ClusterBuildContext.js"
import {
  ClusterBuildStep,
  type ClusterBuildStepOptions
} from "../../orchestration/ClusterBuildStep.js"
import { EthereumOutpostBootstrapper } from "../../orchestration/ethereum/EthereumOutpostBootstrapper.js"
import type { OutputKey } from "../../orchestration/OutputStore.js"
import type { StepInput } from "../../orchestration/StepRunner.js"
import { Report } from "../../report/Report.js"
import {
  clearNonceCache,
  contractView,
  loadOutpostContract,
  resolveLatestNonce
} from "../../utils/ethereumUtils.js"
import { EthereumFundingTool } from "./EthereumFundingTool.js"
import { EthereumSyndicationTool } from "./EthereumSyndicationTool.js"

const log = getLogger(__filename)

/** Steps and reads of the Ethereum outpost's plain token custody. */
export namespace EthereumTokenCustodyTool {
  /** `outpost-addrs.json` key and artifact basename of the custody contract. */
  export const CustodyContractName = "TokenCustody"
  /** Artifact dir segments of {@link CustodyContractName} under `artifacts/contracts`. */
  export const CustodyArtifactSubpath = ["outpost"]
  /** Artifact directory of the mock token and its proxy under `artifacts/contracts`. */
  export const TokenArtifactSubpath = ["test", "outpost", "MockFiatToken.sol"]

  /** Compiled contracts of `MockFiatToken.sol`, by name. */
  export enum TokenContract {
    MockFiatToken = "MockFiatToken",
    MockFiatTokenProxy = "MockFiatTokenProxy"
  }

  /** `TokenCustody` functions the tool encodes, by ABI name. */
  export enum CustodyFunction {
    setCustodyToken = "setCustodyToken",
    syndicate = "syndicate",
    payPendingDesyndication = "payPendingDesyndication"
  }

  /** Token functions the tool encodes, by ABI name. */
  export enum TokenFunction {
    initialize = "initialize",
    mint = "mint",
    approve = "approve",
    pause = "pause",
    unpause = "unpause",
    blacklist = "blacklist",
    unBlacklist = "unBlacklist"
  }

  /** `TokenCustody.DesyndicationState`, by ordinal. */
  export enum DesyndicationState {
    None = 0,
    Pending = 1,
    Refused = 2,
    Cancelling = 3,
    Cancelled = 4,
    Paid = 5
  }

  /** `TokenCustody.DesyndicationReason`, by ordinal. */
  export enum DesyndicationReason {
    None = 0,
    OutpostPaused = 1,
    IncidentOpen = 2,
    VaultFrozen = 3,
    Shortfall = 4,
    RecipientBlacklisted = 5,
    TokenUnreadable = 6,
    TransferFailed = 7,
    InvalidRecipient = 8,
    InvalidAmount = 9,
    InvalidPurpose = 10,
    InvalidRevision = 11,
    DecimalsMismatch = 12,
    ExceedsLiability = 13
  }

  /** The `custodyState()` members the harness reads. */
  export interface CustodyState {
    /** The custodied ERC-20. */
    readonly token: string
    /** The depot's packed code of that token. */
    readonly tokenCode: bigint
    /** The applied config revision; zero until the first one applies. */
    readonly revision: bigint
    /** What the vault owes, in token units. */
    readonly liability: bigint
    /** The event sequence of the open incident; zero without one. */
    readonly incidentSequence: bigint
  }

  /** The `desyndication(id)` members the harness reads. */
  export interface Desyndication {
    /** The address paid. */
    readonly recipient: string
    /** The payout, in token units. */
    readonly amount: bigint
    /** A {@link DesyndicationState} ordinal. */
    readonly state: bigint
    /** A {@link DesyndicationReason} ordinal. */
    readonly reason: bigint
  }

  /** The `TokenCustody` reads this tool makes. */
  export interface CustodyView {
    custodyState(): Promise<CustodyState>
    desyndication(id: bigint): Promise<Desyndication>
  }

  /** The token reads this tool makes. */
  export interface TokenView {
    balanceOf(holder: string): Promise<bigint>
  }

  /** A hardhat artifact, as far as a deployment reads it. */
  interface Artifact {
    readonly abi: ethers.InterfaceAbi
    readonly bytecode: string
  }

  function tokenArtifact(
    ethereumPath: string,
    contract: TokenContract
  ): Artifact {
    const file = Path.join(
      ethereumPath,
      "artifacts",
      "contracts",
      ...TokenArtifactSubpath,
      `${contract}.json`
    )
    Assert.ok(
      Fs.existsSync(file),
      `EthereumTokenCustodyTool: ${file} is missing; compile wire-ethereum first`
    )
    return JSON.parse(Fs.readFileSync(file, "utf-8"))
  }

  /**
   * The deployed `TokenCustody`, bound to a runner.
   *
   * @param ctx the build context
   * @param runner the signer or provider its calls run against
   * @return the contract
   */
  export function loadCustody<C extends ClusterBuildContext>(
    ctx: C,
    runner: ethers.ContractRunner
  ): CustodyView & ethers.BaseContract {
    return loadOutpostContract<CustodyView>(
      ctx.config.ethereumPath,
      EthereumSyndicationTool.readDeployAddresses(
        ctx,
        EthereumOutpostBootstrapper.OutpostAddressesFile
      ),
      CustodyContractName,
      CustodyArtifactSubpath,
      runner
    )
  }

  /**
   * The mock token at an address, through its proxy.
   *
   * @param ctx the build context
   * @param token the proxy's address
   * @param runner the signer or provider its calls run against
   * @return the token
   */
  export function loadToken<C extends ClusterBuildContext>(
    ctx: C,
    token: string,
    runner: ethers.ContractRunner
  ): TokenView & ethers.BaseContract {
    return contractView<TokenView>(
      token,
      tokenArtifact(ctx.config.ethereumPath, TokenContract.MockFiatToken).abi,
      runner
    )
  }

  /**
   * One encoded call of a contract.
   *
   * @param contract the contract called
   * @param call the function's ABI name
   * @param args the call's arguments
   * @return the transaction request
   */
  export function callRequest(
    contract: ethers.BaseContract,
    call: CustodyFunction | TokenFunction,
    ...args: ReadonlyArray<ethers.BigNumberish>
  ): ethers.TransactionRequest {
    return {
      to: contract.target,
      data: contract.interface.encodeFunctionData(call, args)
    }
  }

  /**
   * The name of the custom error a failed call reverted with.
   *
   * @param contract the contract whose ABI declares the error
   * @param error the caught failure
   * @return the error's name; nothing when the failure carries no decodable revert
   */
  export function revertName(
    contract: ethers.BaseContract,
    error: unknown
  ): string {
    return ethers.isCallException(error) && error.data
      ? contract.interface.parseError(error.data)?.name
      : undefined
  }

  async function send(
    signer: ethers.Signer,
    request: ethers.TransactionRequest,
    label: string
  ): Promise<ethers.TransactionReceipt> {
    const nonce = await resolveLatestNonce(signer),
      transaction = { ...request, nonce },
      gasLimit = EthereumSyndicationTool.gasLimitWithHeadroom(
        await signer.estimateGas(transaction)
      ),
      response = await signer.sendTransaction({ ...transaction, gasLimit }),
      receipt = await response.wait(EthereumSyndicationTool.Confirmations)
    Assert.ok(
      receipt?.status === 1,
      `${label}: reverted (status=${receipt?.status})`
    )
    return receipt
  }

  // ── reads ────────────────────────────────────────────────────────────────

  /**
   * The custody contract's address, which is also its vault.
   *
   * @param ctx the build context
   * @return the checksummed address
   */
  export function custodyAddress<C extends ClusterBuildContext>(
    ctx: C
  ): string {
    return ethers.getAddress(String(loadCustody(ctx, ctx.ethereum.provider).target))
  }

  /**
   * The contract's live custody state.
   *
   * @param ctx the build context
   * @return the state
   */
  export async function readState<C extends ClusterBuildContext>(
    ctx: C
  ): Promise<CustodyState> {
    return loadCustody(ctx, ctx.ethereum.provider).custodyState()
  }

  /**
   * One desyndication the contract recorded.
   *
   * @param ctx the build context
   * @param id the desyndication id
   * @return the record; state `None` without one
   */
  export async function readDesyndication<C extends ClusterBuildContext>(
    ctx: C,
    id: bigint
  ): Promise<Desyndication> {
    return loadCustody(ctx, ctx.ethereum.provider).desyndication(id)
  }

  /**
   * An address's balance of the token.
   *
   * @param ctx the build context
   * @param token the token
   * @param holder the holder's address
   * @return the balance in token units
   */
  export async function readTokenBalance<C extends ClusterBuildContext>(
    ctx: C,
    token: OutputKey<string>,
    holder: string
  ): Promise<bigint> {
    return loadToken(
      ctx,
      ctx.outputs.assert(token),
      ctx.ethereum.provider
    ).balanceOf(holder)
  }

  // ── the token's deployment ───────────────────────────────────────────────

  /** Input of {@link planDeployTokenImplementation}. */
  export interface DeployTokenImplementationInput extends StepInput {
    readonly kind: "EthereumTokenCustodyTool.DeployTokenImplementationInput"
    /** Receives the implementation's address. */
    readonly output: OutputKey<string>
  }

  /**
   * Deploy the mock token's implementation, signed by the deployer.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param output receives the implementation's address
   * @return the deployment step
   */
  export function planDeployTokenImplementation<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    output: OutputKey<string>
  ): ClusterBuildStep<C, DeployTokenImplementationInput> {
    return ClusterBuildStep.create<C, DeployTokenImplementationInput>(
      actor,
      name,
      description,
      options,
      { kind: "EthereumTokenCustodyTool.DeployTokenImplementationInput", output },
      runDeployTokenImplementation
    )
  }

  async function deploy<C extends ClusterBuildContext>(
    ctx: C,
    contract: TokenContract,
    ...args: ReadonlyArray<string>
  ): Promise<string> {
    const { abi, bytecode } = tokenArtifact(ctx.config.ethereumPath, contract),
      request = await new ethers.ContractFactory(
        abi,
        bytecode
      ).getDeployTransaction(...args),
      receipt = await send(
        EthereumFundingTool.signer(ctx, EthereumWallet.DeployerWalletName),
        request,
        `EthereumTokenCustodyTool: deploy ${contract}`
      )
    Assert.ok(
      receipt.contractAddress,
      `EthereumTokenCustodyTool: ${contract} has no address`
    )
    return receipt.contractAddress
  }

  /**
   * Deploy `MockFiatToken`.
   *
   * @param ctx the build context
   * @param input the step input
   * @param signal aborts the step
   * @return once the deployment is mined
   */
  export async function runDeployTokenImplementation<
    C extends ClusterBuildContext
  >(
    ctx: C,
    input: DeployTokenImplementationInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    ctx.outputs.set(input.output, await deploy(ctx, TokenContract.MockFiatToken))
  }

  /** Input of {@link planDeployToken}. */
  export interface DeployTokenInput extends StepInput {
    readonly kind: "EthereumTokenCustodyTool.DeployTokenInput"
    /** The implementation {@link planDeployTokenImplementation} deployed. */
    readonly implementation: OutputKey<string>
    /** The token's precision. */
    readonly decimals: number
    /** Receives the token's address. */
    readonly output: OutputKey<string>
  }

  /**
   * Deploy one mock token: an initialised proxy the deployer issues.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param implementation the deployed implementation
   * @param decimals the token's precision
   * @param output receives the token's address
   * @return the deployment step
   */
  export function planDeployToken<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    implementation: OutputKey<string>,
    decimals: number,
    output: OutputKey<string>
  ): ClusterBuildStep<C, DeployTokenInput> {
    return ClusterBuildStep.create<C, DeployTokenInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "EthereumTokenCustodyTool.DeployTokenInput",
        implementation,
        decimals,
        output
      },
      runDeployToken
    )
  }

  /**
   * Deploy `MockFiatTokenProxy` over the implementation, initialised to the deployer.
   *
   * @param ctx the build context
   * @param input the step input
   * @param signal aborts the step
   * @return once the deployment is mined
   */
  export async function runDeployToken<C extends ClusterBuildContext>(
    ctx: C,
    input: DeployTokenInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const owner = EthereumFundingTool.signer(
        ctx,
        EthereumWallet.DeployerWalletName
      ).address,
      initialization = new ethers.Interface(
        tokenArtifact(ctx.config.ethereumPath, TokenContract.MockFiatToken).abi
      ).encodeFunctionData(TokenFunction.initialize, [owner, input.decimals])
    ctx.outputs.set(
      input.output,
      await deploy(
        ctx,
        TokenContract.MockFiatTokenProxy,
        ctx.outputs.assert(input.implementation),
        initialization
      )
    )
  }

  // ── the custodied token ──────────────────────────────────────────────────

  /** Input of {@link planSetCustodyToken}. */
  export interface SetCustodyTokenInput extends StepInput {
    readonly kind: "EthereumTokenCustodyTool.SetCustodyTokenInput"
    /** The token custodied. */
    readonly token: OutputKey<string>
    /** The depot's codename of the token. */
    readonly tokenCode: string
  }

  /**
   * The deploy owner names the token the contract custodies.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param token the token custodied
   * @param tokenCode the depot's codename of the token
   * @return the `setCustodyToken` step
   */
  export function planSetCustodyToken<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    token: OutputKey<string>,
    tokenCode: string
  ): ClusterBuildStep<C, SetCustodyTokenInput> {
    return ClusterBuildStep.create<C, SetCustodyTokenInput>(
      actor,
      name,
      description,
      options,
      { kind: "EthereumTokenCustodyTool.SetCustodyTokenInput", token, tokenCode },
      runSetCustodyToken
    )
  }

  /**
   * Send `TokenCustody.setCustodyToken`.
   *
   * @param ctx the build context
   * @param input the step input
   * @param signal aborts the step
   * @return once the call is mined
   */
  export async function runSetCustodyToken<C extends ClusterBuildContext>(
    ctx: C,
    input: SetCustodyTokenInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const owner = EthereumFundingTool.signer(
      ctx,
      EthereumWallet.DeployerWalletName
    )
    await send(
      owner,
      callRequest(
        loadCustody(ctx, owner),
        CustodyFunction.setCustodyToken,
        ctx.outputs.assert(input.token),
        BigInt(SlugName.from(input.tokenCode))
      ),
      `EthereumTokenCustodyTool.planSetCustodyToken ${input.tokenCode}`
    )
  }

  // ── the token's own calls ────────────────────────────────────────────────

  /** One call of the token: the issuer's, or a holder's approval of the vault. */
  export interface TokenCallInput extends StepInput {
    readonly kind: "EthereumTokenCustodyTool.TokenCallInput"
    /** The token called. */
    readonly token: OutputKey<string>
    /** The function called. */
    readonly call: TokenFunction
    /** The durable handle of the holder the call names, or that signs an approval. */
    readonly walletName?: string
    /** The amount minted or approved, in token units. */
    readonly amount?: bigint
  }

  function planTokenCall<C extends ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    token: OutputKey<string>,
    call: TokenFunction,
    walletName?: string,
    amount?: bigint
  ): ClusterBuildStep<C, TokenCallInput> {
    return ClusterBuildStep.create<C, TokenCallInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "EthereumTokenCustodyTool.TokenCallInput",
        token,
        call,
        walletName,
        amount
      },
      runTokenCall
    )
  }

  /**
   * Send one call of the token: an approval from its holder, anything else from the issuer.
   *
   * @param ctx the build context
   * @param input the step input
   * @param signal aborts the step
   * @return once the call is mined
   */
  export async function runTokenCall<C extends ClusterBuildContext>(
    ctx: C,
    input: TokenCallInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { call, walletName, amount } = input,
      signer = EthereumFundingTool.signer(
        ctx,
        call === TokenFunction.approve
          ? walletName
          : EthereumWallet.DeployerWalletName
      ),
      token = loadToken(ctx, ctx.outputs.assert(input.token), signer),
      holder = () => EthereumFundingTool.signer(ctx, walletName).address,
      args = match(call)
        .with(TokenFunction.approve, () => [custodyAddress(ctx), amount])
        .with(TokenFunction.mint, () => [holder(), amount])
        .with(TokenFunction.blacklist, TokenFunction.unBlacklist, () => [
          holder()
        ])
        .otherwise(() => [])
    await send(
      signer,
      callRequest(token, call, ...args),
      `EthereumTokenCustodyTool ${call}`
    )
  }

  /**
   * The issuer mints to a wallet.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param token the token
   * @param walletName the recipient's durable handle
   * @param amount the amount in token units
   * @return the `mint` step
   */
  export function planMint<C extends ClusterBuildContext = ClusterBuildContext>(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    token: OutputKey<string>,
    walletName: string,
    amount: bigint
  ): ClusterBuildStep<C, TokenCallInput> {
    return planTokenCall<C>(
      actor,
      name,
      description,
      options,
      token,
      TokenFunction.mint,
      walletName,
      amount
    )
  }

  /**
   * A holder approves the custody contract.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param token the token
   * @param walletName the holder's durable handle
   * @param amount the allowance in token units
   * @return the `approve` step
   */
  export function planApprove<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    token: OutputKey<string>,
    walletName: string,
    amount: bigint
  ): ClusterBuildStep<C, TokenCallInput> {
    return planTokenCall<C>(
      actor,
      name,
      description,
      options,
      token,
      TokenFunction.approve,
      walletName,
      amount
    )
  }

  /**
   * The issuer pauses or unpauses the whole token.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param token the token
   * @param paused whether the token stops
   * @return the `pause` or `unpause` step
   */
  export function planSetPaused<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    token: OutputKey<string>,
    paused: boolean
  ): ClusterBuildStep<C, TokenCallInput> {
    return planTokenCall<C>(
      actor,
      name,
      description,
      options,
      token,
      paused ? TokenFunction.pause : TokenFunction.unpause
    )
  }

  /**
   * The issuer blacklists or delists a wallet.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param token the token
   * @param walletName the wallet's durable handle
   * @param blacklisted whether the wallet is refused
   * @return the `blacklist` or `unBlacklist` step
   */
  export function planSetBlacklisted<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    token: OutputKey<string>,
    walletName: string,
    blacklisted: boolean
  ): ClusterBuildStep<C, TokenCallInput> {
    return planTokenCall<C>(
      actor,
      name,
      description,
      options,
      token,
      blacklisted ? TokenFunction.blacklist : TokenFunction.unBlacklist,
      walletName
    )
  }

  // ── deposits and payouts ─────────────────────────────────────────────────

  /** Input of {@link planSyndicate}. */
  export interface SyndicateInput extends StepInput {
    readonly kind: "EthereumTokenCustodyTool.SyndicateInput"
    /** The depositor's durable handle. */
    readonly walletName: string
    /** The gross deposit in token units. */
    readonly amount: bigint
    /** The config revision the depositor expects. */
    readonly revision: bigint
    /** The risk tier the depositor acknowledges. */
    readonly riskTier: SysioContracts.SysioCustTokenRiskTier
    /** The largest deposit fee the depositor accepts. */
    readonly maxFee: bigint
    /** The custom error the deposit must revert with, when the step expects one. */
    readonly refusal?: string
  }

  /**
   * A holder deposits approved tokens into custody.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param walletName the depositor's durable handle
   * @param amount the gross deposit in token units
   * @param revision the config revision the depositor expects
   * @param riskTier the risk tier the depositor acknowledges
   * @param maxFee the largest deposit fee the depositor accepts
   * @param refusal the custom error the deposit must revert with, if any
   * @return the `syndicate` step
   */
  export function planSyndicate<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    walletName: string,
    amount: bigint,
    revision: bigint,
    riskTier: SysioContracts.SysioCustTokenRiskTier,
    maxFee: bigint,
    refusal?: string
  ): ClusterBuildStep<C, SyndicateInput> {
    return ClusterBuildStep.create<C, SyndicateInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "EthereumTokenCustodyTool.SyndicateInput",
        walletName,
        amount,
        revision,
        riskTier,
        maxFee,
        refusal
      },
      runSyndicate
    )
  }

  /**
   * Send `TokenCustody.syndicate`.
   *
   * @param ctx the build context
   * @param input the step input
   * @param signal aborts the step
   * @return once the deposit is mined, or refused as the step expects
   */
  export async function runSyndicate<C extends ClusterBuildContext>(
    ctx: C,
    input: SyndicateInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { walletName, amount, revision, riskTier, maxFee, refusal } = input,
      depositor = EthereumFundingTool.signer(ctx, walletName),
      custody = loadCustody(ctx, depositor),
      request = callRequest(
        custody,
        CustodyFunction.syndicate,
        amount,
        EthereumFundingTool.compressedPubkey(ctx, walletName),
        revision,
        riskTier,
        maxFee
      )
    try {
      await send(
        depositor,
        request,
        `EthereumTokenCustodyTool.planSyndicate ${amount}`
      )
    } catch (error) {
      const reverted = revertName(custody, error)
      log.info(`TokenCustody.syndicate refused with ${reverted}: ${error}`)
      clearNonceCache(depositor.address)
      if (!refusal || reverted !== refusal)
        throw new NestedError("Unexpected TokenCustody.syndicate failure", {
          cause: error,
          context: { walletName, refusal, reverted }
        })
      return
    }
    Assert.ok(
      !refusal,
      `TokenCustody.syndicate unexpectedly succeeded; expected ${refusal}`
    )
  }

  /** Input of {@link planPayPendingDesyndication}. */
  export interface PayPendingDesyndicationInput extends StepInput {
    readonly kind: "EthereumTokenCustodyTool.PayPendingDesyndicationInput"
    /** The durable handle of the wallet that pays the gas. */
    readonly walletName: string
    /** The stored desyndication. */
    readonly id: bigint
  }

  /**
   * Anyone pays a desyndication the contract stored.
   *
   * @param actor the Report actor
   * @param name the step name
   * @param description the step description
   * @param options the step options
   * @param walletName the durable handle of the wallet that pays the gas
   * @param id the stored desyndication
   * @return the `payPendingDesyndication` step
   */
  export function planPayPendingDesyndication<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    walletName: string,
    id: bigint
  ): ClusterBuildStep<C, PayPendingDesyndicationInput> {
    return ClusterBuildStep.create<C, PayPendingDesyndicationInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "EthereumTokenCustodyTool.PayPendingDesyndicationInput",
        walletName,
        id
      },
      runPayPendingDesyndication
    )
  }

  /**
   * Send `TokenCustody.payPendingDesyndication`.
   *
   * @param ctx the build context
   * @param input the step input
   * @param signal aborts the step
   * @return once the payout is mined
   */
  export async function runPayPendingDesyndication<
    C extends ClusterBuildContext
  >(
    ctx: C,
    input: PayPendingDesyndicationInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const caller = EthereumFundingTool.signer(ctx, input.walletName)
    await send(
      caller,
      callRequest(
        loadCustody(ctx, caller),
        CustodyFunction.payPendingDesyndication,
        input.id
      ),
      `EthereumTokenCustodyTool.planPayPendingDesyndication ${input.id}`
    )
  }
}
