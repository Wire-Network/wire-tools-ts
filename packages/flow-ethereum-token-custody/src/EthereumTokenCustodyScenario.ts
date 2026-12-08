import Assert from "node:assert"
import { oppDebuggingPath } from "@wireio/debugging-shared"
import {
  AttestationType,
  ChainKind,
  type ChainAddress,
  DebugOutpostEndpointsType,
  DesyndicateTokenResult,
  DesyndicateTokenStatus,
  SyndicateToken,
  TokenConfigRefusal,
  TokenConfigResult,
  TokenConfigStatus
} from "@wireio/opp-typescript-models"
import { SlugName, SysioContracts } from "@wireio/sdk-core"
import { ethers } from "ethers"
import {
  BatchOperatorUnderwritingSteps,
  type ClusterBuild,
  type ClusterBuildContext,
  ClusterBuildDefaults,
  ClusterBuildPhase,
  ClusterBuildStep,
  Constants,
  EthereumFundingTool,
  EthereumSyndicationTool,
  EthereumTokenCustodyTool,
  EthereumWallet,
  FlowScenario,
  MinimumOperatorsPerEpoch,
  ProtocolTiming,
  Report,
  type StepInput,
  Steps,
  SyndicationScenario,
  SyndicationUserSteps,
  WireClient,
  WireCustodyTool,
  WireSyndicationTool,
  ceilDiv,
  matchesProtoEnum,
  outputKey,
  pollFor,
  pollUntil,
  readEnvelopeAttestations,
  verifyStep
} from "@wireio/cluster-tool"

import {
  type TokenFixture,
  TokenRegistryAction,
  depotAddress,
  planClearIncidentConfig,
  planScreenWallet,
  planTokenRegistry,
  planUnscreenWallet
} from "./EthereumTokenCustodyFixture.js"

const { Actor } = Report
const Custody = Steps.contracts.sysio.cust
const {
  SysioContractName,
  SysioBondRequestState,
  SysioCustAdmission,
  SysioCustConfigStatus,
  SysioCustDepositState,
  SysioCustDesyndicationPurpose,
  SysioCustDesyndicationStatus,
  SysioCustIncidentCause,
  SysioCustTokenRiskTier,
  SysioSyndItemKind
} = SysioContracts
const { DesyndicationReason, DesyndicationState } = EthereumTokenCustodyTool

/** A WIRE account and the Ethereum wallet linked to it. */
interface User {
  readonly account: string
  readonly wallet: string
}

/** Deposits the credited and the refunded deposits. */
const Holder: User = { account: "usdcholder", wallet: "usdc-holder" }
/** Receives the transfer and withdraws it. */
const Receiver: User = { account: "usdcreceiver", wallet: "usdc-receiver" }
/** Deposits before its wallet is linked. */
const Late: User = { account: "usdclate", wallet: "usdc-late" }
const Users = [Holder, Receiver, Late]
/** Syndicates liqETH and redeems part of it while the token is paused. */
const LiqethHolder: User = { account: "liqethholder", wallet: "liqeth-holder" }
const Underwriters = [SyndicationScenario.Bonder, "usdcbonder"] as const

const Chain = Constants.ETHEREUM_CHAIN_CODENAME
/** USDC's decimals. */
const Precision = 6
const Unit = 10n ** BigInt(Precision)
/** LIQSOL base units one token is underwritten at. */
const Valuation = 10_000_000n
const Deposit = 120n * Unit
const Transferred = 90n * Unit
const Gross = 40n * Unit
/** Gas money of a flow wallet. */
const WalletBalanceWei = ethers.parseEther("10")

const Implementation = outputKey<string>(
  "usdc-implementation",
  "MockFiatToken implementation address"
)

function tokenFixture(code: string): TokenFixture {
  return {
    token: outputKey<string>(code + "-token", code + " token address"),
    pair: { chain_code: Chain, token_code: code },
    decimals: Precision
  }
}

/** The token `TokenCustody` is bound to. */
const Usdc = tokenFixture("USDCETH")
/** A token the outpost never heard of. */
const Foreign = tokenFixture("OTHERUSD")
const Fixtures = [Usdc, Foreign]

/** The admitted policy, with the flow's challenge window. */
const Policy: SysioContracts.SysioCustPolicyType = {
  ...WireCustodyTool.defaultPolicy(
    Precision,
    Valuation,
    SysioCustTokenRiskTier.TOKEN_RISK_TIER_ISSUER_RISK,
    true
  ),
  challenge_window_sec: ProtocolTiming.SyndicationChallengeWindowSec
}
const StrictPolicy = WireCustodyTool.defaultPolicy(
  Precision,
  Valuation,
  SysioCustTokenRiskTier.TOKEN_RISK_TIER_STRICT,
  false
)

const DepositFee = WireSyndicationTool.feeOf(Deposit, Policy.deposit_fee_bps)
const Credited = Deposit - DepositFee
const Fee = WireSyndicationTool.feeOf(Gross, Policy.withdrawal_fee_bps)
const Net = Gross - Fee
const BondIncrement =
  10n **
  BigInt(
    Constants.DepotPrecisionCap - WireSyndicationTool.BondIncrementDecimals
  )
/** 1.5x the deposit's value, in whole bond increments. */
const Coverage =
  ceilDiv(
    Deposit * Valuation * 15_000n,
    Unit * WireSyndicationTool.BasisPoints * BondIncrement
  ) * BondIncrement

/** `TokenCustody` event sequences, in the order the flow produces them. */
const Sequence = {
  config: 1n,
  credited: 2n,
  parked: 4n,
  refunded: 6n,
  clearingConfig: 10n
} as const

/** `sysio.cust` desyndication ids, in the order the flow queues them. */
const Desyndication = {
  paid: 1n,
  cancelled: 2n,
  refundCancelled: 3n,
  refundPaid: 4n,
  paused: 5n
} as const

const LiqethToken = EthereumSyndicationTool.LiqEthTokenCodename
/** LIQETH the holder syndicates, in depot units. */
const LiqethSyndicated = 2_000_000_000n
/** LIQETH the holder redeems, in depot units. */
const LiqethRedeemed = 1_000_000_000n
const LiqethQuantity = "1.000000000 LIQETH"
const LiqethCredited = outputKey<bigint>(
  "liqeth-credited",
  "depot LIQETH the pool credited"
)
const LiqethEpoch = outputKey<number>("liqeth-epoch", "LIQETH intake epoch")
const LiqethFee = outputKey<bigint>("liqeth-fee", "LIQETH redemption fee")
const LiqethBefore = outputKey<bigint>(
  "liqeth-before",
  "liqETH in the holder's wallet before the redemption"
)

