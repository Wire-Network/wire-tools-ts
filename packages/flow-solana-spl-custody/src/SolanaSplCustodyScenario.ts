import Assert from "node:assert"
import { getAssociatedTokenAddressSync } from "@solana/spl-token"
import { type PublicKey } from "@solana/web3.js"
import { match } from "ts-pattern"
import {
  AttestationType,
  DebugOutpostEndpointsType,
  TokenConfigRefusal,
  TokenConfigResult,
  TokenConfigStatus,
  SyndicateToken,
  DesyndicateTokenResult,
  DesyndicateTokenStatus,
  SyndicateLIQ
} from "@wireio/opp-typescript-models"
import { oppDebuggingPath } from "@wireio/debugging-shared"
import { SlugName, SysioContracts } from "@wireio/sdk-core"
import {
  type ClusterBuild,
  type ClusterBuildContext,
  ClusterBuildDefaults,
  type ClusterBuildOptions,
  ClusterBuildPhase,
  ClusterBuildStep,
  Constants,
  FlowScenario,
  NodeConfig,
  ProtocolTiming,
  Report,
  SolanaFundingTool,
  SolanaClient,
  SolanaLiqSyndicationTool,
  SolanaOutpostTarget,
  Steps,
  SyndicationScenario,
  SyndicationUserSteps,
  WireClient,
  WireCustodyTool,
  WireState,
  WireSyndicationTool,
  ceilDiv,
  matchesProtoEnum,
  outputKey,
  pollFor,
  pollUntil,
  readEnvelopeAttestations,
  verifyStep,
  type StepInput
} from "@wireio/cluster-tool"
import {
  type MintFixture,
  MintAction,
  RiskTierNotAcknowledged,
  TokenAccountAction,
  custodyAddresses,
  loadWallet,
  planCheckVault,
  planClearIncidentConfig,
  planCreateDestination,
  planDepositSpl,
  planFreeze,
  planSetVaultFrozen,
  planSetWalletFrozen,
  planSyndicateLiqsol,
  planMintAction,
  readDesyndicationExists,
  readTokenBalance
} from "./SolanaSplCustodyFixture.js"
import {
  SettledWithdrawal,
  captureSettledWithdrawal,
  matchesSolanaMint,
  planReplayDesyndication,
  planRedispatchDesyndication
} from "./SolanaSplCustodyReplay.js"

const { Actor } = Report
const Custody = Steps.contracts.sysio.cust
const {
  SysioContractName,
  SysioCustDepositState,
  SysioCustConfigStatus,
  SysioCustAdmission,
  SysioCustDesyndicationStatus,
  SysioCustDesyndicationPurpose,
  SysioBondRequestState,
  SysioCustTokenRiskTier,
  SysioCustChainKind,
  SysioCustIncidentCause
} = SysioContracts
const Holder = { account: "splholder", keypairName: "spl-holder" }
const Receiver = { account: "splreceiver", keypairName: "spl-receiver" }
const Underwriters = [SyndicationScenario.Bonder, "splbonder"] as const
const Chain = Constants.SOLANA_CHAIN_CODENAME
const Precision = 6
const Unit = 10n ** BigInt(Precision)
const Deposit = 120n * Unit
const Funded = 2n * Deposit
const Valuation = 10_000_000n

/** What a flow fixture keeps of its mint's authorities, and the tier it is bound under. */
interface MintFixtureOptions {
  /** Keep the mint authority, so a strict bind is refused. */
  readonly retainMint?: boolean
  /** Keep the freeze authority, so the fixture can freeze ATAs and the vault. */
  readonly retainFreeze?: boolean
  /** The tier the pair's policy names. */
  readonly riskTier?: SysioContracts.SysioCustTokenRiskTier
  /** Whether the pair refuses screened holders. */
  readonly screening?: boolean
}

function mintFixture(
  code: string,
  options: MintFixtureOptions = {}
): MintFixture {
  const {
    retainMint = false,
    retainFreeze = false,
    riskTier = SysioCustTokenRiskTier.TOKEN_RISK_TIER_STRICT,
    screening = false
  } = options
  return {
    mint: outputKey<PublicKey>(code, "Classic SPL mint"),
    pair: { chain_code: Chain, token_code: code },
    decimals: Precision,
    wallet: Holder.keypairName,
    retainMint,
    retainFreeze,
    riskTier,
    screening
  }
}

function policyOf(fixture: MintFixture): SysioContracts.SysioCustPolicyType {
  return WireCustodyTool.defaultPolicy(
    Precision,
    Valuation,
    fixture.riskTier,
    fixture.screening
  )
}

const Primary = mintFixture("SPLONE")
const Secondary = mintFixture("SPLTWO")
const Restricted = mintFixture("SPLLOCK", { retainFreeze: true })
const MintHeld = mintFixture("SPLMINT", { retainMint: true })
const Issuer = mintFixture("SPLUSD", {
  retainMint: true,
  retainFreeze: true,
  riskTier: SysioCustTokenRiskTier.TOKEN_RISK_TIER_ISSUER_RISK,
  screening: true
})
const Fixtures = [Primary, Secondary, Restricted, MintHeld, Issuer]
const Policy = policyOf(Primary)
const DepositFee = WireSyndicationTool.feeOf(Deposit, Policy.deposit_fee_bps)
const Credited = Deposit - DepositFee
const Transfer = 90n * Unit
const Gross = 40n * Unit
const Fee = WireSyndicationTool.feeOf(Gross, Policy.withdrawal_fee_bps)
const Net = Gross - Fee
/** A pair's first desyndication: the withdrawal its recipient is paid. */
const SettledWithdrawalId = 1n
/** A pair's second desyndication: the withdrawal held pending, then cancelled. */
const CancelledWithdrawalId = 2n
/** A pair's first deposit event: its config result took sequence 1. */
const DepositSequence = 2n
/** The second pair's next deposit: its refund deposit and refund result took 2 and 3. */
const RedepositSequence = 4n
/** `sysio.cust`'s refusal of a screened holder's transfer or withdrawal. */
const ScreenedRefusal = "custody address is screened"
const IssuerWithdrawal = {
  ...Issuer.pair,
  holder: Receiver.account,
  gross: String(Gross),
  max_fee: String(Fee)
}
const Quote = outputKey<SysioContracts.SysioCustWithdrawalQuoteType>(
  "spl-quote",
  "WIRE's irreversible withdrawal quote"
)
const WriteOptions = SyndicationScenario.WriteOptions
const Finalized = SolanaClient.ConfirmationStatus.finalized
const SolanaOptions = {
  ...SyndicationScenario.OutpostOptions,
  commitment: Finalized
} as const
const Hop = ProtocolTiming.SingleHopBudgetMs
const VerifyOptions = ProtocolTiming.pollStepOptions(Hop)
const PollMs = ProtocolTiming.EpochVerifyPollIntervalMs
const BondIncrement =
  10n **
  BigInt(
    Constants.DepotPrecisionCap - WireSyndicationTool.BondIncrementDecimals
  )
