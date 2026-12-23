import Assert from "node:assert"
import { Asset, Bytes, contracts, SysioContracts } from "@wireio/sdk-core"

import {
  ClusterBuildPhase,
  ClusterBuildStep,
  Report,
  BatchOperatorUnderwritingSteps as UnderwritingSteps,
  SolanaLiqSyndicationTool,
  EthereumFundingTool,
  EthereumSyndicationTool,
  ethereumPublicKeyFromWallet,
  NodeOwnerTier,
  Constants as HarnessConstants,
  WireNodeOwnerTool,
  WireSyndicationTool,
  WireClient,
  Steps,
  SyndicationUserSteps,
  pollUntil,
  verifyStep,
  SyndicationScenario,
  type ClusterBuild,
  type ClusterBuildContext,
  type StepInput,
  type ClusterBuildOptions,
  ProtocolTiming
} from "@wireio/cluster-tool"
import { SyndicationPluginUnderwritingScenarioConstants as Constants } from "./SyndicationPluginUnderwritingScenarioConstants.js"

const { Actor } = Report

/** Input of each Ethereum payout step — the wallet it proves or pays. */
interface EthereumPayoutInput extends StepInput {
  readonly kind: "SyndicationPluginUnderwritingScenario.EthereumPayoutInput"
  /** Durable handle of the payout wallet. */
  readonly walletName: string
}

/**
 * Verify body — the alias is a Tier 3 node linked to the syndicator's Ethereum
 * wallet, and that wallet still funds {@link Constants.EthereumUser}. The
 * registration records a refusal instead of failing, so only this read proves it.
 *
 * @param ctx - The build context.
 */
export async function verifyEthereumAliasRegistered(
  ctx: ClusterBuildContext
): Promise<void> {
  const node = await WireNodeOwnerTool.readNodeOwner(ctx.wire, Constants.EthereumAlias),
    authex = new contracts.sysio.authex.AuthexClient({ client: ctx.wire.api }),
    { address } = EthereumFundingTool.signer(ctx, Constants.EthereumWalletName),
    links = await authex.getLinksByEthereumAddress(address)
  Assert.equal(Number(node?.tier), NodeOwnerTier.T3, "the alias must be a registered Tier 3 node")
  Assert.deepEqual(
    links.map(({ username }) => username).sort(),
    [Constants.EthereumAlias, Constants.EthereumUser].sort(),
    "the wallet must be linked to the funding account and the alias"
  )
  Assert.equal(
    await authex.getEthereumFundingAccount(address),
    Constants.EthereumUser,
    "the wallet must still fund the first linked account"
  )
}

async function setPayout(
  ctx: ClusterBuildContext,
  input: EthereumPayoutInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const wallet = EthereumFundingTool.signer(ctx, input.walletName)
  const { EvmWalletRole, signEvmWalletRole } = contracts.sysio.authex
  const { chain_id: wireChainId } = await ctx.wire.getInfo()
  const proof = await signEvmWalletRole({
    wireChainId,
    role: EvmWalletRole.Payout,
    account: Constants.EthereumUser,
    chainCode: HarnessConstants.ETHEREUM_CHAIN_CODENAME,
    signer: {
      pubKey: ethereumPublicKeyFromWallet(wallet),
      sign: async payload =>
        Bytes.from((await wallet.signMessage(payload)).slice(2)).array
    }
  })
  await ctx.wire
    .getSysioContract(SysioContracts.SysioContractName.synd)
    .actions.setevmpayout.invoke(
      {
        holder: proof.account,
        chain_code: proof.chainCode,
        address: proof.address,
        proof: proof.proof,
        nonce: proof.nonce
      },
      { authorization: WireClient.activeAuthorization(proof.account) }
    )
}

async function sendPayout(
  ctx: ClusterBuildContext,
  input: EthereumPayoutInput
): Promise<void> {
  const holder = Constants.EthereumUser
  const address = EthereumFundingTool.signer(ctx, input.walletName)
    .address.slice(2)
    .toLowerCase()
  const maxFee = await WireSyndicationTool.readDesyndicationFee(
    ctx,
    Constants.ReturnQuantity
  )
  await ctx.wire
    .getSysioContract(SysioContracts.SysioContractName.synd)
    .actions.desyndevm.invoke(
      {
        holder,
        quantity: Constants.ReturnQuantity,
        max_fee: maxFee,
        expected_address: address
      },
      { authorization: WireClient.activeAuthorization(holder) }
    )
}