const WriteOptions = SyndicationScenario.WriteOptions
const OutpostOptions = SyndicationScenario.OutpostOptions
const Hop = ProtocolTiming.SingleHopBudgetMs
const VerifyOptions = ProtocolTiming.pollStepOptions(Hop)
const PollMs = ProtocolTiming.EpochVerifyPollIntervalMs

const StrictRefusal = "EVM custody pairs must be issuer-risk"
const ScreenedRefusal = "custody address is screened"
const TierRefusal = "WIRE_RiskTierMismatch"

const Withdrawal = {
  ...Usdc.pair,
  holder: Receiver.account,
  gross: String(Gross),
  max_fee: String(Fee)
}
const Crank = { ...Usdc.pair, limit: 1 }
/** Spendable balances once the withdrawal to the blacklisted wallet is restored, less its fee. */
const CreditedPosition = {
  holder: Credited - Transferred,
  receiver: Transferred - Gross - Fee,
  late: Credited
}

interface FundUnderwriterInput extends StepInput {
  readonly kind: "EthereumTokenCustodyScenario.FundUnderwriterInput"
  readonly data: SysioContracts.SysioLiqTransferAction
}

async function runFundUnderwriter(
  ctx: ClusterBuildContext,
  input: FundUnderwriterInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  await ctx.wire
    .getSysioContract(SysioContractName.liq)
    .actions.transfer.invoke(input.data, {
      authorization: WireClient.activeAuthorization(input.data.from)
    })
}

interface AcceptBondInput extends StepInput {
  readonly kind: "EthereumTokenCustodyScenario.AcceptBondInput"
  readonly fixture: TokenFixture
  readonly sequence: bigint
  readonly underwriter: string
  readonly amount: bigint
}

async function runAcceptBond(
  ctx: ClusterBuildContext,
  input: AcceptBondInput,
  signal: AbortSignal
): Promise<void> {
  const request = await readDepositBond(ctx, input.fixture, input.sequence)
  await Steps.contracts.sysio.bond.runAccept(
    ctx,
    {
      kind: "BondContractSteps.AcceptInput",
      data: {
        underwriter: input.underwriter,
        amount: String(input.amount),
        request_id: String(request.id)
      }
    },
    signal
  )
}

interface ClaimBondInput extends StepInput {
  readonly kind: "EthereumTokenCustodyScenario.ClaimBondInput"
  readonly fixture: TokenFixture
  readonly sequence: bigint
  readonly underwriter: string
}

async function runClaimBond(
  ctx: ClusterBuildContext,
  input: ClaimBondInput,
  signal: AbortSignal
): Promise<void> {
  const request = await readDepositBond(ctx, input.fixture, input.sequence)
  await Steps.contracts.sysio.bond.runClaim(
    ctx,
    {
      kind: "BondContractSteps.ClaimInput",
      data: { request_id: String(request.id), account: input.underwriter },
      signer: input.underwriter
    },
    signal
  )
}

/** Wait until the operator has applied the depot LIB observed after a write. */
async function waitForDepotRead(ctx: ClusterBuildContext): Promise<void> {
  const { last_irreversible_block_num: block } = await ctx.wire.getInfo()
  await pollUntil(
    "operator has applied the depot LIB",
    async () => (await ctx.irreversibleWire.getInfo()).head_block_num >= block,
    Hop,
    PollMs
  )
}

async function readDepositBond(
  ctx: ClusterBuildContext,
  fixture: TokenFixture,
  sequence: bigint
) {
  await waitForDepotRead(ctx)
  return WireCustodyTool.readBondRequest(
    ctx.irreversibleWire,
    fixture.pair,
    sequence
  )
}

function walletAddress(ctx: ClusterBuildContext, wallet: string): string {
  return EthereumFundingTool.signer(ctx, wallet).address
}

function walletKey(ctx: ClusterBuildContext, wallet: string): Uint8Array {
  return ethers.getBytes(EthereumFundingTool.compressedPubkey(ctx, wallet))
}

function readWalletBalance(
  ctx: ClusterBuildContext,
  wallet: string
): Promise<bigint> {
  return EthereumTokenCustodyTool.readTokenBalance(
    ctx,
    Usdc.token,
    walletAddress(ctx, wallet)
  )
}

function readVaultBalance(
  ctx: ClusterBuildContext,
  fixture: TokenFixture
): Promise<bigint> {
  return EthereumTokenCustodyTool.readTokenBalance(
    ctx,
    fixture.token,
    EthereumTokenCustodyTool.custodyAddress(ctx)
  )
}

function readMessages(
  ctx: ClusterBuildContext,
  type: AttestationType
): Promise<Uint8Array[]> {
  return readEnvelopeAttestations(
    oppDebuggingPath(ctx.config.clusterPath),
    DebugOutpostEndpointsType.OUTPOST_ETHEREUM_DEPOT,
    type
  )
}

function matchesToken(mint: ChainAddress, address: string): boolean {
  return (
    mint?.kind === ChainKind.EVM &&
    Buffer.from(mint.address).equals(ethers.getBytes(address))
  )
}

function planConfigResult(
  fixture: TokenFixture,
  revision: bigint,
  eventSequence: bigint,
  status: TokenConfigStatus,
  refusal: TokenConfigRefusal
): ClusterBuildStep {
  const code = fixture.pair.token_code,
    name = `${code}-config-result-${eventSequence}`
  return verifyStep(
    Actor.EthereumOutpost,
    name,
    `Verify the outpost answers ${code} revision ${revision} at irreversibility`,
    async ctx => {
      const token = ctx.outputs.assert(fixture.token)
      const { config, message } = await pollFor(
        name,
        async () => {
          const config = await WireCustodyTool.readConfig(
            ctx.irreversibleWire,
            fixture.pair
          )
          if (!config || BigInt(config.pending_revision) !== 0n) return null
          const message = (
            await readMessages(ctx, AttestationType.TOKEN_CONFIG_RESULT)
          )
            .map(bytes => TokenConfigResult.fromBinary(bytes))
            .find(
              candidate =>
                candidate.revision === revision &&
                candidate.eventSequence === eventSequence &&
                candidate.tokenCode === BigInt(SlugName.from(code)) &&
                matchesToken(candidate.mint, token)
            )
          return message ? { config, message } : null
        },
        Hop,
        PollMs
      )
      Assert.equal(message.chainCode, BigInt(SlugName.from(Chain)))
      Assert.equal(message.status, status)
      Assert.equal(message.refusal, refusal)
      Assert.ok(
        matchesProtoEnum(config.last_status, SysioCustConfigStatus, status)
      )
      if (status !== TokenConfigStatus.APPLIED) {
        Assert.equal(BigInt(config.revision), 0n)
        return
      }
      const vault = EthereumTokenCustodyTool.custodyAddress(ctx)
      Assert.equal(BigInt(config.revision), revision)
      Assert.ok(
        matchesProtoEnum(
          config.current.mode,
          SysioCustAdmission,
          SysioCustAdmission.TOKEN_ADMISSION_ENABLED
        )
      )
      Assert.equal(
        Buffer.from(message.vault).toString("hex"),
        depotAddress(vault)
      )
      Assert.equal(config.vault, depotAddress(vault))
      Assert.equal(message.vaultBalance, await readVaultBalance(ctx, fixture))
    },
    VerifyOptions
  )
}

