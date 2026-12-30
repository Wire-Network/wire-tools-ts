import Assert from "node:assert"
import { ethers } from "ethers"
import { ChainKind } from "@wireio/opp-typescript-models"
import { Constants, ProtocolTiming } from "../../Constants.js"
import { Report } from "../../report/Report.js"
import { StepExtraRecorder } from "../../report/tools/StepExtraRecorder.js"
import { EthereumFundingTool } from "../../tools/ethereum/EthereumFundingTool.js"
import { EthereumSyndicationTool } from "../../tools/ethereum/EthereumSyndicationTool.js"
import { SolanaFundingTool } from "../../tools/solana/SolanaFundingTool.js"
import { SolanaLiqSyndicationTool } from "../../tools/solana/SolanaLiqSyndicationTool.js"
import { WireSyndicationTool } from "../../tools/wire/WireSyndicationTool.js"
import { ceilDiv } from "../../utils/bigintUtils.js"
import { ClusterBuildContext } from "../ClusterBuildContext.js"
import { ClusterBuildPhase } from "../ClusterBuildPhase.js"
import type { ClusterBuildParent } from "../ClusterBuildPhaseBase.js"
import {
  ClusterBuildStep,
  type ClusterBuildStepOptions
} from "../ClusterBuildStep.js"
import type { OutputKey } from "../OutputStore.js"
import {
  MockShadowBackingSolanaRequiredKey,
  MockShadowBackingEthereumRequiredKey,
  MockShadowBackingEthereumPrincipalKey
} from "../outputs/MockShadowBackingOutput.js"
import type { StepInput } from "../StepRunner.js"

/** Opt-in custody backing of every mock shadow, measured after all depot seeds. */
export namespace MockShadowBackingSteps {
  /** Persisted backer keypair handle, independent of the imported bonder. */
  export const SolanaBackerLabel = "mock-shadow-backer"
  /** Persisted backer wallet handle — a random wallet of its own, never the deployer, an operator or the panic account. */
  export const EthereumBackerLabel = "mock-shadow-backer"
  /** SOL reserved for transaction fees, stake rent and ATA rent beyond the deposit. */
  export const SolanaFundingMargin = 1_000_000_000n
  /** Wei reserved for the backer's deposit and donation gas beyond the deposit itself. */
  export const EthereumFundingMargin = ethers.WeiPerEther
  /** Native liqETH wei per depot base unit (18 minus 9 decimals). */
  export const EthereumWeiPerDepotUnit = 1_000_000_000n
  /** Local DepositManager v1 initializes minDeposit to 0.01 ETH. */
  const EthereumMinimumWei = ethers.WeiPerEther / 100n
  /** liqsol-core GlobalConfig::initialize and pay_rate_history_state::DEFAULT_PAY_RATE. */
  const SolanaMinimumLamports = 500_000_000n,
    SolanaInitialFeeRate = 191_780_821n * 2n,
    SolanaFeeScale = 1_000_000_000_000n

  /** Only the deposit and its funding round up. The donation always uses the shortfall. */
  function depositAmount(shortfall: bigint, minimum: bigint): bigint {
    return shortfall > 0n && shortfall < minimum ? minimum : shortfall
  }

  /** Solana backer and the measured native amount carried between Steps. */
  export interface SolanaBackingInput extends StepInput {
    readonly kind: "MockShadowBackingSteps.SolanaBackingInput"
    readonly amountKey: OutputKey<bigint>
    readonly keypairName: string
  }
  /** Ethereum backer and the measured native amount carried between Steps. */
  export interface EthereumBackingInput extends StepInput {
    readonly kind: "MockShadowBackingSteps.EthereumBackingInput"
    readonly amountKey: OutputKey<bigint>
    /** Durable handle of the backer's persisted wallet. */
    readonly walletName: string
  }

