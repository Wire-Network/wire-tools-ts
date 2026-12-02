import Assert from "node:assert"
import { getAssociatedTokenAddressSync } from "@solana/spl-token"
import { type PublicKey } from "@solana/web3.js"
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
  custodyAddresses,
  loadWallet,
  planCreateDestination,
  planDepositSpl,
  planFreeze,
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
  SysioBondRequestState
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
const Policy = WireCustodyTool.defaultPolicy(Precision, Valuation)
const DepositFee = WireSyndicationTool.feeOf(Deposit, Policy.deposit_fee_bps)
const Credited = Deposit - DepositFee
const Transfer = 90n * Unit
const Gross = 40n * Unit
const Fee = WireSyndicationTool.feeOf(Gross, Policy.withdrawal_fee_bps)
const Net = Gross - Fee
const DepositSequence = 2n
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
const BondWindowMs = Policy.challenge_window_sec * ProtocolTiming.MsPerSecond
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

function mintFixture(code: string, retainFreeze = false): MintFixture {
  return {
    mint: outputKey<PublicKey>(code, "Classic SPL mint"),
    pair: { chain_code: Chain, token_code: code },
    decimals: Precision,
    wallet: Holder.keypairName,
    retainFreeze
  }
}

const Primary = mintFixture("SPLONE")
const Secondary = mintFixture("SPLTWO")
const Restricted = mintFixture("SPLLOCK", true)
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
  readonly underwriter: string
  readonly amount: bigint
}