/** The pair's accounting at one point of the journey, in token units. */
interface Position {
  readonly held: bigint
  readonly issued: bigint
  readonly liability: bigint
  readonly parked?: bigint
  readonly holder?: bigint
  readonly receiver?: bigint
  readonly late?: bigint
}

async function assertPosition(
  ctx: ClusterBuildContext,
  expected: Position
): Promise<void> {
  const wire = ctx.irreversibleWire,
    { parked = 0n, holder = 0n, receiver = 0n, late = 0n } = expected,
    stat = await WireCustodyTool.readStat(wire, Usdc.pair),
    balanceOf = (account: string) =>
      WireCustodyTool.readBalance(wire, Usdc.pair, account)
  Assert.ok(stat)
  Assert.equal(BigInt(stat.held), expected.held)
  Assert.equal(BigInt(stat.issued), expected.issued)
  Assert.equal(BigInt(stat.liability), expected.liability)
  Assert.equal(stat.incident, false)
  Assert.equal(stat.vault_balance_observed, true)
  Assert.equal(BigInt(stat.vault_balance), expected.liability)
  Assert.equal(await readVaultBalance(ctx, Usdc), expected.liability)
  Assert.equal(
    await WireCustodyTool.readParked(
      wire,
      Usdc.pair,
      walletKey(ctx, Late.wallet)
    ),
    parked
  )
  Assert.equal(await balanceOf(Holder.account), holder)
  Assert.equal(await balanceOf(Receiver.account), receiver)
  Assert.equal(await balanceOf(Late.account), late)
}

function planPosition(name: string, expected: Position): ClusterBuildStep {
  return verifyStep(
    Actor.Sysio,
    name,
    "Verify exact custody, parked and spendable units",
    async ctx => {
      await waitForDepotRead(ctx)
      await assertPosition(ctx, expected)
    },
    VerifyOptions
  )
}

function planDepositPosition(
  name: string,
  sequence: bigint,
  state: SysioContracts.SysioCustDepositState,
  expected: Position
): ClusterBuildStep {
  return verifyStep(
    Actor.Sysio,
    name,
    "Verify the deposit's state and exact custody, parked and spendable units",
    async ctx => {
      await waitForDepotRead(ctx)
      const receipt = await pollFor(
        name,
        async () => {
          const deposit = await WireCustodyTool.readDeposit(
            ctx.irreversibleWire,
            Usdc.pair,
            sequence
          )
          return deposit &&
            matchesProtoEnum(deposit.state, SysioCustDepositState, state)
            ? deposit
            : null
        },
        Hop,
        PollMs
      )
      Assert.equal(BigInt(receipt.gross), Deposit)
      Assert.equal(BigInt(receipt.fee), DepositFee)
      await assertPosition(ctx, expected)
    },
    VerifyOptions
  )
}

function planDepositReceipt(
  name: string,
  wallet: string,
  sequence: bigint,
  liability: bigint
): ClusterBuildStep {
  return verifyStep(
    Actor.EthereumOutpost,
    name,
    "Match the deposit's outpost message to the depositor and the vault",
    async ctx => {
      const token = ctx.outputs.assert(Usdc.token),
        message = await pollFor(
          name,
          async () =>
            (await readMessages(ctx, AttestationType.SYNDICATE_TOKEN))
              .map(bytes => SyndicateToken.fromBinary(bytes))
              .find(
                candidate =>
                  candidate.eventSequence === sequence &&
                  matchesToken(candidate.mint, token)
              ),
          Hop,
          PollMs
        )
      Assert.equal(message.chainCode, BigInt(SlugName.from(Chain)))
      Assert.equal(
        message.gross.tokenCode,
        BigInt(SlugName.from(Usdc.pair.token_code))
      )
      Assert.equal(message.gross.amount, Deposit)
      Assert.equal(message.maxFee, DepositFee)
      Assert.equal(message.liability, liability)
      Assert.equal(message.vaultBalance, liability)
      Assert.ok(
        Buffer.from(message.depositor.address).equals(walletKey(ctx, wallet))
      )
    },
    VerifyOptions
  )
}

/** One desyndication's final result, in token units. */
interface Settlement {
  readonly id: bigint
  readonly status: DesyndicateTokenStatus
  readonly purpose: SysioContracts.SysioCustDesyndicationPurpose
  readonly net: bigint
  /** The vault's balance and liability once settled. */
  readonly vault: bigint
  /** The recipient wallet's handle. */
  readonly wallet: string
  /** The recipient wallet's final balance. */
  readonly walletBalance: bigint
}

function planSettlement(name: string, expected: Settlement): ClusterBuildStep {
  return verifyStep(
    Actor.EthereumOutpost,
    name,
    "Match the final token balance and the irreversible WIRE closure",
    async ctx => {
      const { id, status, net, vault, wallet, walletBalance, purpose } =
          expected,
        token = ctx.outputs.assert(Usdc.token)
      const { row, message } = await pollFor(
        name,
        async () => {
          const row = await WireCustodyTool.readReturn(
            ctx.irreversibleWire,
            Usdc.pair,
            id
          )
          if (
            !row ||
            !matchesProtoEnum(row.status, SysioCustDesyndicationStatus, status)
          )
            return null
          const message = (
            await readMessages(ctx, AttestationType.DESYNDICATE_TOKEN_RESULT)
          )
            .map(bytes => DesyndicateTokenResult.fromBinary(bytes))
            .find(
              candidate =>
                candidate.desyndicationId === id &&
                candidate.eventSequence === BigInt(row.result_sequence) &&
                matchesToken(candidate.mint, token)
            )
          return message ? { row, message } : null
        },
        Hop,
        PollMs
      )
      Assert.equal(message.chainCode, BigInt(SlugName.from(Chain)))
      Assert.equal(
        message.tokenCode,
        BigInt(SlugName.from(Usdc.pair.token_code))
      )
      Assert.equal(message.status, status)
      Assert.equal(
        message.paid,
        status === DesyndicateTokenStatus.PAID ? net : 0n
      )
      Assert.equal(message.liability, vault)
      Assert.equal(message.vaultBalance, vault)
      Assert.equal(
        Buffer.from(message.desyndicationDigest).toString("hex"),
        row.digest
      )
      Assert.equal(BigInt(row.net), net)
      Assert.ok(
        matchesProtoEnum(row.purpose, SysioCustDesyndicationPurpose, purpose)
      )
      Assert.ok(
        BigInt(row.audit_until) > 0n && row.result_epoch >= row.sent_epoch
      )
      Assert.equal(row.credit_pending, false)
      Assert.equal(await readWalletBalance(ctx, wallet), walletBalance)
      const stat = await WireCustodyTool.readStat(
        ctx.irreversibleWire,
        Usdc.pair
      )
      Assert.ok(stat)
      Assert.equal(BigInt(stat.unpaid_withdrawals), 0n)
      Assert.equal(BigInt(stat.unpaid_refunds), 0n)
      Assert.equal(BigInt(stat.withheld_cancellations), 0n)
    },
    VerifyOptions
  )
}