const Coverage =
  ceilDiv(
    Deposit * Valuation * 15_000n,
    Unit * WireSyndicationTool.BasisPoints * BondIncrement
  ) * BondIncrement
const LiqProgressAmount = 1_000_000_000n

const Pair = Primary.pair
const Withdrawal = {
  ...Pair,
  holder: Receiver.account,
  gross: String(Gross),
  max_fee: String(Fee)
}

interface FundUnderwriterInput extends StepInput {
  readonly kind: "SolanaSplCustodyScenario.FundUnderwriterInput"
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
  readonly kind: "SolanaSplCustodyScenario.AcceptBondInput"
  readonly fixture: MintFixture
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
  readonly kind: "SolanaSplCustodyScenario.ClaimBondInput"
  readonly fixture: MintFixture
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
  fixture: MintFixture,
  sequence: bigint
) {
  await waitForDepotRead(ctx)
  return WireCustodyTool.readBondRequest(
    ctx.irreversibleWire,
    fixture.pair,
    sequence
  )
}

function walletKey(
  ctx: ClusterBuildContext,
  wallet = Holder.keypairName
): PublicKey {
  return loadWallet(ctx, wallet).publicKey
}

function walletAta(
  ctx: ClusterBuildContext,
  fixture: MintFixture,
  wallet: string
): PublicKey {
  return getAssociatedTokenAddressSync(
    ctx.outputs.assert(fixture.mint),
    walletKey(ctx, wallet)
  )
}

function vaultAddress(
  ctx: ClusterBuildContext,
  fixture: MintFixture
): PublicKey {
  return custodyAddresses(
    SolanaOutpostTarget.fromContext(ctx, Finalized).programId,
    ctx.outputs.assert(fixture.mint),
    fixture.pair
  ).vault
}

async function readMessages(
  ctx: ClusterBuildContext,
  type: AttestationType
): Promise<Uint8Array[]> {
  return readEnvelopeAttestations(
    oppDebuggingPath(ctx.config.clusterPath),
    DebugOutpostEndpointsType.OUTPOST_SOLANA_DEPOT,
    type
  )
}

function planConfigResult(
  fixture: MintFixture,
  revision: bigint,
  status: TokenConfigStatus,
  refusal: TokenConfigRefusal,
  mode: SysioContracts.SysioCustAdmission
): ClusterBuildStep {
  const pair = fixture.pair
  return verifyStep(
    Actor.BatchOperator,
    "verify-" + pair.token_code + "-revision-" + revision,
    "Match the circulated config result with irreversible depot configuration",
    async ctx => {
      const mint = ctx.outputs.assert(fixture.mint)
      const result = await pollFor(
        "custody config result",
        async () => {
          const config = await WireCustodyTool.readConfig(
            ctx.irreversibleWire,
            pair
          )
          if (!config || BigInt(config.pending_revision) !== 0n) return null
          const messages = (
            await readMessages(ctx, AttestationType.TOKEN_CONFIG_RESULT)
          ).map(bytes => TokenConfigResult.fromBinary(bytes))
          const message = messages.find(
            candidate =>
              candidate.revision === revision &&
              candidate.tokenCode === BigInt(SlugName.from(pair.token_code)) &&
              matchesSolanaMint(candidate.mint, mint)
          )
          return message ? { config, message } : null
        },
        Hop,
        PollMs
      )
      Assert.equal(
        result.message.chainCode,
        BigInt(SlugName.from(pair.chain_code))
      )
      Assert.equal(result.message.status, status)
      Assert.equal(result.message.refusal, refusal)
      Assert.ok(
        matchesProtoEnum(
          result.config.last_status,
          SysioCustConfigStatus,
          status
        )
      )
      if (status === TokenConfigStatus.APPLIED) {
        Assert.equal(BigInt(result.config.revision), revision)
        Assert.ok(
          matchesProtoEnum(result.config.current.mode, SysioCustAdmission, mode)
        )
        const vault = vaultAddress(ctx, fixture)
        Assert.deepEqual(Buffer.from(result.message.vault), vault.toBuffer())
        Assert.equal(
          result.config.vault.toLowerCase(),
          vault.toBuffer().toString("hex")
        )
        Assert.equal(
          await readTokenBalance(ctx, vault),
          result.message.vaultBalance
        )
      } else {
        Assert.equal(BigInt(result.config.revision), 0n)
      }
    },
    VerifyOptions
  )
}

interface Position {
  readonly held: bigint
  readonly issued: bigint
  readonly liability: bigint
  readonly parked?: bigint
  readonly holder?: bigint
  readonly receiver?: bigint
  readonly incident?: boolean
}

async function assertPosition(
  ctx: ClusterBuildContext,
  fixture: MintFixture,
  expected: Position
): Promise<void> {
  const wire = ctx.irreversibleWire,
    { parked = 0n, holder = 0n, receiver = 0n, incident = false } = expected,
    stat = await WireCustodyTool.readStat(wire, fixture.pair)
  Assert.ok(stat)
  Assert.equal(BigInt(stat.held), expected.held)
  Assert.equal(BigInt(stat.issued), expected.issued)
  Assert.equal(BigInt(stat.liability), expected.liability)
  Assert.equal(stat.incident, incident)
  Assert.equal(stat.vault_balance_observed, true)
  Assert.equal(BigInt(stat.vault_balance), expected.liability)
  Assert.equal(
    await readTokenBalance(ctx, vaultAddress(ctx, fixture)),
    expected.liability
  )
  Assert.equal(
    await WireCustodyTool.readParked(
      wire,
      fixture.pair,
      walletKey(ctx).toBytes()
    ),
    parked
  )
  Assert.equal(
    await WireCustodyTool.readBalance(wire, fixture.pair, Holder.account),
    holder
  )
  Assert.equal(
    await WireCustodyTool.readBalance(wire, fixture.pair, Receiver.account),
    receiver
  )
}