async function runAcceptBond(
  ctx: ClusterBuildContext,
  input: AcceptBondInput,
  signal: AbortSignal
): Promise<void> {
  const request = await readDepositBond(ctx, Primary)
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

async function readDepositBond(ctx: ClusterBuildContext, fixture: MintFixture) {
  await waitForDepotRead(ctx)
  return WireCustodyTool.readBondRequest(
    ctx.irreversibleWire,
    fixture.pair,
    DepositSequence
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
  refusal = TokenConfigRefusal.NONE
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
        const mode =
          revision === 1n
            ? SysioCustAdmission.TOKEN_ADMISSION_ENABLED
            : SysioCustAdmission.TOKEN_ADMISSION_DRAIN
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
}

async function assertPosition(
  ctx: ClusterBuildContext,
  fixture: MintFixture,
  expected: Position
): Promise<void> {
  const wire = ctx.irreversibleWire
  const stat = await WireCustodyTool.readStat(wire, fixture.pair)
  Assert.ok(stat)
  Assert.equal(BigInt(stat.held), expected.held)
  Assert.equal(BigInt(stat.issued), expected.issued)
  Assert.equal(BigInt(stat.liability), expected.liability)
  Assert.equal(stat.incident, false)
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
    expected.parked ?? 0n
  )
  Assert.equal(
    await WireCustodyTool.readBalance(wire, fixture.pair, Holder.account),
    expected.holder ?? 0n
  )
  Assert.equal(
    await WireCustodyTool.readBalance(wire, fixture.pair, Receiver.account),
    expected.receiver ?? 0n
  )
}

function planPosition(
  fixture: MintFixture,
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
              DepositSequence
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
          DepositSequence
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
                    candidate.eventSequence === DepositSequence &&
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
    for (const fixture of [Primary, Secondary, Restricted]) {
      const code = fixture.pair.token_code
      const mintActions = [
        MintAction.CreateMint,
        MintAction.CreateSource,
        MintAction.MintSupply,
        MintAction.RemoveMintAuthority,
        ...(fixture.retainFreeze ? [] : [MintAction.RemoveFreezeAuthority])
      ]
      const registryActions = [
        MintAction.Regtoken,
        MintAction.Activtoken,
        MintAction.Regctok,
        MintAction.Activctok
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
          { ...fixture.pair, settings: Policy, clear_incident_sequence: "0" }
        ),
        planConfigResult(
          fixture,
          1n,
          fixture.retainFreeze
            ? TokenConfigStatus.REFUSED
            : TokenConfigStatus.APPLIED,
          fixture.retainFreeze
            ? TokenConfigRefusal.FREEZE_AUTHORITY_PRESENT
            : TokenConfigRefusal.NONE
        )
      )
    }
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
        DepositFee
      ),
      planPosition(
        Primary,
        "held-units",
        { held: Deposit, issued: 0n, liability: Deposit },
        SysioCustDepositState.HELD
      ),
      planPosition(Secondary, "isolated-empty-second-mint", {
        held: 0n,
        issued: 0n,
        liability: 0n
      }),
      Custody.planCrank(
        Actor.Sysio,
        "open-bond",
        "Open the custody underwriting request",
        WriteOptions,
        { ...Pair, limit: 1 },
        Holder.account
      ),
      Custody.planCrank(
        Actor.Sysio,
        "record-bond-id",
        "Persist the primary deposit's canonical bond request ID",
        WriteOptions,
        { ...Pair, limit: 1 },
        Holder.account
      ),
      verifyStep(
        Actor.Underwriter,
        "check-coverage",
        "Check 1.5x coverage in LIQSOL",
        async ctx => {
          const request = await readDepositBond(ctx, Primary)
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
          "bond-" + underwriter,
          "Accept half the custody coverage",
          WriteOptions,
          {
            kind: "SolanaSplCustodyScenario.AcceptBondInput",
            underwriter,
            amount: Coverage / 2n
          },
          runAcceptBond
        )
      ),
      verifyStep(
        Actor.Underwriter,
        "challenge-window",
        "Wait on the irreversible depot clock for the bonded challenge window",
        async ctx => {
          const request = await readDepositBond(ctx, Primary)
          Assert.ok(
            matchesProtoEnum(
              request.state,
              SysioBondRequestState,
              SysioBondRequestState.BONDED
            )
          )
          Assert.equal(BigInt(request.bonded), Coverage)
          const maturity =
            WireClient.chainTimeMs(request.bonded_at) + BondWindowMs
          await pollUntil(
            "bond challenge window elapsed",
            async () =>
              WireClient.chainTimeMs(
                (await ctx.irreversibleWire.getInfo()).head_block_time
              ) >= maturity,
            BondWindowMs + Hop,
            PollMs
          )
        },
        ProtocolTiming.pollStepOptions(BondWindowMs + Hop)
      ),
      Custody.planCrank(
        Actor.Sysio,
        "approve-bond",
        "Approve the matured custody bond",
        WriteOptions,
        { ...Pair, limit: 1 },
        Holder.account
      ),
      Custody.planCrank(
        Actor.Sysio,
        "release-hold",
        "Release the approved deposit into parked custody",
        WriteOptions,
        { ...Pair, limit: 1 },
        Holder.account
      ),
      planPosition(
        Primary,
        "parked-units",
        { held: 0n, issued: Deposit, liability: Deposit, parked: Credited },
        SysioCustDepositState.CREDITED
      )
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
      planPosition(Primary, "swept-units", {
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
      planPosition(Primary, "transferred-units", {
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
        id: 1n,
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
            1n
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
      planPosition(Primary, "settled-units", {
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
                2n
              )
              return (
                row?.sent_epoch > 0 &&
                (await readDesyndicationExists(ctx, Primary, 2n))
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
        { ...Pair, desyndication_id: "2" }
      ),
      planSettlement("cancelled-withdrawal", {
        fixture: Primary,
        id: 2n,
        status: DesyndicateTokenStatus.CANCELLED,
        net: Net,
        vault: Deposit - Net,
        wallet: Receiver.keypairName,
        walletBalance: Net,
        purpose: SysioCustDesyndicationPurpose.DESYNDICATE_TOKEN_PURPOSE_WITHDRAWAL
      }),
      planPosition(Primary, "recredited-units", {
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
      planConfigResult(Primary, 2n, TokenConfigStatus.APPLIED)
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
        DepositFee
      ),
      planPosition(
        Secondary,
        "second-held-independently",
        { held: Deposit, issued: 0n, liability: Deposit },
        SysioCustDepositState.HELD
      ),
      planPosition(Primary, "primary-unaffected-by-secondary", {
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
          const request = await readDepositBond(ctx, Secondary)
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
        "refund-closed",
        { held: 0n, issued: 0n, liability: 0n },
        SysioCustDepositState.REFUNDED
      )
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
            Funded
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
      )
    )
  }
}