function planPending(
  name: string,
  id: bigint,
  reason: EthereumTokenCustodyTool.DesyndicationReason,
  wallet: string,
  walletBalance: bigint
): ClusterBuildStep {
  return verifyStep(
    Actor.EthereumOutpost,
    name,
    "Observe the pending desyndication with its reason and nothing paid",
    async ctx => {
      await pollUntil(
        name,
        async () => {
          const row = await WireCustodyTool.readReturn(
              ctx.irreversibleWire,
              Usdc.pair,
              id
            ),
            record = await EthereumTokenCustodyTool.readDesyndication(ctx, id)
          return (
            row?.sent_epoch > 0 &&
            Number(record.state) === DesyndicationState.Pending
          )
        },
        Hop,
        PollMs
      )
      const record = await EthereumTokenCustodyTool.readDesyndication(ctx, id)
      Assert.equal(Number(record.reason), reason)
      Assert.equal(record.recipient, walletAddress(ctx, wallet))
      Assert.equal(await readWalletBalance(ctx, wallet), walletBalance)
    },
    VerifyOptions
  )
}

function planBondRound(
  fixture: TokenFixture,
  sequence: bigint
): ClusterBuildStep.Any[] {
  const code = fixture.pair.token_code + "-" + sequence,
    crank = { ...fixture.pair, limit: 1 },
    windowMs = Policy.challenge_window_sec * ProtocolTiming.MsPerSecond
  return [
    Custody.planCrank(
      Actor.Sysio,
      code + "-open-bond",
      "Open the custody underwriting request",
      WriteOptions,
      crank,
      Holder.account
    ),
    Custody.planCrank(
      Actor.Sysio,
      code + "-record-bond-id",
      "Persist the deposit's canonical bond request ID",
      WriteOptions,
      crank,
      Holder.account
    ),
    verifyStep(
      Actor.Underwriter,
      code + "-check-coverage",
      "Check 1.5x coverage in LIQSOL",
      async ctx => {
        const request = await readDepositBond(ctx, fixture, sequence)
        Assert.equal(request.issuer, SysioContracts.SysioContractAccount.cust)
        Assert.equal(request.token_code, Constants.LIQSOL_CODENAME)
        Assert.equal(BigInt(request.covered), Coverage)
        Assert.equal(BigInt(request.bonded), 0n)
        Assert.equal(request.window_sec, Policy.challenge_window_sec)
      }
    ),
    ...Underwriters.map(underwriter =>
      ClusterBuildStep.create<ClusterBuildContext, AcceptBondInput>(
        Actor.Underwriter,
        code + "-bond-" + underwriter,
        "Accept half the custody coverage",
        WriteOptions,
        {
          kind: "EthereumTokenCustodyScenario.AcceptBondInput",
          fixture,
          sequence,
          underwriter,
          amount: Coverage / 2n
        },
        runAcceptBond
      )
    ),
    verifyStep(
      Actor.Underwriter,
      code + "-challenge-window",
      "Wait on the irreversible depot clock for the bonded challenge window",
      async ctx => {
        const request = await readDepositBond(ctx, fixture, sequence)
        Assert.ok(
          matchesProtoEnum(
            request.state,
            SysioBondRequestState,
            SysioBondRequestState.BONDED
          )
        )
        Assert.equal(BigInt(request.bonded), Coverage)
        const maturity = WireClient.chainTimeMs(request.bonded_at) + windowMs
        await pollUntil(
          "bond challenge window elapsed",
          async () =>
            WireClient.chainTimeMs(
              (await ctx.irreversibleWire.getInfo()).head_block_time
            ) >= maturity,
          windowMs + Hop,
          PollMs
        )
      },
      ProtocolTiming.pollStepOptions(windowMs + Hop)
    ),
    Custody.planCrank(
      Actor.Sysio,
      code + "-approve-bond",
      "Approve the matured custody bond",
      WriteOptions,
      crank,
      Holder.account
    ),
    Custody.planCrank(
      Actor.Sysio,
      code + "-release-hold",
      "Release the approved deposit to its holder",
      WriteOptions,
      crank,
      Holder.account
    )
  ]
}

function planClaimBonds(
  fixture: TokenFixture,
  sequence: bigint
): ClusterBuildStep.Any[] {
  return Underwriters.map(underwriter =>
    ClusterBuildStep.create<ClusterBuildContext, ClaimBondInput>(
      Actor.Underwriter,
      fixture.pair.token_code + "-" + sequence + "-claim-" + underwriter,
      "Reclaim the approved bond's stake",
      WriteOptions,
      {
        kind: "EthereumTokenCustodyScenario.ClaimBondInput",
        fixture,
        sequence,
        underwriter
      },
      runClaimBond
    )
  )
}

function planDeposit(name: string, wallet: string): ClusterBuildStep.Any {
  return EthereumTokenCustodyTool.planSyndicate(
    Actor.User,
    name,
    "Deposit the token into custody",
    OutpostOptions,
    wallet,
    Deposit,
    1n,
    SysioCustTokenRiskTier.TOKEN_RISK_TIER_ISSUER_RISK,
    DepositFee
  )
}

function planBlacklist(
  name: string,
  wallet: string,
  blacklisted: boolean
): ClusterBuildStep.Any {
  return EthereumTokenCustodyTool.planSetBlacklisted(
    Actor.User,
    name,
    blacklisted
      ? "The issuer blacklists the wallet"
      : "The issuer delists the wallet",
    OutpostOptions,
    Usdc.token,
    wallet,
    blacklisted
  )
}

function planWithdraw(name: string): ClusterBuildStep.Any {
  return Custody.planWithdraw(
    Actor.User,
    name,
    "Burn WIRE units for a withdrawal to the receiver's wallet",
    WriteOptions,
    Withdrawal
  )
}