function planPosition(
  fixture: MintFixture,
  sequence: bigint,
  name: string,
  expected: Position,
  state?: SysioContracts.SysioCustDepositState
): ClusterBuildStep {
  return verifyStep(
    Actor.Sysio,
    name,
    "Verify exact finalized custody, parked and spendable units",
    async ctx => {
      await waitForDepotRead(ctx)
      if (state != null) {
        await pollUntil(
          name,
          async () => {
            const deposit = await WireCustodyTool.readDeposit(
              ctx.irreversibleWire,
              fixture.pair,
              sequence
            )
            return (
              deposit != null &&
              matchesProtoEnum(deposit.state, SysioCustDepositState, state)
            )
          },
          Hop,
          PollMs
        )
        const receipt = await WireCustodyTool.readDeposit(
          ctx.irreversibleWire,
          fixture.pair,
          sequence
        )
        Assert.equal(BigInt(receipt.gross), Deposit)
        Assert.equal(BigInt(receipt.fee), DepositFee)
        if (state === SysioCustDepositState.HELD) {
          const mint = ctx.outputs.assert(fixture.mint)
          const message = await pollFor(
            "finalized custody deposit",
            async () =>
              (await readMessages(ctx, AttestationType.SYNDICATE_TOKEN))
                .map(bytes => SyndicateToken.fromBinary(bytes))
                .find(
                  candidate =>
                    candidate.eventSequence === sequence &&
                    matchesSolanaMint(candidate.mint, mint)
                ),
            Hop,
            PollMs
          )
          Assert.equal(
            message.chainCode,
            BigInt(SlugName.from(fixture.pair.chain_code))
          )
          Assert.equal(
            message.gross?.tokenCode,
            BigInt(SlugName.from(fixture.pair.token_code))
          )
          Assert.equal(message.gross?.amount, Deposit)
          Assert.equal(message.maxFee, DepositFee)
          Assert.equal(message.liability, Deposit)
          Assert.equal(message.vaultBalance, Deposit)
          Assert.deepEqual(
            Buffer.from(message.depositor.address),
            walletKey(ctx).toBuffer()
          )
          Assert.equal(
            await readTokenBalance(
              ctx,
              walletAta(ctx, fixture, Holder.keypairName)
            ),
            Funded - Deposit
          )
        }
      }
      await assertPosition(ctx, fixture, expected)
    },
    VerifyOptions
  )
}

interface Settlement {
  readonly fixture: MintFixture
  readonly id: bigint
  readonly status: DesyndicateTokenStatus
  readonly net: bigint
  readonly vault: bigint
  readonly wallet: string
  readonly walletBalance: bigint
  readonly purpose: SysioContracts.SysioCustDesyndicationPurpose
}

function planSettlement(name: string, expected: Settlement): ClusterBuildStep {
  return verifyStep(
    Actor.SolanaOutpost,
    name,
    "Match exact finalized ATA receipt and irreversible WIRE closure",
    async ctx => {
      const {
        fixture,
        id,
        status,
        net,
        vault,
        wallet,
        walletBalance,
        purpose
      } = expected
      const mint = ctx.outputs.assert(fixture.mint)
      const result = await pollFor(
        name,
        async () => {
          const deposit = await WireCustodyTool.readReturn(
            ctx.irreversibleWire,
            fixture.pair,
            id
          )
          if (
            !deposit ||
            !matchesProtoEnum(deposit.status, SysioCustDesyndicationStatus, status)
          )
            return null
          const message = (
            await readMessages(ctx, AttestationType.DESYNDICATE_TOKEN_RESULT)
          )
            .map(bytes => DesyndicateTokenResult.fromBinary(bytes))
            .find(
              candidate =>
                candidate.desyndicationId === id &&
                candidate.eventSequence === BigInt(deposit.result_sequence) &&
                matchesSolanaMint(candidate.mint, mint)
            )
          return message ? { deposit, message } : null
        },
        Hop,
        PollMs
      )
      Assert.equal(
        result.message.chainCode,
        BigInt(SlugName.from(fixture.pair.chain_code))
      )
      Assert.equal(
        result.message.tokenCode,
        BigInt(SlugName.from(fixture.pair.token_code))
      )
      Assert.equal(result.message.status, status)
      Assert.equal(
        result.message.paid,
        status === DesyndicateTokenStatus.PAID ? net : 0n
      )
      Assert.equal(result.message.liability, vault)
      Assert.equal(result.message.vaultBalance, vault)
      Assert.equal(
        Buffer.from(result.message.desyndicationDigest).toString("hex"),
        result.deposit.digest
      )
      Assert.equal(BigInt(result.deposit.net), net)
      Assert.ok(
        matchesProtoEnum(
          result.deposit.purpose,
          SysioCustDesyndicationPurpose,
          purpose
        )
      )
      Assert.ok(
        BigInt(result.deposit.audit_until) > 0n &&
          result.deposit.result_epoch >= result.deposit.sent_epoch
      )
      Assert.equal(result.deposit.credit_pending, false)
      Assert.equal(
        await readTokenBalance(ctx, walletAta(ctx, fixture, wallet)),
        walletBalance
      )
      const stat = await WireCustodyTool.readStat(
        ctx.irreversibleWire,
        fixture.pair
      )
      Assert.ok(stat)
      Assert.equal(BigInt(stat.unpaid_withdrawals), 0n)
      Assert.equal(BigInt(stat.unpaid_refunds), 0n)
      Assert.equal(BigInt(stat.withheld_cancellations), 0n)
    },
    VerifyOptions
  )
}