async function refuseStalePayout(
  ctx: ClusterBuildContext,
  input: EthereumPayoutInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  await Assert.rejects(sendPayout(ctx, input), /payout destination changed/)
}

async function returnToPayout(
  ctx: ClusterBuildContext,
  input: EthereumPayoutInput,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  await sendPayout(ctx, input)
}

/**
 * Prove the batch_operator_plugin's underwriter role, configured properly, underwrites
 * syndication with no intervention: the cluster's batch operators run the role and hold an
 * imported LIQSOL and LIQETH credits from bootstrap, the pair is configured in setup, and from then on the
 * flow only acts as users — two syndications, an unlinked recipient's syndication and its
 * `createlink`. Every bond, crank, approval and claim is the operators'; the flow only waits
 * for each and checks the exact accounting.
 */
export class SyndicationPluginUnderwritingScenario extends SyndicationScenario {
  readonly name = "flow-syndication-plugin-underwriting"
  readonly description =
    "Batch operators underwrite LIQSOL and LIQETH: bonded, released, approved and claimed; parked Solana credit is linked"
  override readonly defaults: ClusterBuildOptions = {
    enableMockSyndicationImport: true,
    enableMockLiqPools: true,
    enableBatchOperatorUnderwriting: true,
    syndicationChallengeWindowSec: ProtocolTiming.SyndicationChallengeWindowSec,
    epochDurationSec: SyndicationScenario.EpochDurationSec,
    producerCount: 3,
    batchOperatorCount: 3,
    underwriterCount: 0
  }

  plan(cluster: ClusterBuild): void {
    const plan = Constants.Plan
    // No flow-side bond provider: the batch operators bond from their bootstrap credits.
    this.planSetup(cluster, [plan.user, plan.unlinked], null)
    UnderwritingSteps.planConfigureUnderwriting(
      cluster,
      plan,
      Constants.Config,
      {
        phase:
          "Set the pair rules; every batch operator holds its underwriting credit",
        configure: "enable the scenario fee and buckets",
        funded:
          "each batch operator holds exactly its imported LIQSOL; record the balances"
      }
    )
    ClusterBuildPhase.create(
      cluster,
      "Syndicate",
      "The linked user syndicates twice; each request is bonded by the operators in turn"
    ).push(
      SolanaLiqSyndicationTool.planSynd(
        Actor.User,
        "first-syndication",
        "syndicate the non-rounded amount",
        SyndicationScenario.OutpostOptions,
        plan.user.keypairName,
        plan.amount
      ),
      UnderwritingSteps.planVerifyRecorded(
        Actor.Sysio,
        "first-requested",
        "the first envelope has an issued request",
        UnderwritingSteps.UnderwriterRequestIssuedOptions,
        plan.amount,
        null,
        plan.firstEpoch,
        plan.firstRequest
      ),
      // Right after the request: its bond rows exist until the bond is paid, which the
      // challenge window holds back for at least window_sec.
      UnderwritingSteps.planVerifyBonded(
        Actor.Underwriter,
        "first-bonded",
        "batch operators bond the first request's whole coverage within their caps",
        SyndicationScenario.VerifyOptions,
        plan,
        plan.firstRequest
      ),
      UnderwritingSteps.planVerifyFirstCoveredCustody(
        Actor.Sysio,
        "first-covered-custody",
        "coverage rounds up, the attestation is persisted and the newest total_syndicated equals custody",
        SyndicationScenario.VerifyOptions,
        plan
      ),
      SolanaLiqSyndicationTool.planSynd(
        Actor.User,
        "second-syndication",
        "syndicate again",
        SyndicationScenario.OutpostOptions,
        plan.user.keypairName,
        plan.laterAmount
      ),
      UnderwritingSteps.planVerifyRecorded(
        Actor.Sysio,
        "second-requested",
        "a later envelope has an issued request",
        UnderwritingSteps.UnderwriterRequestIssuedOptions,
        plan.laterAmount,
        plan.firstEpoch,
        plan.secondEpoch,
        plan.secondRequest
      ),
      UnderwritingSteps.planVerifyBonded(
        Actor.Underwriter,
        "second-bonded",
        "batch operators bond the second request's whole coverage within their caps",
        SyndicationScenario.VerifyOptions,
        plan,
        plan.secondRequest
      ),
      UnderwritingSteps.planVerifySecondCoveredCustody(
        Actor.Sysio,
        "second-covered-custody",
        "coverage rounds up, total_syndicated grows by exactly the second syndication plus yield, and equals custody",
        SyndicationScenario.VerifyOptions,
        plan
      )
    )
    ClusterBuildPhase.create(
      cluster,
      "Release",
      "The operators' cranks release each envelope net of its fee, in queue order"
    ).push(
      UnderwritingSteps.planVerifyFirstRelease(
        Actor.Sysio,
        "first-released",
        "exact fee and linked credit",
        SyndicationScenario.VerifyOptions,
        plan
      ),
      UnderwritingSteps.planVerifySecondDrained(
        Actor.Sysio,
        "second-drained",
        "both nets credited and both fees collected",
        SyndicationScenario.VerifyOptions,
        plan
      ),
      UnderwritingSteps.planVerifyQueueOrder(
        Actor.Sysio,
        "queue-order",
        "the second request was issued only after the first was bonded",
        {},
        plan
      )
    )
    ClusterBuildPhase.create(
      cluster,
      "Approve",
      "After each challenge window the operators approve and claim"
    ).push(
      UnderwritingSteps.planVerifyApprovedAndClaimed(
        Actor.Underwriter,
        "first-approved-and-claimed",
        "first request APPROVED after its window and its bonds paid back",
        SyndicationScenario.VerifyOptions,
        plan.firstRequest
      ),
      UnderwritingSteps.planVerifyApprovedAndClaimed(
        Actor.Underwriter,
        "second-approved-and-claimed",
        "second request APPROVED after its window and its bonds paid back",
        SyndicationScenario.VerifyOptions,
        plan.secondRequest
      )
    )
    UnderwritingSteps.planUnlinkedIntake(cluster, plan)
    UnderwritingSteps.planParkAndLink(cluster, plan)
    UnderwritingSteps.planSettle(cluster, plan)
    this.planEthereum(cluster)
    this.planFinish(cluster)
  }