function planCreateUser({ account, wallet }: User): ClusterBuildStep.Any[] {
  return [
    Steps.account.planCreateKeyed(
      Actor.User,
      "create-" + account,
      "Create a custody user's WIRE account",
      WriteOptions,
      account,
      Constants.DEV_K1_PUBLIC_KEY
    ),
    Steps.account.planRamGrant(
      Actor.Sysio,
      "fund-" + account + "-ram",
      "Grant RAM for the account's custody rows",
      WriteOptions,
      account,
      ClusterBuildDefaults.CustodyAccountRamBytes
    ),
    EthereumFundingTool.planCreateWallet(
      Actor.User,
      "create-" + wallet,
      "Generate the user's Ethereum wallet",
      WriteOptions,
      wallet,
      "ethereum token custody: user wallet"
    ),
    EthereumFundingTool.planSetBalance(
      Actor.User,
      "fund-" + wallet,
      "Fund the wallet's gas",
      OutpostOptions,
      wallet,
      WalletBalanceWei
    )
  ]
}

function planLinkUser({ account, wallet }: User): ClusterBuildStep.Any {
  return SyndicationUserSteps.planLinkEthereumKey(
    Actor.User,
    "link-" + account,
    "Link the user's Ethereum key to its WIRE account",
    WriteOptions,
    account,
    wallet
  )
}

function planFundTokens(
  wallet: string,
  amount: bigint
): ClusterBuildStep.Any[] {
  return [
    EthereumTokenCustodyTool.planMint(
      Actor.User,
      "mint-" + wallet,
      "Mint the wallet's tokens",
      OutpostOptions,
      Usdc.token,
      wallet,
      amount
    ),
    EthereumTokenCustodyTool.planApprove(
      Actor.User,
      "approve-" + wallet,
      "Approve custody to take the tokens",
      OutpostOptions,
      Usdc.token,
      wallet,
      amount
    )
  ]
}

function planDeployFixture(fixture: TokenFixture): ClusterBuildStep.Any[] {
  const code = fixture.pair.token_code
  return [
    EthereumTokenCustodyTool.planDeployToken(
      Actor.User,
      code + "-deploy",
      "Deploy the token behind its proxy",
      OutpostOptions,
      Implementation,
      Precision,
      fixture.token
    ),
    ...Object.values(TokenRegistryAction).map(action =>
      planTokenRegistry(
        Actor.Sysio,
        code + "-" + action,
        action + " for " + code,
        WriteOptions,
        action,
        fixture
      )
    )
  ]
}

function planSetconfig(
  name: string,
  fixture: TokenFixture,
  settings: SysioContracts.SysioCustPolicyType,
  refusal?: string
): ClusterBuildStep.Any {
  return Custody.planSetconfig(
    Actor.Sysio,
    name,
    "Propose the pair's custody policy",
    WriteOptions,
    { ...fixture.pair, settings, clear_incident_sequence: "0" },
    refusal
  )
}

async function readWalletLiqeth(ctx: ClusterBuildContext): Promise<bigint> {
  return EthereumSyndicationTool.readLiqEthBalance(
    ctx,
    EthereumWallet.loadKeyPair(ctx.config.dataPath, LiqethHolder.wallet).address
  )
}

/** Issuer-risk ERC-20 custody on Ethereum, run beside a LIQETH redemption. */
export class EthereumTokenCustodyScenario extends FlowScenario {
  readonly name = "flow-ethereum-token-custody"
  readonly description =
    "ERC-20 custody on Ethereum: admission, underwriting, withdrawal, issuer blacklist, screening and token pause"

  // The mock syndication import gives the bond providers their LIQSOL.
  override readonly defaults = {
    syndicationChallengeWindowSec: ProtocolTiming.SyndicationChallengeWindowSec,
    epochDurationSec: SyndicationScenario.EpochDurationSec,
    producerCount: 1,
    batchOperatorCount: MinimumOperatorsPerEpoch,
    operatorsPerEpoch: MinimumOperatorsPerEpoch,
    underwriterCount: 0,
    enableMockSyndicationImport: true,
    enableMockLiqPools: true
  }

  /**
   * Append the custody journey, a LIQETH redemption inside the token pause, and the recovery.
   *
   * @param cluster - The bootstrap-loaded build receiving this scenario's phases.
   */
  plan(cluster: ClusterBuild): void {
    this.planSetup(cluster)
    this.planAdmission(cluster)
    this.planSettle(cluster)
    this.planPark(cluster)
    this.planBlacklistedRecipient(cluster)
    this.planBlacklistedDepositor(cluster)
    this.planScreening(cluster)
    this.planLiqethIntake(cluster)
    this.planTokenPause(cluster)
    this.planLiqethRedemption(cluster)
    this.planRecovery(cluster)
  }

  private planSetup(cluster: ClusterBuild): void {
    ClusterBuildPhase.create(
      cluster,
      "CustodySetup",
      "Deploy and register the tokens, users and bond providers"
    ).push(
      verifyStep(
        Actor.Sysio,
        "custody-starts-empty",
        "Check the bootstrap admits no custody pair",
        async ctx => {
          const { rows } = await ctx.wire
            .getSysioContract(SysioContractName.cust)
            .tables.config.query({ limit: 1 })
          Assert.deepEqual(rows, [])
        }
      ),
      ...Users.flatMap(planCreateUser),
      planLinkUser(Holder),
      planLinkUser(Receiver),
      Steps.account.planCreateKeyed(
        Actor.Underwriter,
        "create-first-underwriter",
        "Create the first bond provider",
        WriteOptions,
        Underwriters[0],
        Constants.DEV_K1_PUBLIC_KEY
      ),
      SyndicationUserSteps.planLinkSolanaKey(
        Actor.Underwriter,
        "link-first-underwriter",
        "Link the imported bonder's Solana key to take its LIQSOL",
        WriteOptions,
        Underwriters[0],
        Steps.registry.MockSyndicationBonderLabel
      ),
      Steps.account.planCreateKeyed(
        Actor.Underwriter,
        "create-second-underwriter",
        "Create a second bond provider",
        WriteOptions,
        Underwriters[1],
        Constants.DEV_K1_PUBLIC_KEY
      ),
      ClusterBuildStep.create<ClusterBuildContext, FundUnderwriterInput>(
        Actor.Underwriter,
        "fund-second-underwriter",
        "Transfer spendable LIQSOL for the second bond",
        WriteOptions,
        {
          kind: "EthereumTokenCustodyScenario.FundUnderwriterInput",
          data: {
            from: Underwriters[0],
            to: Underwriters[1],
            quantity: "2.000000000 LIQSOL",
            memo: "token custody bond"
          }
        },
        runFundUnderwriter
      ),
      EthereumTokenCustodyTool.planDeployTokenImplementation(
        Actor.User,
        "deploy-token-implementation",
        "Deploy the MockFiatToken implementation",
        OutpostOptions,
        Implementation
      ),
      ...Fixtures.flatMap(planDeployFixture),
      EthereumTokenCustodyTool.planSetCustodyToken(
        Actor.User,
        "set-custody-token",
        "The deploy owner binds TokenCustody to the token",
        OutpostOptions,
        Usdc.token,
        Usdc.pair.token_code
      ),
      ...planFundTokens(Holder.wallet, 2n * Deposit),
      ...planFundTokens(Late.wallet, Deposit)
    )
  }