function planBondRound(
  fixture: MintFixture,
  sequence: bigint
): ClusterBuildStep.Any[] {
  const code = fixture.pair.token_code,
    crank = { ...fixture.pair, limit: 1 },
    windowMs =
      policyOf(fixture).challenge_window_sec * ProtocolTiming.MsPerSecond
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
        Assert.equal(
          request.window_sec,
          policyOf(fixture).challenge_window_sec
        )
      }
    ),
    ...Underwriters.map(underwriter =>
      ClusterBuildStep.create<ClusterBuildContext, AcceptBondInput>(
        Actor.Underwriter,
        code + "-bond-" + underwriter,
        "Accept half the custody coverage",
        WriteOptions,
        {
          kind: "SolanaSplCustodyScenario.AcceptBondInput",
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
  fixture: MintFixture,
  sequence: bigint
): ClusterBuildStep.Any[] {
  return Underwriters.map(underwriter =>
    ClusterBuildStep.create<ClusterBuildContext, ClaimBondInput>(
      Actor.Underwriter,
      fixture.pair.token_code + "-claim-" + underwriter,
      "Reclaim the approved bond's stake",
      WriteOptions,
      {
        kind: "SolanaSplCustodyScenario.ClaimBondInput",
        fixture,
        sequence,
        underwriter
      },
      runClaimBond
    )
  )
}

interface AdmissionOutcome {
  readonly status: TokenConfigStatus
  readonly refusal: TokenConfigRefusal
}

/** The outpost's answer to a fixture's first revision: issuer-risk admits held authorities, strict refuses them. */
function admissionOf(fixture: MintFixture): AdmissionOutcome {
  const applied = {
      status: TokenConfigStatus.APPLIED,
      refusal: TokenConfigRefusal.NONE
    },
    refused = (refusal: TokenConfigRefusal) => ({
      status: TokenConfigStatus.REFUSED,
      refusal
    })
  return match(fixture)
    .with(
      { riskTier: SysioCustTokenRiskTier.TOKEN_RISK_TIER_ISSUER_RISK },
      () => applied
    )
    .with({ retainMint: true }, () =>
      refused(TokenConfigRefusal.MINT_AUTHORITY_PRESENT)
    )
    .with({ retainFreeze: true }, () =>
      refused(TokenConfigRefusal.FREEZE_AUTHORITY_PRESENT)
    )
    .otherwise(() => applied)
}

/** Settle a strict-admission classic SPL position through the local Solana outpost and WIRE. */
export class SolanaSplCustodyScenario extends FlowScenario {
  readonly name = "flow-solana-spl-custody"
  readonly description =
    "Underwrite and settle plain SPL custody, cancellations and refunds"
  override readonly defaults: ClusterBuildOptions = {
    epochDurationSec: SyndicationScenario.EpochDurationSec,
    producerCount: 3,
    batchOperatorCount: 3,
    underwriterCount: 0,
    enableMockSyndicationImport: true,
    enableMockLiqPools: true
  }

  plan(cluster: ClusterBuild): void {
    this.planSetup(cluster)
    this.planAdmission(cluster)
    this.planUnderwriting(cluster)
    this.planWithdrawal(cluster)
    this.planCancellation(cluster)
    this.planRefund(cluster)
    this.planIssuerSettlement(cluster)
    this.planIssuerScreening(cluster)
    this.planIssuerIncident(cluster)
    this.planRecovery(cluster)
  }

  private planSetup(cluster: ClusterBuild): void {
    ClusterBuildPhase.create(
      cluster,
      "CustodySetup",
      "Check the empty allowlist and provision the local actors"
    ).push(
      verifyStep(
        Actor.Sysio,
        "no-default-mints",
        "Confirm the custody ledger starts without mint configurations",
        async ctx => {
          await waitForDepotRead(ctx)
          const { rows, more } = await ctx.irreversibleWire
            .getSysioContract(SysioContractName.cust)
            .tables.config.query({ limit: 1 })
          Assert.deepEqual(rows, [])
          Assert.equal(more, false)
        },
        VerifyOptions
      ),
      ...[Holder, Receiver].flatMap(user => [
        Steps.account.planCreateKeyed(
          Actor.User,
          "create-" + user.account,
          "Create a WIRE custody account",
          WriteOptions,
          user.account,
          Constants.DEV_K1_PUBLIC_KEY
        ),
        SolanaFundingTool.planKeypairAirdrop(
          Actor.User,
          "fund-" + user.keypairName,
          "Fund the local Solana wallet",
          SolanaOptions,
          user.keypairName,
          SyndicationScenario.Funding
        )
      ]),
      SyndicationUserSteps.planLinkSolanaKey(
        Actor.User,
        "link-receiver",
        "Link the second wallet as the withdrawal destination",
        WriteOptions,
        Receiver.account,
        Receiver.keypairName
      ),
      Steps.account.planCreateKeyed(
        Actor.Underwriter,
        "create-first-underwriter",
        "Create the LIQSOL seed holder",
        WriteOptions,
        Underwriters[0],
        Constants.DEV_K1_PUBLIC_KEY
      ),
      SyndicationUserSteps.planLinkSolanaKey(
        Actor.Underwriter,
        "link-first-underwriter",
        "Sweep the LIQSOL seed to the underwriter",
        WriteOptions,
        Underwriters[0],
        Steps.registry.MockSyndicationBonderLabel
      ),
      SolanaLiqSyndicationTool.planSetLiqTokenAddress(
        Actor.SolanaOutpost,
        "map-liqsol",
        "Map the separate LIQSOL mint",
        SolanaOptions,
        SyndicationScenario.TokenCode
      ),
      SolanaLiqSyndicationTool.planDepositForLiqsol(
        Actor.User,
        "fund-liqsol-progress",
        "Acquire real LIQSOL for the replay liveness proof",
        SolanaOptions,
        Holder.keypairName,
        SyndicationScenario.Deposit
      ),
      SolanaLiqSyndicationTool.planSetWireState(
        Actor.SolanaOutpost,
        "launching",
        "Enter Launching",
        SolanaOptions,
        WireState.launching
      ),
      SolanaLiqSyndicationTool.planSetWireState(
        Actor.SolanaOutpost,
        "post-launch",
        "Enter PostLaunch",
        SolanaOptions,
        WireState.postLaunch
      )
    )
  }

  private planAdmission(cluster: ClusterBuild): void {
    const registryActions = [
      MintAction.Regtoken,
      MintAction.Activtoken,
      MintAction.Regctok,
      MintAction.Activctok
    ]
    Fixtures.forEach(fixture => {
      const code = fixture.pair.token_code,
        { status, refusal } = admissionOf(fixture),
        mintActions = [
          MintAction.CreateMint,
          MintAction.CreateSource,
          MintAction.MintSupply,
          ...(fixture.retainMint ? [] : [MintAction.RemoveMintAuthority]),
          ...(fixture.retainFreeze ? [] : [MintAction.RemoveFreezeAuthority])
        ]
      ClusterBuildPhase.create(
        cluster,
        "Config" + code,
        "Provision and configure " + code
      ).push(
        ...mintActions.map(action =>
          planMintAction(
            Actor.User,
            code + "-" + action,
            action + " for " + code,
            SolanaOptions,
            action,
            fixture,
            Funded
          )
        ),
        ...registryActions.map(action =>
          planMintAction(
            Actor.Sysio,
            code + "-" + action,
            action + " for " + code,
            WriteOptions,
            action,
            fixture
          )
        ),
        Custody.planSetconfig(
          Actor.Sysio,
          "enable-" + code,
          "Propose a custody policy for " + code,
          WriteOptions,
          {
            ...fixture.pair,
            settings: policyOf(fixture),
            clear_incident_sequence: "0"
          }
        ),
        planConfigResult(
          fixture,
          1n,
          status,
          refusal,
          SysioCustAdmission.TOKEN_ADMISSION_ENABLED
        )
      )
    })
  }

  private planUnderwriting(cluster: ClusterBuild): void {
    ClusterBuildPhase.create(
      cluster,
      "Underwrite",
      "Hold and underwrite the first finalized deposit"
    ).push(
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
          kind: "SolanaSplCustodyScenario.FundUnderwriterInput",
          data: {
            from: Underwriters[0],
            to: Underwriters[1],
            quantity: "2.000000000 LIQSOL",
            memo: "SPL custody bond"
          }
        },
        runFundUnderwriter
      ),
      planDepositSpl(
        Actor.User,
        "deposit-primary",
        "Finalize a classic SPL transfer into the canonical vault",
        SolanaOptions,
        Primary,
        1n,
        Deposit,
        DepositFee,
        SysioCustTokenRiskTier.TOKEN_RISK_TIER_STRICT
      ),
      planPosition(
        Primary,
        DepositSequence,
        "held-units",
        { held: Deposit, issued: 0n, liability: Deposit },
        SysioCustDepositState.HELD
      ),
      planPosition(Secondary, DepositSequence, "isolated-empty-second-mint", {
        held: 0n,
        issued: 0n,
        liability: 0n
      }),
      ...planBondRound(Primary, DepositSequence),
      planPosition(
        Primary,
        DepositSequence,
        "parked-units",
        { held: 0n, issued: Deposit, liability: Deposit, parked: Credited },
        SysioCustDepositState.CREDITED
      ),
      ...planClaimBonds(Primary, DepositSequence)
    )
  }

  private planWithdrawal(cluster: ClusterBuild): void {
    ClusterBuildPhase.create(
      cluster,
      "SpendAndWithdraw",
      "Link, sweep, transfer and settle exact SPL units"
    ).push(
      SyndicationUserSteps.planLinkSolanaKey(
        Actor.User,
        "link-holder",
        "Authenticate the holder's Solana wallet",
        WriteOptions,
        Holder.account,
        Holder.keypairName
      ),
      Custody.planSweep(
        Actor.User,
        "sweep-parked",
        "Move parked units into the linked holder's spendable balance",
        WriteOptions,
        { ...Pair, holder: Holder.account },
        Holder.account
      ),
      planPosition(Primary, DepositSequence, "swept-units", {
        held: 0n,
        issued: Deposit,
        liability: Deposit,
        holder: Credited
      }),
      Custody.planTransfer(
        Actor.User,
        "transfer-spl",
        "Transfer units to the second WIRE account",
        WriteOptions,
        {
          ...Pair,
          from: Holder.account,
          to: Receiver.account,
          amount: String(Transfer),
          memo: "SPL custody transfer"
        }
      ),
      planPosition(Primary, DepositSequence, "transferred-units", {
        held: 0n,
        issued: Deposit,
        liability: Deposit,
        holder: Credited - Transfer,
        receiver: Transfer
      }),
      Custody.planQuote(
        Actor.User,
        "quote-withdrawal",
        "Read the canonical on-chain fee and net amount",
        WriteOptions,
        { ...Pair, gross: String(Gross) },
        Receiver.account,
        Quote
      ),
      planCreateDestination(
        Actor.User,
        "create-receiver-destination",
        "Create the second wallet's canonical ATA for the custody mint",
        SolanaOptions,
        Primary,
        Receiver.keypairName
      ),
      verifyStep(
        Actor.User,
        "verify-quote-and-destination",
        "Check exact quote and empty destination ATA",
        async ctx => {
          const quote = ctx.outputs.assert(Quote)
          Assert.equal(BigInt(quote.fee), Fee)
          Assert.equal(BigInt(quote.net), Net)
          Assert.equal(
            await readTokenBalance(
              ctx,
              walletAta(ctx, Primary, Receiver.keypairName)
            ),
            0n
          )
        }
      ),
      Custody.planWithdraw(
        Actor.User,
        "withdraw-spl",
        "Queue the quoted withdrawal to the second wallet",
        WriteOptions,
        Withdrawal
      ),
      planSettlement("paid-withdrawal", {
        fixture: Primary,
        id: SettledWithdrawalId,
        status: DesyndicateTokenStatus.PAID,
        net: Net,
        vault: Deposit - Net,
        wallet: Receiver.keypairName,
        walletBalance: Net,
        purpose: SysioCustDesyndicationPurpose.DESYNDICATE_TOKEN_PURPOSE_WITHDRAWAL
      }),
      verifyStep(
        Actor.Sysio,
        "capture-settled-desyndication-envelope",
        "Match the retained relay envelope to the irreversible desyndication receipt",
        async ctx => {
          const receipt = await WireCustodyTool.readReturn(
            ctx.irreversibleWire,
            Pair,
            SettledWithdrawalId
          )
          Assert.ok(
            receipt &&
              matchesProtoEnum(
                receipt.status,
                SysioCustDesyndicationStatus,
                DesyndicateTokenStatus.PAID
              )
          )
          const balance = await readTokenBalance(
            ctx,
            walletAta(ctx, Primary, Receiver.keypairName)
          )
          Assert.equal(balance, Net)
          await captureSettledWithdrawal(
            ctx,
            receipt,
            ctx.outputs.assert(Primary.mint),
            balance
          )
        },
        VerifyOptions
      ),
      planPosition(Primary, DepositSequence, "settled-units", {
        held: 0n,
        issued: Deposit - Net,
        liability: Deposit - Net,
        holder: Credited - Transfer,
        receiver: Transfer - Gross
      })
    )
  }

  private planCancellation(cluster: ClusterBuild): void {
    ClusterBuildPhase.create(
      cluster,
      "CancelAndRecredit",
      "Cancel a finalized pending Solana desyndication and restore its net"
    ).push(
      planFreeze(
        Actor.SolanaOutpost,
        "freeze-solana",
        "Freeze desyndications on the Solana outpost",
        SolanaOptions,
        true
      ),
      Custody.planWithdraw(
        Actor.User,
        "queue-while-frozen",
        "Queue a second withdrawal while Solana desyndications are frozen",
        WriteOptions,
        Withdrawal
      ),
      verifyStep(
        Actor.SolanaOutpost,
        "pending-cancellation-target",
        "Observe the retained desyndication and unchanged wallet at finality",
        async ctx => {
          await pollUntil(
            "pending Solana desyndication",
            async () => {
              const row = await WireCustodyTool.readReturn(
                ctx.irreversibleWire,
                Pair,
                CancelledWithdrawalId
              )
              return (
                row?.sent_epoch > 0 &&
                (await readDesyndicationExists(
                  ctx,
                  Primary,
                  CancelledWithdrawalId
                ))
              )
            },
            Hop,
            PollMs
          )
          const stat = await WireCustodyTool.readStat(
            ctx.irreversibleWire,
            Pair
          )
          Assert.equal(BigInt(stat.unpaid_withdrawals), Net)
          Assert.equal(BigInt(stat.issued), Deposit - 2n * Net)
          Assert.equal(BigInt(stat.liability), Deposit - Net)
          Assert.equal(
            await readTokenBalance(
              ctx,
              walletAta(ctx, Primary, Receiver.keypairName)
            ),
            Net
          )
        },
        VerifyOptions
      ),
      Custody.planCanceldesynd(
        Actor.Sysio,
        "cancel-pending-desyndication",
        "Send a governed cancellation for the pending withdrawal",
        WriteOptions,
        { ...Pair, desyndication_id: String(CancelledWithdrawalId) }
      ),
      planSettlement("cancelled-withdrawal", {
        fixture: Primary,
        id: CancelledWithdrawalId,
        status: DesyndicateTokenStatus.CANCELLED,
        net: Net,
        vault: Deposit - Net,
        wallet: Receiver.keypairName,
        walletBalance: Net,
        purpose: SysioCustDesyndicationPurpose.DESYNDICATE_TOKEN_PURPOSE_WITHDRAWAL
      }),
      planPosition(Primary, DepositSequence, "recredited-units", {
        held: 0n,
        issued: Deposit - Net,
        liability: Deposit - Net,
        holder: Credited - Transfer,
        receiver: Transfer - Gross - Fee
      }),
      planFreeze(
        Actor.SolanaOutpost,
        "unfreeze-solana",
        "Resume Solana desyndications",
        SolanaOptions,
        false
      ),
      Custody.planSetconfig(
        Actor.Sysio,
        "drain-live-position",
        "Disable deposits while preserving the live withdrawal liability",
        WriteOptions,
        {
          ...Pair,
          settings: {
            ...Policy,
            mode: SysioCustAdmission.TOKEN_ADMISSION_DRAIN
          },
          clear_incident_sequence: "0"
        }
      ),
      planConfigResult(
        Primary,
        2n,
        TokenConfigStatus.APPLIED,
        TokenConfigRefusal.NONE,
        SysioCustAdmission.TOKEN_ADMISSION_DRAIN
      )
    )
  }

  private planRefund(cluster: ClusterBuild): void {
    ClusterBuildPhase.create(
      cluster,
      "RefundSecondMint",
      "Refund an unbonded second-mint deposit to its source wallet"
    ).push(
      planDepositSpl(
        Actor.User,
        "deposit-secondary",
        "Finalize the second mint's deposit",
        SolanaOptions,
        Secondary,
        1n,
        Deposit,
        DepositFee,
        SysioCustTokenRiskTier.TOKEN_RISK_TIER_STRICT
      ),
      planPosition(
        Secondary,
        DepositSequence,
        "second-held-independently",
        { held: Deposit, issued: 0n, liability: Deposit },
        SysioCustDepositState.HELD
      ),
      planPosition(Primary, DepositSequence, "primary-unaffected-by-secondary", {
        held: 0n,
        issued: Deposit - Net,
        liability: Deposit - Net,
        holder: Credited - Transfer,
        receiver: Transfer - Gross - Fee
      }),
      Custody.planCrank(
        Actor.Sysio,
        "open-secondary-bond",
        "Open the second mint's underwriting request",
        WriteOptions,
        { ...Secondary.pair, limit: 1 },
        Holder.account
      ),
      Custody.planCrank(
        Actor.Sysio,
        "record-secondary-bond-id",
        "Persist the second deposit's canonical bond request ID",
        WriteOptions,
        { ...Secondary.pair, limit: 1 },
        Holder.account
      ),
      verifyStep(
        Actor.User,
        "refund-source-debited",
        "Check the full deposit left the original ATA and the bond is open",
        async ctx => {
          Assert.equal(
            await readTokenBalance(
              ctx,
              walletAta(ctx, Secondary, Holder.keypairName)
            ),
            Funded - Deposit
          )
          const request = await readDepositBond(ctx, Secondary, DepositSequence)
          Assert.ok(
            matchesProtoEnum(
              request.state,
              SysioBondRequestState,
              SysioBondRequestState.OPEN
            )
          )
        }
      ),
      Custody.planRefund(
        Actor.User,
        "refund-held-spl",
        "Ask to release the unbonded hold back to the original Solana wallet",
        WriteOptions,
        {
          ...Secondary.pair,
          holder: Holder.account,
          sequence: String(DepositSequence)
        },
        Custody.RefundAuthorizer.holder
      ),
      Custody.planCrank(
        Actor.Sysio,
        "queue-refund",
        "Dispatch the second pair's refund intent",
        WriteOptions,
        { ...Secondary.pair, limit: 1 },
        Holder.account
      ),
      planSettlement("paid-refund", {
        fixture: Secondary,
        id: 1n,
        status: DesyndicateTokenStatus.PAID,
        net: Deposit,
        vault: 0n,
        wallet: Holder.keypairName,
        walletBalance: Funded,
        purpose:
          SysioCustDesyndicationPurpose.DESYNDICATE_TOKEN_PURPOSE_REFUND
      }),
      planPosition(
        Secondary,
        DepositSequence,
        "refund-closed",
        { held: 0n, issued: 0n, liability: 0n },
        SysioCustDepositState.REFUNDED
      )
    )
  }

  private planIssuerSettlement(cluster: ClusterBuild): void {
    ClusterBuildPhase.create(
      cluster,
      "IssuerSettlement",
      "Admit, underwrite, spend and settle an issuer-risk pair whose issuer keeps both authorities"
    ).push(
      // A transfer bills the sender for the recipient's new balance row, and the
      // strict pairs have spent the allowance each account was created with.
      ...[Holder, Receiver].map(user =>
        Steps.account.planRamGrant(
          Actor.Sysio,
          "SPLUSD-fund-" + user.account + "-ram",
          "Fund the RAM the issuer pair's balance and withdrawal rows bill to the account",
          WriteOptions,
          user.account,
          ClusterBuildDefaults.CustodyAccountRamBytes
        )
      ),
      planDepositSpl(
        Actor.User,
        "SPLUSD-deposit-wrong-tier",
        "Refuse a deposit that acknowledges the strict tier for an issuer-risk pair",
        SolanaOptions,
        Issuer,
        1n,
        Deposit,
        DepositFee,
        SysioCustTokenRiskTier.TOKEN_RISK_TIER_STRICT,
        RiskTierNotAcknowledged
      ),
      planDepositSpl(
        Actor.User,
        "SPLUSD-deposit",
        "Finalize a deposit that acknowledges the issuer-risk tier",
        SolanaOptions,
        Issuer,
        1n,
        Deposit,
        DepositFee,
        SysioCustTokenRiskTier.TOKEN_RISK_TIER_ISSUER_RISK
      ),
      planPosition(
        Issuer,
        DepositSequence,
        "SPLUSD-held",
        { held: Deposit, issued: 0n, liability: Deposit },
        SysioCustDepositState.HELD
      ),
      ...planBondRound(Issuer, DepositSequence),
      planPosition(
        Issuer,
        DepositSequence,
        "SPLUSD-credited",
        { held: 0n, issued: Deposit, liability: Deposit, holder: Credited },
        SysioCustDepositState.CREDITED
      ),
      ...planClaimBonds(Issuer, DepositSequence),
      Custody.planTransfer(
        Actor.User,
        "SPLUSD-transfer",
        "Transfer issuer-risk units to the second WIRE account",
        WriteOptions,
        {
          ...Issuer.pair,
          from: Holder.account,
          to: Receiver.account,
          amount: String(Transfer),
          memo: "SPL custody transfer"
        }
      ),
      planCreateDestination(
        Actor.User,
        "SPLUSD-create-receiver-destination",
        "Create the second wallet's canonical ATA for the issuer-risk mint",
        SolanaOptions,
        Issuer,
        Receiver.keypairName
      ),
      Custody.planWithdraw(
        Actor.User,
        "SPLUSD-withdraw",
        "Withdraw issuer-risk units to the second wallet",
        WriteOptions,
        IssuerWithdrawal
      ),
      planSettlement("SPLUSD-paid-withdrawal", {
        fixture: Issuer,
        id: SettledWithdrawalId,
        status: DesyndicateTokenStatus.PAID,
        net: Net,
        vault: Deposit - Net,
        wallet: Receiver.keypairName,
        walletBalance: Net,
        purpose: SysioCustDesyndicationPurpose.DESYNDICATE_TOKEN_PURPOSE_WITHDRAWAL
      }),
      planPosition(Issuer, DepositSequence, "SPLUSD-settled", {
        held: 0n,
        issued: Deposit - Net,
        liability: Deposit - Net,
        holder: Credited - Transfer,
        receiver: Transfer - Gross
      }),
      planSetWalletFrozen(
        Actor.User,
        "SPLUSD-freeze-receiver",
        "The issuer freezes the recipient's ATA",
        SolanaOptions,
        Issuer,
        Receiver.keypairName,
        TokenAccountAction.freeze
      ),
      Custody.planWithdraw(
        Actor.User,
        "SPLUSD-withdraw-to-frozen",
        "Withdraw to the frozen recipient ATA",
        WriteOptions,
        IssuerWithdrawal
      ),
      verifyStep(
        Actor.SolanaOutpost,
        "SPLUSD-pending-frozen-recipient",
        "Observe the dispatched withdrawal held pending on the outpost",
        async ctx => {
          await pollUntil(
            "pending issuer-risk desyndication",
            async () => {
              const row = await WireCustodyTool.readReturn(
                ctx.irreversibleWire,
                Issuer.pair,
                CancelledWithdrawalId
              )
              return (
                row?.sent_epoch > 0 &&
                (await readDesyndicationExists(
                  ctx,
                  Issuer,
                  CancelledWithdrawalId
                ))
              )
            },
            Hop,
            PollMs
          )
          Assert.equal(
            await readTokenBalance(
              ctx,
              walletAta(ctx, Issuer, Receiver.keypairName)
            ),
            Net
          )
        },
        VerifyOptions
      ),
      Custody.planCanceldesynd(
        Actor.Sysio,
        "SPLUSD-cancel-pending",
        "Cancel the withdrawal held by the frozen recipient",
        WriteOptions,
        { ...Issuer.pair, desyndication_id: String(CancelledWithdrawalId) }
      ),
      planSettlement("SPLUSD-cancelled-withdrawal", {
        fixture: Issuer,
        id: CancelledWithdrawalId,
        status: DesyndicateTokenStatus.CANCELLED,
        net: Net,
        vault: Deposit - Net,
        wallet: Receiver.keypairName,
        walletBalance: Net,
        purpose: SysioCustDesyndicationPurpose.DESYNDICATE_TOKEN_PURPOSE_WITHDRAWAL
      }),
      planPosition(Issuer, DepositSequence, "SPLUSD-recredited", {
        held: 0n,
        issued: Deposit - Net,
        liability: Deposit - Net,
        holder: Credited - Transfer,
        receiver: Transfer - Gross - Fee
      }),
      planSetWalletFrozen(
        Actor.User,
        "SPLUSD-thaw-receiver",
        "The issuer thaws the recipient's ATA",
        SolanaOptions,
        Issuer,
        Receiver.keypairName,
        TokenAccountAction.thaw
      )
    )
  }

  private planIssuerScreening(cluster: ClusterBuild): void {
    const screened = {
      addresses: [
        {
          kind: SysioCustChainKind.CHAIN_KIND_WIRE,
          account: Holder.account,
          address: ""
        }
      ]
    }
    ClusterBuildPhase.create(
      cluster,
      "IssuerScreening",
      "Refuse a screened WIRE holder's transfer and withdrawal, then unscreen it"
    ).push(
      Custody.planScreen(
        Actor.Sysio,
        "SPLUSD-screen-holder",
        "Screen the holder's WIRE account",
        WriteOptions,
        screened
      ),
      Custody.planTransfer(
        Actor.User,
        "SPLUSD-screened-transfer",
        "Refuse the screened holder's transfer",
        WriteOptions,
        {
          ...Issuer.pair,
          from: Holder.account,
          to: Receiver.account,
          amount: String(Unit),
          memo: "screened transfer"
        },
        ScreenedRefusal
      ),
      Custody.planWithdraw(
        Actor.User,
        "SPLUSD-screened-withdraw",
        "Refuse the screened holder's withdrawal",
        WriteOptions,
        { ...IssuerWithdrawal, holder: Holder.account },
        ScreenedRefusal
      ),
      Custody.planUnscreen(
        Actor.Sysio,
        "SPLUSD-unscreen-holder",
        "Unscreen the holder's WIRE account",
        WriteOptions,
        screened
      ),
      planPosition(Issuer, DepositSequence, "SPLUSD-screening-unchanged", {
        held: 0n,
        issued: Deposit - Net,
        liability: Deposit - Net,
        holder: Credited - Transfer,
        receiver: Transfer - Gross - Fee
      })
    )
  }

  private planIssuerIncident(cluster: ClusterBuild): void {
    const issuerSettled = {
      held: 0n,
      issued: Deposit - Net,
      liability: Deposit - Net,
      holder: Credited - Transfer,
      receiver: Transfer - Gross - Fee
    }
    ClusterBuildPhase.create(
      cluster,
      "IssuerIncident",
      "Freeze the issuer-risk vault: the pair incident opens without the cord, and other pairs keep settling"
    ).push(
      planSetVaultFrozen(
        Actor.User,
        "SPLUSD-freeze-vault",
        "The issuer freezes the custody vault",
        SolanaOptions,
        Issuer,
        TokenAccountAction.freeze
      ),
      planCheckVault(
        Actor.User,
        "SPLUSD-check-vault",
        "Report the frozen vault from the outpost",
        SolanaOptions,
        Issuer,
        Holder.keypairName
      ),
      verifyStep(
        Actor.Sysio,
        "SPLUSD-incident-open",
        "Observe the pair incident at irreversibility with the cord not pulled",
        async ctx => {
          const incident = await pollFor(
            "frozen-vault incident",
            async () => {
              const row = await WireCustodyTool.readIncident(
                ctx.irreversibleWire,
                Issuer.pair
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
            Issuer.pair
          )
          Assert.equal(stat.incident, true)
          Assert.notEqual((await WireSyndicationTool.readCord(ctx))?.pulled, true)
        },
        VerifyOptions
      ),
      planDepositSpl(
        Actor.User,
        "SPLTWO-redeposit",
        "Deposit the strict second mint while the issuer-risk pair is in incident",
        SolanaOptions,
        Secondary,
        1n,
        Deposit,
        DepositFee,
        SysioCustTokenRiskTier.TOKEN_RISK_TIER_STRICT
      ),
      planPosition(
        Secondary,
        RedepositSequence,
        "SPLTWO-redeposit-held",
        { held: Deposit, issued: 0n, liability: Deposit },
        SysioCustDepositState.HELD
      ),
      ...planBondRound(Secondary, RedepositSequence),
      planPosition(
        Secondary,
        RedepositSequence,
        "SPLTWO-redeposit-credited",
        { held: 0n, issued: Deposit, liability: Deposit, holder: Credited },
        SysioCustDepositState.CREDITED
      ),
      ...planClaimBonds(Secondary, RedepositSequence),
      Custody.planWithdraw(
        Actor.User,
        "SPLTWO-withdraw",
        "Withdraw the strict second mint during the issuer-risk incident",
        WriteOptions,
        {
          ...Secondary.pair,
          holder: Holder.account,
          gross: String(Gross),
          max_fee: String(Fee)
        }
      ),
      planSettlement("SPLTWO-paid-withdrawal", {
        fixture: Secondary,
        id: 2n,
        status: DesyndicateTokenStatus.PAID,
        net: Net,
        vault: Deposit - Net,
        wallet: Holder.keypairName,
        walletBalance: Funded - Deposit + Net,
        purpose: SysioCustDesyndicationPurpose.DESYNDICATE_TOKEN_PURPOSE_WITHDRAWAL
      }),
      planPosition(Secondary, RedepositSequence, "SPLTWO-settled", {
        held: 0n,
        issued: Deposit - Net,
        liability: Deposit - Net,
        holder: Credited - Gross
      }),
      planSetVaultFrozen(
        Actor.User,
        "SPLUSD-thaw-vault",
        "The issuer thaws the custody vault",
        SolanaOptions,
        Issuer,
        TokenAccountAction.thaw
      ),
      planClearIncidentConfig(
        Actor.Sysio,
        "SPLUSD-clearing-config",
        "Propose a revision that names the outpost incident to clear",
        WriteOptions,
        Issuer,
        policyOf(Issuer)
      ),
      planConfigResult(
        Issuer,
        2n,
        TokenConfigStatus.APPLIED,
        TokenConfigRefusal.NONE,
        SysioCustAdmission.TOKEN_ADMISSION_ENABLED
      ),
      verifyStep(
        Actor.Sysio,
        "SPLUSD-clear-ready",
        "Check the outpost cleared its incident and a later event proved solvency",
        async ctx => {
          const ready = await pollFor(
            "issuer-risk clear preconditions",
            async () => {
              const incident = await WireCustodyTool.readIncident(
                ctx.irreversibleWire,
                Issuer.pair
              )
              const stat = await WireCustodyTool.readStat(
                ctx.irreversibleWire,
                Issuer.pair
              )
              const proofAfter = [
                BigInt(incident.opened_at),
                BigInt(incident.proof_required_after)
              ].reduce((left, right) => (left > right ? left : right))
              return incident.outpost_clear_applied &&
                BigInt(stat.solvency_sequence) > proofAfter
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
        "SPLUSD-clear",
        "Clear the issuer-risk pair incident",
        WriteOptions,
        Issuer.pair
      ),
      planPosition(Issuer, DepositSequence, "SPLUSD-cleared", issuerSettled)
    )
  }

  private planRecovery(cluster: ClusterBuild): void {
    ClusterBuildPhase.create(
      cluster,
      "ReplayAndLIQ",
      "Restart the relays, replay the settled SPL envelope and verify LIQSOL progress"
    ).push(
      ...NodeConfig.batchOperatorNodes(cluster.context.config).map(node =>
        Steps.processes.nodeop.planRestart(
          Actor.BatchOperator,
          "restart-" + node.name,
          "Restart the relay with its retained data",
          VerifyOptions,
          node.name
        )
      ),
      planReplayDesyndication(
        Actor.BatchOperator,
        "replay-settled-spl-envelope",
        "Resend the original SPL desyndication envelope and observe finalized late deliveries",
        ProtocolTiming.pollStepOptions(ProtocolTiming.DoubleHopBudgetMs)
      ),
      planRedispatchDesyndication(
        Actor.BatchOperator,
        "redispatch-settled-spl-envelope",
        "Request dispatch again and observe the finalized late-dispatch no-op",
        SolanaOptions
      ),
      verifyStep(
        Actor.SolanaOutpost,
        "verify-inert-spl-replay",
        "Compare the original WIRE desyndication receipt and finalized recipient ATA after replay",
        async ctx => {
          const snapshot = ctx.outputs.assert(SettledWithdrawal)
          const receipt = await WireCustodyTool.readReturn(
            ctx.irreversibleWire,
            Pair,
            BigInt(snapshot.receipt.key.id)
          )
          Assert.deepEqual(receipt, snapshot.receipt)
          Assert.equal(
            await readTokenBalance(
              ctx,
              walletAta(ctx, Primary, Receiver.keypairName)
            ),
            snapshot.destinationBalance
          )
          await assertPosition(ctx, Primary, {
            held: 0n,
            issued: Deposit - Net,
            liability: Deposit - Net,
            holder: Credited - Transfer,
            receiver: Transfer - Gross - Fee
          })
        },
        VerifyOptions
      ),
      planSyndicateLiqsol(
        Actor.User,
        "syndicate-liqsol",
        "Circulate an ordinary LIQSOL syndication after relay restart",
        SolanaOptions,
        Holder.keypairName,
        LiqProgressAmount
      ),
      verifyStep(
        Actor.BatchOperator,
        "liqs-after-replay",
        "Observe finalized LIQSOL intake after the replay",
        async ctx => {
          await pollUntil(
            "ordinary LIQSOL syndication after restart",
            async () => {
              const messages = (
                await readMessages(ctx, AttestationType.SYNDICATE_LIQ)
              ).map(bytes => SyndicateLIQ.fromBinary(bytes))
              const signer = walletKey(ctx).toBuffer()
              if (
                !messages.some(
                  message =>
                    message.amount?.amount === LiqProgressAmount &&
                    Buffer.from(message.user?.address ?? []).equals(signer)
                )
              )
                return false
              const rows = await ctx.irreversibleWire
                .getSysioContract(SysioContractName.synd)
                .tables.envelopes.queryAll()
              return rows.some(
                row =>
                  row.chain_code === Chain &&
                  row.token_code === Constants.LIQSOL_CODENAME &&
                  BigInt(row.synd_total) === LiqProgressAmount
              )
            },
            Hop,
            PollMs
          )
          const snapshot = ctx.outputs.assert(SettledWithdrawal)
          Assert.deepEqual(
            await WireCustodyTool.readReturn(
              ctx.irreversibleWire,
              Pair,
              BigInt(snapshot.receipt.key.id)
            ),
            snapshot.receipt
          )
          Assert.equal(
            await readTokenBalance(
              ctx,
              walletAta(ctx, Primary, Receiver.keypairName)
            ),
            Net
          )
          Assert.equal(
            await readTokenBalance(
              ctx,
              walletAta(ctx, Secondary, Holder.keypairName)
            ),
            Funded - Deposit + Net
          )
          await assertPosition(ctx, Primary, {
            held: 0n,
            issued: Deposit - Net,
            liability: Deposit - Net,
            holder: Credited - Transfer,
            receiver: Transfer - Gross - Fee
          })
          await assertPosition(ctx, Secondary, {
            held: 0n,
            issued: Deposit - Net,
            liability: Deposit - Net,
            holder: Credited - Gross
          })
          await assertPosition(ctx, Issuer, {
            held: 0n,
            issued: Deposit - Net,
            liability: Deposit - Net,
            holder: Credited - Transfer,
            receiver: Transfer - Gross - Fee
          })
        },
        VerifyOptions
      )
    )
  }
}