  /** Prove LIQETH is backed, automatically bonded, released to a linked wallet, and repaid. */
  private planEthereum(cluster: ClusterBuild): void {
    const plan = Constants.EthereumPlan,
      chain = HarnessConstants.ETHEREUM_CHAIN_CODENAME,
      token = "LIQETH",
      options = SyndicationScenario.OutpostOptions,
      phase = ClusterBuildPhase.create(
        cluster,
        "EthereumUnderwriting",
        "The same operators underwrite and settle a real liqETH syndication"
      )
    phase.push(
      Steps.account.planCreateKeyed(
        Actor.User,
        "create-ethereum-user",
        "create the independent Ethereum recipient",
        SyndicationScenario.WriteOptions,
        Constants.EthereumUser,
        HarnessConstants.DEV_K1_PUBLIC_KEY
      ),
      EthereumFundingTool.planCreateWallet(
        Actor.User,
        "create-ethereum-wallet",
        "generate the independent Ethereum wallet",
        SyndicationScenario.WriteOptions,
        Constants.EthereumWalletName,
        "plugin underwriting — independent Ethereum syndicator wallet"
      ),
      EthereumFundingTool.planSetBalance(
        Actor.User,
        "fund-ethereum-wallet",
        "fund the independent Ethereum wallet for the deposit and its gas",
        options,
        Constants.EthereumWalletName,
        Constants.EthereumWalletBalanceWei
      ),
      SyndicationUserSteps.planLinkEthereumKey(
        Actor.User,
        "link-ethereum-user",
        "link the independent Ethereum wallet",
        SyndicationScenario.WriteOptions,
        Constants.EthereumUser,
        Constants.EthereumWalletName
      ),
      Steps.nodeOwner.registration.planRegisterNodeOwner(
        Actor.User,
        "register-ethereum-node-alias",
        "register a Tier 3 node with the same Ethereum depositor as the funding account",
        SyndicationScenario.WriteOptions,
        Constants.EthereumAlias,
        NodeOwnerTier.T3,
        Constants.EthereumWalletName,
        HarnessConstants.DEV_K1_PUBLIC_KEY
      ),
      verifyStep(
        Actor.Sysio,
        "ethereum-node-alias-registered",
        "the alias is a Tier 3 node sharing the funding account's Ethereum wallet",
        verifyEthereumAliasRegistered
      ),
      verifyStep(
        Actor.Sysio,
        "ethereum-underwriting-funded",
        "both shadows have funded operators and verified custody",
        async ctx => {
          const accounts = UnderwritingSteps.fundedOperatorAccounts(ctx)
          Assert.ok(accounts.length > 0)
          for (const account of accounts) {
            Assert.equal(
              await WireSyndicationTool.readLiqBalance(ctx, account, token),
              BigInt(Steps.registry.MockSyndicationImportAmount)
            )
          }
          Assert.ok(UnderwritingSteps.maxExposure(ctx, token) >= plan.amount)
          const outstanding = await WireSyndicationTool.readOutstanding(
            ctx,
            token
          )
          Assert.ok(
            (await EthereumSyndicationTool.readPoolBalanceDepot(ctx)) >=
              outstanding
          )
          Assert.equal(
            await EthereumSyndicationTool.readSyndicatedPrincipal(ctx),
            outstanding
          )
          Assert.equal(
            (await WireSyndicationTool.readSyndicationConfig(ctx, chain, token))
              .synd_fee_bps,
            0
          )
          ctx.outputs.set(Constants.EthereumBefore, {
            holder: await WireSyndicationTool.readLiqBalance(
              ctx,
              Constants.EthereumUser,
              token
            ),
            operators: (
              await Promise.all(
                accounts.map(account =>
                  WireSyndicationTool.readLiqBalance(ctx, account, token)
                )
              )
            ).reduce((sum, balance) => sum + balance, 0n)
          })
        }
      ),
      EthereumSyndicationTool.planDepositLiqEth(
        Actor.User,
        "ethereum-deposit",
        "deposit ETH for liqETH",
        options,
        Constants.EthereumWalletName,
        Constants.EthereumDepositAmount
      ),
      EthereumSyndicationTool.planApproveLiqEth(
        Actor.User,
        "ethereum-approve",
        "approve the syndication pool",
        options,
        Constants.EthereumWalletName,
        Constants.EthereumNativeAmount
      ),
      EthereumSyndicationTool.planSyndicate(
        Actor.User,
        "ethereum-syndicate",
        "syndicate to the holder's linked WIRE account",
        options,
        Constants.EthereumWalletName,
        Constants.EthereumNativeAmount,
        undefined,
        Constants.EthereumCreditedAmount
      ),
      UnderwritingSteps.planVerifyRecorded(
        Actor.Sysio,
        "ethereum-requested",
        "the Ethereum envelope gets its request without a flow crank",
        UnderwritingSteps.UnderwriterRequestIssuedOptions,
        Constants.EthereumCreditedAmount,
        null,
        plan.firstEpoch,
        plan.firstRequest,
        chain,
        token
      ),
      UnderwritingSteps.planVerifyBonded(
        Actor.Underwriter,
        "ethereum-bonded",
        "only funded operators bond the LIQETH request within its cap",
        SyndicationScenario.VerifyOptions,
        plan,
        plan.firstRequest,
        token
      ),
      UnderwritingSteps.planVerifyApprovedAndClaimed(
        Actor.Underwriter,
        "ethereum-approved-and-claimed",
        "the operators approve after the window and claim their capital",
        SyndicationScenario.VerifyOptions,
        plan.firstRequest
      ),
      verifyStep(
        Actor.Sysio,
        "ethereum-settled",
        "the full principal reaches the linked holder and underwriting capital is returned",
        async ctx => {
          const accounts = UnderwritingSteps.fundedOperatorAccounts(ctx),
            before = ctx.outputs.assert(Constants.EthereumBefore),
            principal =
              before.holder +
              ctx.outputs.assert(Constants.EthereumCreditedAmount)
          // Waits on the holder's credit, not the envelope row: the operators' housekeeping
          // prunes a released envelope once its approval is acknowledged.
          await pollUntil(
            "Ethereum principal reaches the linked holder",
            async () =>
              (await WireSyndicationTool.readLiqBalance(
                ctx,
                Constants.EthereumUser,
                token
              )) >= principal,
            UnderwritingSteps.DaemonEffectBudgetMs,
            SyndicationScenario.PollMs
          )
          const balances = await Promise.all(
            accounts.map(account =>
              WireSyndicationTool.readLiqBalance(ctx, account, token)
            )
          )
          Assert.equal(
            await WireSyndicationTool.readLiqBalance(
              ctx,
              Constants.EthereumUser,
              token
            ),
            principal,
            "the holder must hold exactly its LIQETH principal"
          )
          Assert.equal(
            await WireSyndicationTool.readLiqBalance(
              ctx,
              Constants.EthereumAlias,
              token
            ),
            0n,
            "syndication must not credit the node alias"
          )
          Assert.equal(
            balances.reduce((sum, balance) => sum + balance, 0n),
            before.operators,
            "all operator LIQETH underwriting capital must be returned"
          )
          const outstanding = await WireSyndicationTool.readOutstanding(
            ctx,
            token
          )
          Assert.ok(
            (await EthereumSyndicationTool.readPoolBalanceDepot(ctx)) >=
              outstanding
          )
          Assert.equal(
            await EthereumSyndicationTool.readSyndicatedPrincipal(ctx),
            outstanding
          )
          Assert.deepEqual(await WireSyndicationTool.readMismatches(ctx), [])
          Assert.ok(!(await WireSyndicationTool.readCord(ctx))?.pulled)
        },
        SyndicationScenario.VerifyOptions
      ),
      EthereumFundingTool.planCreateWallet(
        Actor.User,
        "create-payout-wallet",
        "create a distinct payout wallet",
        options,
        Constants.PayoutWalletName,
        "plugin underwriting — independent Ethereum payout wallet"
      ),
      ClusterBuildStep.create<ClusterBuildContext, EthereumPayoutInput>(
        Actor.User,
        "set-original-payout",
        "prove the original wallet as a payout destination",
        options,
        {
          kind: "SyndicationPluginUnderwritingScenario.EthereumPayoutInput",
          walletName: Constants.EthereumWalletName
        },
        setPayout
      ),
      ClusterBuildStep.create<ClusterBuildContext, EthereumPayoutInput>(
        Actor.User,
        "rotate-payout",
        "prove and set the distinct Ethereum payout",
        options,
        {
          kind: "SyndicationPluginUnderwritingScenario.EthereumPayoutInput",
          walletName: Constants.PayoutWalletName
        },
        setPayout
      ),
      ClusterBuildStep.create<ClusterBuildContext, EthereumPayoutInput>(
        Actor.User,
        "refuse-stale-payout",
        "refuse a return with the previous reviewed destination",
        options,
        {
          kind: "SyndicationPluginUnderwritingScenario.EthereumPayoutInput",
          walletName: Constants.EthereumWalletName
        },
        refuseStalePayout
      ),
      ClusterBuildStep.create<ClusterBuildContext, EthereumPayoutInput>(
        Actor.User,
        "return-to-rotated-payout",
        "return a portion of the LIQETH to the new wallet",
        options,
        {
          kind: "SyndicationPluginUnderwritingScenario.EthereumPayoutInput",
          walletName: Constants.PayoutWalletName
        },
        returnToPayout
      ),
      verifyStep(
        Actor.EthereumOutpost,
        "verify-rotated-payout",
        "only the new payout address receives the return",
        async ctx => {
          const wallet = EthereumFundingTool.signer(ctx, Constants.PayoutWalletName)
          const { rows, more } = await ctx.wire
            .getSysioContract(SysioContracts.SysioContractName.synd)
            .tables.returns.query({ limit: SyndicationScenario.QueryLimit })
          const payouts = rows.filter(
            row =>
              row.holder === Constants.EthereumUser && row.token_code === token
          )
          Assert.ok(!more)
          Assert.equal(payouts.length, 1)
          const payout = payouts[0]
          const fee = BigInt(
            await WireSyndicationTool.readDesyndicationFee(ctx, Constants.ReturnQuantity)
          )
          const net = BigInt(Asset.from(Constants.ReturnQuantity).units.toString()) - fee
          await pollUntil(
            "the new Ethereum wallet receives LIQETH",
            async () =>
              (await EthereumSyndicationTool.readLiqEthBalance(
                ctx,
                wallet.address
              )) > 0n,
            ProtocolTiming.DoubleHopBudgetMs,
            SyndicationScenario.PollMs
          )
          const payment =
            await EthereumSyndicationTool.readDesyndicationPayment(
              ctx,
              BigInt(payout.request_id)
            )
          Assert.equal(
            payment.recipient.toLowerCase(),
            wallet.address.toLowerCase()
          )
          Assert.equal(payment.depotAmount, net)
          Assert.equal(
            payment.nativeAmount,
            UnderwritingSteps.ethereumNativeAmount(net)
          )
          const auth = new contracts.sysio.authex.AuthexClient({
            client: ctx.wire.api
          })
          const original = EthereumFundingTool.signer(
            ctx,
            Constants.EthereumWalletName
          )
          Assert.equal(
            await auth.getEthereumFundingAccount(original.address),
            Constants.EthereumUser
          )
          Assert.equal(
            await auth.getEthereumFundingAccount(wallet.address),
            null
          )
        },
        {
          timeoutMs:
            ProtocolTiming.DoubleHopBudgetMs +
            ProtocolTiming.PollDeadlineBufferMs
        }
      )
    )
  }
}