  private planAdmission(cluster: ClusterBuild): void {
    ClusterBuildPhase.create(
      cluster,
      "Admission",
      "Refuse the strict tier and a foreign token, then admit the pair"
    ).push(
      planSetconfig("propose-strict", Usdc, StrictPolicy, StrictRefusal),
      ...[1n, 2n].flatMap(sequence => [
        planSetconfig(`propose-foreign-${sequence}`, Foreign, Policy),
        planConfigResult(
          Foreign,
          1n,
          sequence,
          TokenConfigStatus.REFUSED,
          TokenConfigRefusal.INVALID_MINT
        )
      ]),
      planSetconfig("propose-usdc", Usdc, Policy),
      planConfigResult(
        Usdc,
        1n,
        Sequence.config,
        TokenConfigStatus.APPLIED,
        TokenConfigRefusal.NONE
      ),
      EthereumTokenCustodyTool.planSyndicate(
        Actor.User,
        "deposit-wrong-tier",
        "Refuse a deposit that acknowledges the strict tier",
        OutpostOptions,
        Holder.wallet,
        Deposit,
        1n,
        SysioCustTokenRiskTier.TOKEN_RISK_TIER_STRICT,
        DepositFee,
        TierRefusal
      )
    )
  }

  private planSettle(cluster: ClusterBuild): void {
    ClusterBuildPhase.create(
      cluster,
      "Settle",
      "Deposit, underwrite, transfer and withdraw"
    ).push(
      planDeposit("deposit", Holder.wallet),
      planDepositReceipt(
        "deposit-receipt",
        Holder.wallet,
        Sequence.credited,
        Deposit
      ),
      planDepositPosition(
        "deposit-held",
        Sequence.credited,
        SysioCustDepositState.HELD,
        { held: Deposit, issued: 0n, liability: Deposit }
      ),
      ...planBondRound(Usdc, Sequence.credited),
      planPosition("deposit-credited", {
        held: 0n,
        issued: Deposit,
        liability: Deposit,
        holder: Credited
      }),
      ...planClaimBonds(Usdc, Sequence.credited),
      Custody.planTransfer(
        Actor.User,
        "transfer",
        "Transfer credited units on WIRE",
        WriteOptions,
        {
          ...Usdc.pair,
          from: Holder.account,
          to: Receiver.account,
          amount: String(Transferred),
          memo: "token custody transfer"
        }
      ),
      planWithdraw("withdraw"),
      planSettlement("withdraw-settled", {
        id: Desyndication.paid,
        status: DesyndicateTokenStatus.PAID,
        purpose:
          SysioCustDesyndicationPurpose.DESYNDICATE_TOKEN_PURPOSE_WITHDRAWAL,
        net: Net,
        vault: Deposit - Net,
        wallet: Receiver.wallet,
        walletBalance: Net
      }),
      planPosition("withdraw-position", {
        held: 0n,
        issued: Deposit - Net,
        liability: Deposit - Net,
        holder: Credited - Transferred,
        receiver: Transferred - Gross
      })
    )
  }

  private planPark(cluster: ClusterBuild): void {
    const total = 2n * Deposit - Net,
      credited = {
        holder: Credited - Transferred,
        receiver: Transferred - Gross
      }
    ClusterBuildPhase.create(
      cluster,
      "Park",
      "Park an unlinked depositor's balance, then link and sweep it"
    ).push(
      planDeposit("deposit-unlinked", Late.wallet),
      planDepositReceipt(
        "deposit-unlinked-receipt",
        Late.wallet,
        Sequence.parked,
        total
      ),
      planDepositPosition(
        "deposit-unlinked-held",
        Sequence.parked,
        SysioCustDepositState.HELD,
        { held: Deposit, issued: Deposit - Net, liability: total, ...credited }
      ),
      ...planBondRound(Usdc, Sequence.parked),
      planPosition("deposit-unlinked-parked", {
        held: 0n,
        issued: total,
        liability: total,
        parked: Credited,
        ...credited
      }),
      ...planClaimBonds(Usdc, Sequence.parked),
      planLinkUser(Late),
      Custody.planSweep(
        Actor.User,
        "sweep",
        "Sweep the parked balance to the linked account",
        WriteOptions,
        { ...Usdc.pair, holder: Late.account },
        Late.account
      ),
      planPosition("sweep-position", {
        held: 0n,
        issued: total,
        liability: total,
        late: Credited,
        ...credited
      })
    )
  }

  private planBlacklistedRecipient(cluster: ClusterBuild): void {
    const total = 2n * Deposit - Net
    ClusterBuildPhase.create(
      cluster,
      "BlacklistedRecipient",
      "Hold a withdrawal to a blacklisted wallet, then cancel it"
    ).push(
      planBlacklist("blacklist-receiver", Receiver.wallet, true),
      planWithdraw("withdraw-to-blacklisted"),
      planPending(
        "withdraw-pending-blacklisted",
        Desyndication.cancelled,
        DesyndicationReason.RecipientBlacklisted,
        Receiver.wallet,
        Net
      ),
      Custody.planCanceldesynd(
        Actor.Sysio,
        "cancel-withdrawal",
        "Cancel the blacklisted withdrawal",
        WriteOptions,
        { ...Usdc.pair, desyndication_id: String(Desyndication.cancelled) }
      ),
      planSettlement("withdrawal-cancelled", {
        id: Desyndication.cancelled,
        status: DesyndicateTokenStatus.CANCELLED,
        purpose:
          SysioCustDesyndicationPurpose.DESYNDICATE_TOKEN_PURPOSE_WITHDRAWAL,
        net: Net,
        vault: total,
        wallet: Receiver.wallet,
        walletBalance: Net
      }),
      planPosition("withdrawal-restored", {
        held: 0n,
        issued: total,
        liability: total,
        ...CreditedPosition
      }),
      planBlacklist("delist-receiver", Receiver.wallet, false)
    )
  }