  /** Selects one outpost for the read-before-write and final custody checks. */
  export interface CustodyInput extends StepInput {
    readonly kind: "MockShadowBackingSteps.CustodyInput"
    readonly chain: ChainKind.SVM | ChainKind.EVM
    /** Full obligation in depot atoms, including seed liquidity and operator credits. */
    readonly plannedOutstanding?: bigint
  }

  /** Compose Solana backing; every airdrop, deposit and donation has its own Step. */
  export function planSolana<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    parent: ClusterBuildParent<C>,
    plannedOutstanding?: bigint
  ): ClusterBuildPhase<C> {
    if (plannedOutstanding != null) solanaFundingFloor(plannedOutstanding)
    const options = { timeoutMs: ProtocolTiming.OutpostWriteBudgetMs }
    return ClusterBuildPhase.create<C>(
      parent,
      "MockShadowBackingSolana",
      "Back all mock LIQSOL shadow in the pool ATA",
      [
        planReadCustody<C>(
          Report.Actor.SolanaOutpost,
          "read-mock-shadow-custody-solana",
          "read custody and outstanding before funding",
          options,
          ChainKind.SVM,
          plannedOutstanding
        ),
        planAirdropSolana<C>(
          Report.Actor.SolanaOutpost,
          "airdrop-mock-shadow-backer",
          "fund the backer's deposit and rent",
          options
        ),
        planDepositSolana<C>(
          Report.Actor.SolanaOutpost,
          "deposit-mock-shadow-backing-solana",
          "deposit SOL for liqSOL backing",
          options
        ),
        planDonateSolana<C>(
          Report.Actor.SolanaOutpost,
          "donate-mock-shadow-backing-solana",
          "donate liqSOL into the pool ATA",
          options
        ),
        planVerifyCustody<C>(
          Report.Actor.SolanaOutpost,
          "verify-mock-shadow-backing-solana",
          "pool custody covers outstanding LIQSOL",
          options,
          ChainKind.SVM,
          plannedOutstanding
        )
      ]
    )
  }

  /** Compose Ethereum backing after all mock shadow has been minted. */
  export function planEthereum<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    parent: ClusterBuildParent<C>,
    plannedOutstanding?: bigint
  ): ClusterBuildPhase<C> {
    const options = { timeoutMs: ProtocolTiming.OutpostWriteBudgetMs }
    return ClusterBuildPhase.create<C>(
      parent,
      "MockShadowBackingEthereum",
      "Back all mock LIQETH shadow in SyndicationPool",
      [
        planReadCustody<C>(
          Report.Actor.EthereumOutpost,
          "read-mock-shadow-custody-ethereum",
          "read custody and outstanding before depositing",
          options,
          ChainKind.EVM,
          plannedOutstanding
        ),
        planFundEthereum<C>(
          Report.Actor.EthereumOutpost,
          "fund-mock-shadow-backer",
          "fund the backer's deposit and gas",
          options
        ),
        planDepositEthereum<C>(
          Report.Actor.EthereumOutpost,
          "deposit-mock-shadow-backing-ethereum",
          "deposit ETH for liqETH backing",
          options
        ),
        planDonateEthereum<C>(
          Report.Actor.EthereumOutpost,
          "donate-mock-shadow-backing-ethereum",
          "donate liqETH into SyndicationPool",
          options
        ),
        planVerifyCustody<C>(
          Report.Actor.EthereumOutpost,
          "verify-mock-shadow-backing-ethereum",
          "pool custody covers outstanding LIQETH",
          options,
          ChainKind.EVM,
          plannedOutstanding
        )
      ]
    )
  }

  /** Read current custody and the entire depot obligation in depot base units. */
  async function readCustody<C extends ClusterBuildContext>(
    ctx: C,
    input: CustodyInput
  ) {
    const solana = input.chain === ChainKind.SVM,
      outstanding = await WireSyndicationTool.readOutstanding(
        ctx,
        solana ? Constants.LIQSOL_CODENAME : "LIQETH"
      ),
      custody = solana
        ? await SolanaLiqSyndicationTool.readPoolBalance(ctx)
        : await EthereumSyndicationTool.readPoolBalanceDepot(ctx)
    StepExtraRecorder.note("mock shadow custody reconciliation", {
      chain: input.chain,
      outstanding: outstanding.toString(),
      custody: custody.toString()
    })
    if (input.plannedOutstanding != null) {
      Assert.equal(
        outstanding,
        input.plannedOutstanding,
        `mock shadow outstanding on ${solana ? "Solana" : "Ethereum"} differs from the bootstrap plan`
      )
    }
    return { outstanding, custody }
  }

  /** Capture the required backing before moving funds; do not count existing custody twice. */
  export async function runReadCustody<C extends ClusterBuildContext>(
    ctx: C,
    input: CustodyInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { outstanding, custody } = await readCustody(ctx, input),
      solana = input.chain === ChainKind.SVM,
      required = custody >= outstanding ? 0n : outstanding - custody
    if (!solana) {
      const principal =
        await EthereumSyndicationTool.readSyndicatedPrincipal(ctx)
      Assert.equal(
        principal,
        outstanding,
        "mock shadow principal must equal planned depot obligation before funding"
      )
      ctx.outputs.set(MockShadowBackingEthereumPrincipalKey, outstanding)
    }
    ctx.outputs.set(
      solana
        ? MockShadowBackingSolanaRequiredKey
        : MockShadowBackingEthereumRequiredKey,
      required * (solana ? 1n : EthereumWeiPerDepotUnit)
    )
  }

  /** Re-read custody and outstanding; a shortfall fails this Report checkpoint. */
  export async function runVerifyCustody<C extends ClusterBuildContext>(
    ctx: C,
    input: CustodyInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const { outstanding, custody } = await readCustody(ctx, input)
    Assert.ok(
      custody >= outstanding,
      `mock shadow custody shortfall: ${custody} < ${outstanding}`
    )
    if (input.chain === ChainKind.EVM) {
      const backing = ctx.outputs.assert(MockShadowBackingEthereumPrincipalKey),
        principal = await EthereumSyndicationTool.readSyndicatedPrincipal(ctx)
      Assert.equal(
        outstanding,
        backing,
        "mock shadow obligation changed during backing"
      )
      Assert.equal(
        principal,
        backing,
        "mock shadow principal must equal backing"
      )
      Assert.ok(
        custody >= backing,
        "mock shadow custody must cover seeded principal"
      )
      StepExtraRecorder.note("mock shadow principal reconciliation", {
        backing: backing.toString(),
        principal: principal.toString(),
        custody: custody.toString()
      })
    }
  }

  /** Plan the ReadCustody checkpoint for one outpost. */
  export function planReadCustody<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: CustodyInput["chain"],
    plannedOutstanding?: bigint
  ): ClusterBuildStep<C, CustodyInput> {
    return ClusterBuildStep.create<C, CustodyInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "MockShadowBackingSteps.CustodyInput",
        chain,
        plannedOutstanding
      },
      runReadCustody
    )
  }

  /** Plan the VerifyCustody checkpoint for one outpost. */
  export function planVerifyCustody<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    chain: CustodyInput["chain"],
    plannedOutstanding?: bigint
  ): ClusterBuildStep<C, CustodyInput> {
    return ClusterBuildStep.create<C, CustodyInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "MockShadowBackingSteps.CustodyInput",
        chain,
        plannedOutstanding
      },
      runVerifyCustody
    )
  }

  /** Plan one AirdropSolana write with the amount resolved from the custody reading. */
  export function planAirdropSolana<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions
  ): ClusterBuildStep<C, SolanaBackingInput> {
    return ClusterBuildStep.create<C, SolanaBackingInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "MockShadowBackingSteps.SolanaBackingInput",
        amountKey: MockShadowBackingSolanaRequiredKey,
        keypairName: SolanaBackerLabel
      },
      runAirdropSolana
    )
  }

  /**
   * liqsol-core deposit_handler::deposit_fee rounds up before adding the fee.
   *
   * @param shortfall - LIQSOL custody deficit in depot atoms.
   * @param rate - Observed fee in parts per trillion, or the initial rate for planning.
   * @returns Lamports covering principal, fee and the separate rent allowance.
   */
  export function solanaFundingFloor(
    shortfall: bigint,
    rate = SolanaInitialFeeRate
  ): bigint {
    if (shortfall === 0n) return 0n
    const principal = depositAmount(shortfall, SolanaMinimumLamports),
      fee = ceilDiv(principal * rate, SolanaFeeScale),
      floor = principal + fee + SolanaFundingMargin
    Assert.ok(
      floor <= BigInt(Number.MAX_SAFE_INTEGER),
      "Solana mock backing including deposit fee and margin exceeds the safe lamport range"
    )
    return floor
  }

  /** Resolve backing from ctx.outputs, then perform at most one AirdropSolana write. */
  export async function runAirdropSolana<C extends ClusterBuildContext>(
    ctx: C,
    input: SolanaBackingInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const amount = ctx.outputs.assert(input.amountKey)
    if (amount === 0n) return
    Assert.ok(amount > 0n, "mock shadow backing must not be negative")
    const rate = await SolanaLiqSyndicationTool.readBootstrapDepositRate(
        ctx,
        depositAmount(amount, SolanaMinimumLamports)
      ),
      step = SolanaFundingTool.planKeypairAirdrop<C>(
        Report.Actor.User,
        "AirdropSolana",
        "mock shadow custody backing",
        {},
        input.keypairName,
        solanaFundingFloor(amount, rate)
      )
    await step.runner(ctx, step.input, signal)
  }

  /** Plan one DepositSolana write with the amount resolved from the custody reading. */
  export function planDepositSolana<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions
  ): ClusterBuildStep<C, SolanaBackingInput> {
    return ClusterBuildStep.create<C, SolanaBackingInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "MockShadowBackingSteps.SolanaBackingInput",
        amountKey: MockShadowBackingSolanaRequiredKey,
        keypairName: SolanaBackerLabel
      },
      runDepositSolana
    )
  }

  /** Resolve backing from ctx.outputs, then perform at most one DepositSolana write. */
  export async function runDepositSolana<C extends ClusterBuildContext>(
    ctx: C,
    input: SolanaBackingInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const amount = ctx.outputs.assert(input.amountKey)
    if (amount === 0n) return
    Assert.ok(amount > 0n, "mock shadow backing must not be negative")
    const step = SolanaLiqSyndicationTool.planDepositForLiqsol<C>(
      Report.Actor.User,
      "DepositSolana",
      "mock shadow custody backing",
      {},
      input.keypairName,
      depositAmount(amount, SolanaMinimumLamports)
    )
    await step.runner(ctx, step.input, signal)
  }

  /** Plan one DonateSolana write with the amount resolved from the custody reading. */
  export function planDonateSolana<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions
  ): ClusterBuildStep<C, SolanaBackingInput> {
    return ClusterBuildStep.create<C, SolanaBackingInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "MockShadowBackingSteps.SolanaBackingInput",
        amountKey: MockShadowBackingSolanaRequiredKey,
        keypairName: SolanaBackerLabel
      },
      runDonateSolana
    )
  }

  /** Resolve backing from ctx.outputs, then perform at most one DonateSolana write. */
  export async function runDonateSolana<C extends ClusterBuildContext>(
    ctx: C,
    input: SolanaBackingInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const amount = ctx.outputs.assert(input.amountKey)
    if (amount === 0n) return
    Assert.ok(amount > 0n, "mock shadow backing must not be negative")
    const step = SolanaLiqSyndicationTool.planDonateToPool<C>(
      Report.Actor.User,
      "DonateSolana",
      "mock shadow custody backing",
      {},
      input.keypairName,
      amount
    )
    await step.runner(ctx, step.input, signal)
  }

  /** Plan one FundEthereum write with the amount resolved from the custody reading. */
  export function planFundEthereum<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions
  ): ClusterBuildStep<C, EthereumBackingInput> {
    return ClusterBuildStep.create<C, EthereumBackingInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "MockShadowBackingSteps.EthereumBackingInput",
        amountKey: MockShadowBackingEthereumRequiredKey,
        walletName: EthereumBackerLabel
      },
      runFundEthereum
    )
  }

  /**
   * Resolve backing from ctx.outputs, create the backer's wallet (once), then
   * perform at most one `anvil_setBalance` covering the deposit and its gas —
   * the Ethereum counterpart of {@link runAirdropSolana}.
   */
  export async function runFundEthereum<C extends ClusterBuildContext>(
    ctx: C,
    input: EthereumBackingInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const amount = ctx.outputs.assert(input.amountKey)
    if (amount === 0n) return
    Assert.ok(amount > 0n, "mock shadow backing must not be negative")
    const create = EthereumFundingTool.planCreateWallet<C>(
      Report.Actor.User,
      "CreateBackerWallet",
      "mock shadow custody backer",
      {},
      input.walletName,
      "mock shadow backer — ethereum wallet"
    )
    await create.runner(ctx, create.input, signal)
    const fund = EthereumFundingTool.planSetBalance<C>(
      Report.Actor.User,
      "FundEthereum",
      "mock shadow custody backing",
      {},
      input.walletName,
      depositAmount(amount, EthereumMinimumWei) + EthereumFundingMargin
    )
    await fund.runner(ctx, fund.input, signal)
  }

  /** Plan one DepositEthereum write with the amount resolved from the custody reading. */
  export function planDepositEthereum<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions
  ): ClusterBuildStep<C, EthereumBackingInput> {
    return ClusterBuildStep.create<C, EthereumBackingInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "MockShadowBackingSteps.EthereumBackingInput",
        amountKey: MockShadowBackingEthereumRequiredKey,
        walletName: EthereumBackerLabel
      },
      runDepositEthereum
    )
  }

  /** Resolve backing from ctx.outputs, then perform at most one DepositEthereum write. */
  export async function runDepositEthereum<C extends ClusterBuildContext>(
    ctx: C,
    input: EthereumBackingInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const amount = ctx.outputs.assert(input.amountKey)
    if (amount === 0n) return
    Assert.ok(amount > 0n, "mock shadow backing must not be negative")
    const step = EthereumSyndicationTool.planDepositLiqEth<C>(
      Report.Actor.User,
      "DepositEthereum",
      "mock shadow custody backing",
      {},
      input.walletName,
      depositAmount(amount, EthereumMinimumWei)
    )
    await step.runner(ctx, step.input, signal)
  }

  /** Plan one DonateEthereum write with the amount resolved from the custody reading. */
  export function planDonateEthereum<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions
  ): ClusterBuildStep<C, EthereumBackingInput> {
    return ClusterBuildStep.create<C, EthereumBackingInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "MockShadowBackingSteps.EthereumBackingInput",
        amountKey: MockShadowBackingEthereumRequiredKey,
        walletName: EthereumBackerLabel
      },
      runDonateEthereum
    )
  }

  /** Resolve backing from ctx.outputs, then perform at most one DonateEthereum write. */
  export async function runDonateEthereum<C extends ClusterBuildContext>(
    ctx: C,
    input: EthereumBackingInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const amount = ctx.outputs.assert(input.amountKey)
    if (amount === 0n) return
    Assert.ok(amount > 0n, "mock shadow backing must not be negative")
    const step = EthereumSyndicationTool.planDonateToPool<C>(
      Report.Actor.User,
      "DonateEthereum",
      "mock shadow custody backing",
      {},
      input.walletName,
      amount
    )
    await step.runner(ctx, step.input, signal)
  }
}