  private planBlacklistedDepositor(cluster: ClusterBuild): void {
    const issued = 2n * Deposit - Net,
      total = issued + Deposit,
      refund = {
        ...Usdc.pair,
        holder: Holder.account,
        sequence: String(Sequence.refunded)
      }
    ClusterBuildPhase.create(
      cluster,
      "BlacklistedDepositor",
      "Cancel a refund to a blacklisted depositor, delist it and refund again"
    ).push(
      planDeposit("deposit-refundable", Holder.wallet),
      planDepositReceipt(
        "deposit-refundable-receipt",
        Holder.wallet,
        Sequence.refunded,
        total
      ),
      planDepositPosition(
        "deposit-refundable-held",
        Sequence.refunded,
        SysioCustDepositState.HELD,
        { held: Deposit, issued, liability: total, ...CreditedPosition }
      ),
      planBlacklist("blacklist-depositor", Holder.wallet, true),
      Custody.planRefund(
        Actor.User,
        "refund",
        "The depositor asks for its held deposit back",
        WriteOptions,
        refund,
        Custody.RefundAuthorizer.holder
      ),
      Custody.planCrank(
        Actor.Sysio,
        "dispatch-refund",
        "Dispatch the due refund",
        WriteOptions,
        Crank,
        Holder.account
      ),
      planPending(
        "refund-pending-blacklisted",
        Desyndication.refundCancelled,
        DesyndicationReason.RecipientBlacklisted,
        Holder.wallet,
        0n
      ),
      Custody.planCanceldesyndRefund(
        Actor.Sysio,
        "cancel-refund",
        "Cancel the blacklisted refund",
        WriteOptions,
        {
          ...Usdc.pair,
          desyndication_id: String(Desyndication.refundCancelled)
        }
      ),
      planSettlement("refund-cancelled", {
        id: Desyndication.refundCancelled,
        status: DesyndicateTokenStatus.CANCELLED,
        purpose: SysioCustDesyndicationPurpose.DESYNDICATE_TOKEN_PURPOSE_REFUND,
        net: Deposit,
        vault: total,
        wallet: Holder.wallet,
        walletBalance: 0n
      }),
      planDepositPosition(
        "refund-cancelled-held",
        Sequence.refunded,
        SysioCustDepositState.REFUND_CANCELLED,
        { held: Deposit, issued, liability: total, ...CreditedPosition }
      ),
      planBlacklist("delist-depositor", Holder.wallet, false),
      Custody.planRefund(
        Actor.Sysio,
        "refund-again",
        "Governance queues the cancelled refund again",
        WriteOptions,
        refund,
        Custody.RefundAuthorizer.governance
      ),
      Custody.planCrank(
        Actor.Sysio,
        "dispatch-refund-again",
        "Dispatch the queued refund",
        WriteOptions,
        Crank,
        Holder.account
      ),
      planSettlement("refund-settled", {
        id: Desyndication.refundPaid,
        status: DesyndicateTokenStatus.PAID,
        purpose: SysioCustDesyndicationPurpose.DESYNDICATE_TOKEN_PURPOSE_REFUND,
        net: Deposit,
        vault: issued,
        wallet: Holder.wallet,
        walletBalance: Deposit
      }),
      planDepositPosition(
        "refund-position",
        Sequence.refunded,
        SysioCustDepositState.REFUNDED,
        { held: 0n, issued, liability: issued, ...CreditedPosition }
      )
    )
  }

  private planScreening(cluster: ClusterBuild): void {
    const issued = 2n * Deposit - Net
    ClusterBuildPhase.create(
      cluster,
      "Screening",
      "Refuse a holder whose Ethereum address is screened, then unscreen it"
    ).push(
      planScreenWallet(
        Actor.Sysio,
        "screen-holder",
        "Screen the holder's Ethereum address",
        WriteOptions,
        Holder.wallet
      ),
      Custody.planTransfer(
        Actor.User,
        "screened-transfer",
        "Refuse the screened holder's transfer",
        WriteOptions,
        {
          ...Usdc.pair,
          from: Holder.account,
          to: Receiver.account,
          amount: String(Unit),
          memo: "screened transfer"
        },
        ScreenedRefusal
      ),
      Custody.planWithdraw(
        Actor.User,
        "screened-withdraw",
        "Refuse the screened holder's withdrawal",
        WriteOptions,
        {
          ...Usdc.pair,
          holder: Holder.account,
          gross: String(Unit),
          max_fee: String(Fee)
        },
        ScreenedRefusal
      ),
      planUnscreenWallet(
        Actor.Sysio,
        "unscreen-holder",
        "Remove the holder's address from the screened list",
        WriteOptions,
        Holder.wallet
      ),
      planPosition("screening-position", {
        held: 0n,
        issued,
        liability: issued,
        ...CreditedPosition
      })
    )
  }

  private planLiqethIntake(cluster: ClusterBuild): void {
    BatchOperatorUnderwritingSteps.planEthereumSyndication(
      cluster,
      "LiqethIntake",
      "Syndicate liqETH to a linked WIRE account",
      {
        account: LiqethHolder.account,
        walletName: LiqethHolder.wallet,
        amount: LiqethSyndicated,
        creditedAmount: LiqethCredited
      }
    )
    ClusterBuildPhase.create(
      cluster,
      "LiqethRelease",
      "Validate the intake and release its shadow LIQETH"
    ).push(
      verifyStep(
        Actor.Sysio,
        "liqeth-held",
        "Find the held envelope that carries the credited amount",
        async ctx => {
          const envelope = await pollFor(
            "LIQETH intake",
            () =>
              WireSyndicationTool.readHeldEnvelope(
                ctx,
                Chain,
                LiqethToken,
                SysioSyndItemKind.SYNDICATION,
                ctx.outputs.assert(LiqethCredited),
                EthereumFundingTool.compressedPubkey(
                  ctx,
                  LiqethHolder.wallet
                ).slice(2)
              ),
            Hop,
            PollMs
          )
          ctx.outputs.set(LiqethEpoch, envelope.epoch_index)
        },
        VerifyOptions
      ),
      WireSyndicationTool.planResolveEnvelope(
        Actor.Sysio,
        "liqeth-validate",
        "Validate the intake through governance",
        SyndicationScenario.VerifyOptions,
        Chain,
        LiqethToken,
        LiqethEpoch
      ),
      Steps.contracts.sysio.synd.planCrank(
        Actor.User,
        "liqeth-release",
        "Release the validated intake",
        WriteOptions,
        { limit: SyndicationScenario.CrankLimit },
        LiqethHolder.account
      ),
      verifyStep(
        Actor.User,
        "liqeth-delivered",
        "Check the linked account holds exactly the credited LIQETH",
        async ctx => {
          await pollUntil(
            "LIQETH delivery",
            async () =>
              (await WireSyndicationTool.readLiqBalance(
                ctx,
                LiqethHolder.account,
                LiqethToken
              )) === ctx.outputs.assert(LiqethCredited),
            Hop,
            PollMs
          )
        },
        VerifyOptions
      )
    )
  }

  private planTokenPause(cluster: ClusterBuild): void {
    ClusterBuildPhase.create(
      cluster,
      "TokenPause",
      "Pause the token: the pair's incident opens and the emergency stop stays clear"
    ).push(
      EthereumTokenCustodyTool.planSetPaused(
        Actor.User,
        "pause-token",
        "The issuer pauses the token",
        OutpostOptions,
        Usdc.token,
        true
      ),
      planWithdraw("withdraw-while-paused"),
      planPending(
        "withdraw-pending-paused",
        Desyndication.paused,
        DesyndicationReason.VaultFrozen,
        Receiver.wallet,
        Net
      ),
      verifyStep(
        Actor.Sysio,
        "incident-open",
        "Observe the pair incident at irreversibility with the cord not pulled",
        async ctx => {
          const incident = await pollFor(
            "frozen-vault incident",
            async () => {
              const row = await WireCustodyTool.readIncident(
                ctx.irreversibleWire,
                Usdc.pair
              )
              return row?.causes.some(evidence =>
                matchesProtoEnum(
                  evidence.cause,
                  SysioCustIncidentCause,
                  SysioCustIncidentCause.VAULT_FROZEN_REPORTED
                )
              )
                ? row
                : null
            },
            Hop,
            PollMs
          )
          Assert.equal(incident.outpost_clear_applied, false)
          const stat = await WireCustodyTool.readStat(
            ctx.irreversibleWire,
            Usdc.pair
          )
          Assert.equal(stat.incident, true)
          Assert.notEqual(
            (await WireSyndicationTool.readCord(ctx))?.pulled,
            true
          )
        },
        VerifyOptions
      )
    )
  }

  private planLiqethRedemption(cluster: ClusterBuild): void {
    ClusterBuildPhase.create(
      cluster,
      "LiqethRedemption",
      "Redeem LIQETH to its wallet while the token is paused"
    ).push(
      verifyStep(
        Actor.User,
        "liqeth-baseline",
        "Record the redemption fee and the wallet's liqETH",
        async ctx => {
          ctx.outputs.set(
            LiqethFee,
            BigInt(
              await WireSyndicationTool.readDesyndicationFee(
                ctx,
                LiqethQuantity
              )
            )
          )
          ctx.outputs.set(LiqethBefore, await readWalletLiqeth(ctx))
        }
      ),
      Steps.contracts.sysio.synd.planDesyndicate(
        Actor.User,
        "liqeth-redeem",
        "Redeem part of the shadow LIQETH",
        WriteOptions,
        { holder: LiqethHolder.account, quantity: LiqethQuantity }
      ),
      verifyStep(
        Actor.User,
        "liqeth-settled",
        "Check the pool paid the redemption net of its fee exactly once",
        async ctx => {
          const net = LiqethRedeemed - ctx.outputs.assert(LiqethFee),
            netWei = BatchOperatorUnderwritingSteps.ethereumNativeAmount(net),
            // liqETH moves whole shares, so a payment can land under its nominal wei.
            shareRounding =
              BatchOperatorUnderwritingSteps.ethereumNativeAmount(1n)
          await pollUntil(
            "LIQETH redemption paid",
            async () =>
              (await readWalletLiqeth(ctx)) -
                ctx.outputs.assert(LiqethBefore) >=
              netWei - shareRounding,
            Hop,
            PollMs
          )
          const { rows } = await ctx.wire
              .getSysioContract(SysioContractName.synd)
              .tables.returns.query({ limit: SyndicationScenario.QueryLimit }),
            request = rows.find(({ holder }) => holder === LiqethHolder.account)
          Assert.ok(request, "missing LIQETH redemption row")
          const payment =
            await EthereumSyndicationTool.readDesyndicationPayment(
              ctx,
              BigInt(request.request_id)
            )
          Assert.equal(payment.depotAmount, net)
          Assert.equal(payment.nativeAmount, netWei)
        },
        VerifyOptions
      ),
      WireSyndicationTool.planVerifyHealthy(
        Actor.Sysio,
        "liqeth-healthy",
        "Check the emergency stop is clear and LIQ custody has no mismatch",
        {}
      )
    )
  }

  private planRecovery(cluster: ClusterBuild): void {
    const total = 2n * Deposit - 2n * Net
    ClusterBuildPhase.create(
      cluster,
      "Recovery",
      "Unpause the token, clear the incident and pay the pending withdrawal"
    ).push(
      EthereumTokenCustodyTool.planSetPaused(
        Actor.User,
        "unpause-token",
        "The issuer unpauses the token",
        OutpostOptions,
        Usdc.token,
        false
      ),
      planClearIncidentConfig(
        Actor.Sysio,
        "clearing-config",
        "Propose a revision that names the outpost incident to clear",
        WriteOptions,
        Usdc,
        Policy
      ),
      planConfigResult(
        Usdc,
        2n,
        Sequence.clearingConfig,
        TokenConfigStatus.APPLIED,
        TokenConfigRefusal.NONE
      ),
      verifyStep(
        Actor.Sysio,
        "clear-ready",
        "Check the outpost cleared its incident and a later event proved solvency",
        async ctx => {
          const ready = await pollFor(
            "incident clear preconditions",
            async () => {
              const incident = await WireCustodyTool.readIncident(
                  ctx.irreversibleWire,
                  Usdc.pair
                ),
                stat = await WireCustodyTool.readStat(
                  ctx.irreversibleWire,
                  Usdc.pair
                ),
                solvency = BigInt(stat.solvency_sequence)
              return incident.outpost_clear_applied &&
                solvency > BigInt(incident.opened_at) &&
                solvency > BigInt(incident.proof_required_after)
                ? incident
                : null
            },
            Hop,
            PollMs
          )
          Assert.equal(BigInt(ready.invalid_underwriting_count), 0n)
        },
        VerifyOptions
      ),
      Custody.planClear(
        Actor.Sysio,
        "clear-incident",
        "Clear the pair incident",
        WriteOptions,
        Usdc.pair
      ),
      EthereumTokenCustodyTool.planPayPendingDesyndication(
        Actor.User,
        "pay-pending",
        "Pay the withdrawal the pause held",
        OutpostOptions,
        Receiver.wallet,
        Desyndication.paused
      ),
      planSettlement("pending-settled", {
        id: Desyndication.paused,
        status: DesyndicateTokenStatus.PAID,
        purpose:
          SysioCustDesyndicationPurpose.DESYNDICATE_TOKEN_PURPOSE_WITHDRAWAL,
        net: Net,
        vault: total,
        wallet: Receiver.wallet,
        walletBalance: 2n * Net
      }),
      planPosition("final-position", {
        held: 0n,
        issued: total,
        liability: total,
        ...CreditedPosition,
        receiver: CreditedPosition.receiver - Gross
      })
    )
  }
}
