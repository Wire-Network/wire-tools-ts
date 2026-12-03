import Assert from "node:assert"

import { ethers } from "ethers"
import { ChainKind } from "@wireio/opp-typescript-models"
import { SysioContracts } from "@wireio/sdk-core"

import { Constants, ProtocolTiming } from "../Constants.js"
import { EthereumWallet } from "../clients/ethereum/EthereumWallet.js"
import { MinBatchOperatorGroups } from "../config/BatchOperatorSchedule.js"
import {
  ClusterBuild,
  ClusterBuildContext,
  ClusterBuildPhase,
  ClusterBuildStep,
  outputKey,
  Steps,
  type StepInput
} from "../orchestration/index.js"
import { verifyStep, pollUntil } from "../orchestration/StepTools.js"
import { Report } from "../report/Report.js"
import { AuthExLinkTool } from "../tools/all/AuthExLinkTool.js"
import { EthereumFundingTool } from "../tools/ethereum/EthereumFundingTool.js"
import { EthereumSyndicationTool } from "../tools/ethereum/EthereumSyndicationTool.js"
import { WireSyndicationTool } from "../tools/wire/WireSyndicationTool.js"
import { loadOutpostContract } from "../utils/ethereumUtils.js"
import { ethereumPublicKeyFromWallet } from "../utils/keyPairUtils.js"
import { FlowScenario } from "./FlowScenario.js"
import { SyndicationScenario } from "./SyndicationScenario.js"

const { Actor } = Report
const { SysioSyndItemKind } = SysioContracts

/**
 * One fresh Ethereum custody-to-wallet round trip, with explicit integration hooks. Its Ethereum
 * epochs are driven by three sources: the intake's own outpost backlog, which the relays report
 * to the depot (`sysio.msgch::reportqueue`), so the intake drives itself; the redemption's
 * `DESYNDICATE_LIQ` (depot general-lane traffic, so its payout drives itself); and keep-due
 * traffic the keep-due pump adds for the post-settlement inbound epoch, which nothing queued on
 * either side would bring.
 */
export abstract class EthereumRoundTripScenario extends FlowScenario {
  // The smallest window the depot accepts: one one-relay group, a fixed schedule.
  override readonly defaults = {
    syndicationChallengeWindowSec: ProtocolTiming.SyndicationChallengeWindowSec,
    epochDurationSec: SyndicationScenario.EpochDurationSec,
    producerCount: 1,
    batchOperatorCount: MinBatchOperatorGroups,
    operatorsPerEpoch: 1,
    batchOpGroups: MinBatchOperatorGroups,
    underwriterCount: 0
  }

  /**
   * Append the complete round trip; subclasses perturb only the named boundary.
   * @param cluster - The bootstrap-loaded build receiving this scenario’s phases.
   */
  plan(cluster: ClusterBuild): void {
    this.planBeforeIntake(cluster)
    ClusterBuildPhase.create(
      cluster,
      "EthereumIntake",
      "Acquire liqETH with ETH and syndicate fresh principal"
    ).push(
      Steps.account.planCreateKeyed(
        Actor.User,
        "create-holder",
        "create destination WIRE account",
        SyndicationScenario.WriteOptions,
        EthereumRoundTripScenario.Holder,
        Constants.DEV_K1_PUBLIC_KEY
      ),
      EthereumFundingTool.planCreateWallet(
        Actor.User,
        "create-holder-wallet",
        "generate the holder's Ethereum wallet",
        SyndicationScenario.WriteOptions,
        EthereumRoundTripScenario.WalletName,
        "ethereum round trip — holder wallet"
      ),
      EthereumFundingTool.planSetBalance(
        Actor.User,
        "fund-holder-wallet",
        "fund the holder's wallet for the deposit and its gas",
        SyndicationScenario.OutpostOptions,
        EthereumRoundTripScenario.WalletName,
        EthereumRoundTripScenario.HolderBalanceWei
      ),
      EthereumSyndicationTool.planDepositLiqEth(
        Actor.User,
        "deposit-eth",
        "deposit ETH for liqETH",
        SyndicationScenario.OutpostOptions,
        EthereumRoundTripScenario.WalletName,
        EthereumRoundTripScenario.Wei
      ),
      verifyStep(
        Actor.User,
        "fresh-liqeth",
        "fresh holder owns exactly the deposited liqETH",
        async ctx => {
          Assert.strictEqual(
            await EthereumRoundTripScenario.externalBalance(ctx),
            EthereumRoundTripScenario.Wei
          )
          Assert.strictEqual(
            await EthereumRoundTripScenario.shadowBalance(ctx),
            0n
          )
          ctx.outputs.set(
            EthereumRoundTripScenario.PoolBefore,
            await EthereumSyndicationTool.readPoolBalanceDepot(ctx)
          )
          ctx.outputs.set(
            EthereumRoundTripScenario.OutstandingBefore,
            await WireSyndicationTool.readOutstanding(
              ctx,
              EthereumRoundTripScenario.Token
            )
          )
        }
      ),
      EthereumSyndicationTool.planApproveLiqEth(
        Actor.User,
        "approve-pool",
        "allow pool custody",
        SyndicationScenario.OutpostOptions,
        EthereumRoundTripScenario.WalletName,
        EthereumRoundTripScenario.Wei
      ),
      EthereumSyndicationTool.planSyndicate(
        Actor.User,
        "syndicate-liqeth",
        "custody liqETH and emit real intake",
        SyndicationScenario.OutpostOptions,
        EthereumRoundTripScenario.WalletName,
        EthereumRoundTripScenario.Wei
      ),
      verifyStep(
        Actor.Sysio,
        "ethereum-intake-held",
        "identify the fresh wallet's exact held principal",
        async ctx => {
          // Traffic: the syndication's own message on the Ethereum outpost — the relays report the
          // outpost's backlog to the depot (`sysio.msgch::reportqueue`), which makes Ethereum due.
          await pollUntil(
            "Ethereum syndication intake",
            async () => {
              const envelope = await WireSyndicationTool.readHeldEnvelope(
                ctx,
                EthereumRoundTripScenario.Chain,
                EthereumRoundTripScenario.Token,
                SysioSyndItemKind.SYNDICATION,
                EthereumRoundTripScenario.Amount,
                EthereumFundingTool.compressedPubkey(
                  ctx,
                  EthereumRoundTripScenario.WalletName
                ).slice(2)
              )
              if (!envelope) return false
              ctx.outputs.set(
                EthereumRoundTripScenario.Epoch,
                envelope.epoch_index
              )
              return true
            },
            ProtocolTiming.SingleHopBudgetMs,
            SyndicationScenario.PollMs
          )
          Assert.strictEqual(
            await EthereumRoundTripScenario.externalBalance(ctx),
            0n
          )
          Assert.strictEqual(
            await EthereumSyndicationTool.readPoolBalanceDepot(ctx),
            ctx.outputs.assert(EthereumRoundTripScenario.PoolBefore) +
              EthereumRoundTripScenario.Amount
          )
        },
        SyndicationScenario.VerifyOptions
      ),
      WireSyndicationTool.planResolveEnvelope(
        Actor.Sysio,
        "validate-intake",
        "validate real outpost custody through governance",
        SyndicationScenario.VerifyOptions,
        EthereumRoundTripScenario.Chain,
        EthereumRoundTripScenario.Token,
        EthereumRoundTripScenario.Epoch
      ),
      Steps.contracts.sysio.synd.planCrank(
        Actor.User,
        "release-principal",
        "release validated intake",
        SyndicationScenario.WriteOptions,
        { limit: SyndicationScenario.CrankLimit },
        EthereumRoundTripScenario.Holder
      ),
      EthereumRoundTripScenario.planLink(),
      verifyStep(
        Actor.User,
        "ethereum-shadow-delivered",
        "all principal reaches the linked WIRE wallet",
        async ctx => {
          await pollUntil(
            "exact Ethereum shadow",
            async () =>
              (await EthereumRoundTripScenario.shadowBalance(ctx)) ===
              EthereumRoundTripScenario.Amount,
            ProtocolTiming.SingleHopBudgetMs,
            SyndicationScenario.PollMs
          )
          Assert.strictEqual(
            await WireSyndicationTool.readOutstanding(
              ctx,
              EthereumRoundTripScenario.Token
            ),
            ctx.outputs.assert(EthereumRoundTripScenario.OutstandingBefore) +
              EthereumRoundTripScenario.Amount
          )
        },
        SyndicationScenario.VerifyOptions
      )
    )
    this.planBeforeRedemption(cluster)
    ClusterBuildPhase.create(
      cluster,
      "EthereumRedemption",
      "Burn fresh shadow and queue its external release"
    ).push(
      verifyStep(
        Actor.User,
        "quote-redemption-fee",
        "record the live pair's fee on the full principal",
        async ctx => {
          ctx.outputs.set(
            EthereumRoundTripScenario.RedemptionFee,
            BigInt(
              await WireSyndicationTool.readDesyndicationFee(
                ctx,
                EthereumRoundTripScenario.Quantity
              )
            )
          )
        }
      ),
      Steps.contracts.sysio.synd.planDesyndicate(
        Actor.User,
        "redeem-liqeth",
        "redeem the entire fresh shadow principal",
        SyndicationScenario.WriteOptions,
        {
          holder: EthereumRoundTripScenario.Holder,
          quantity: EthereumRoundTripScenario.Quantity
        }
      ),
      verifyStep(
        Actor.User,
        "shadow-burned",
        "the holder's whole shadow is spent: the net is burned once and the fee stays outstanding",
        async ctx => {
          Assert.strictEqual(
            await EthereumRoundTripScenario.shadowBalance(ctx),
            0n
          )
          Assert.strictEqual(
            await WireSyndicationTool.readOutstanding(
              ctx,
              EthereumRoundTripScenario.Token
            ),
            ctx.outputs.assert(EthereumRoundTripScenario.OutstandingBefore) +
              ctx.outputs.assert(EthereumRoundTripScenario.RedemptionFee)
          )
        }
      )
    )
    this.planAfterRedemption(cluster)
    ClusterBuildPhase.create(
      cluster,
      "EthereumSettlement",
      "Verify actual external payout and continued delivery"
    ).push(
      verifyStep(
        Actor.User,
        "ethereum-paid-exactly",
        "external holder receives exactly the principal net of the fee",
        async ctx => {
          await pollUntil(
            "Ethereum redemption paid",
            async () =>
              (await EthereumRoundTripScenario.externalBalance(ctx)) ===
              EthereumRoundTripScenario.netWei(ctx),
            ProtocolTiming.SingleHopBudgetMs,
            SyndicationScenario.PollMs
          )
          ctx.outputs.set(
            EthereumRoundTripScenario.SettledEpoch,
            await EthereumRoundTripScenario.readInboundEpoch(ctx)
          )
        },
        SyndicationScenario.VerifyOptions
      ),
      verifyStep(
        Actor.BatchOperator,
        "settlement-stays-exact",
        "another accepted Ethereum inbound epoch passes without a duplicate external payout",
        async (ctx, signal) => {
          // No outpost or depot traffic: the payout queues nothing back to the depot and nothing more
          // is queued to Ethereum, so the keep-due pump gives Ethereum traffic for the next epoch.
          await Steps.epochAdvance.pollUntilKeepingDue(
            ctx,
            [EthereumRoundTripScenario.Chain],
            "post-settlement Ethereum inbound progress",
            async () =>
              (await EthereumRoundTripScenario.readInboundEpoch(ctx)) >
              ctx.outputs.assert(EthereumRoundTripScenario.SettledEpoch),
            ProtocolTiming.SingleHopBudgetMs,
            SyndicationScenario.PollMs,
            signal
          )
          Assert.strictEqual(
            await EthereumRoundTripScenario.externalBalance(ctx),
            EthereumRoundTripScenario.netWei(ctx)
          )
          Assert.strictEqual(
            await EthereumRoundTripScenario.shadowBalance(ctx),
            0n
          )
          Assert.strictEqual(
            await EthereumSyndicationTool.readPoolBalanceDepot(ctx),
            ctx.outputs.assert(EthereumRoundTripScenario.PoolBefore) +
              ctx.outputs.assert(EthereumRoundTripScenario.RedemptionFee)
          )
        },
        SyndicationScenario.VerifyOptions
      ),
      WireSyndicationTool.planVerifyHealthy(
        Actor.Sysio,
        "solvent-after-round-trip",
        "cord remains clear and custody has no mismatch",
        {}
      )
    )
  }
  /**
   * Optional roster setup before user intake.
   * @param _cluster - The bootstrap-loaded build available to an integration variant.
   */
  protected planBeforeIntake(_cluster: ClusterBuild): void {}
  /**
   * Optional process interruption after intake has settled.
   * @param _cluster - The bootstrap-loaded build available to an integration variant.
   */
  protected planBeforeRedemption(_cluster: ClusterBuild): void {}
  /**
   * Optional recovery after a real release has been queued.
   * @param _cluster - The bootstrap-loaded build available to an integration variant.
   */
  protected planAfterRedemption(_cluster: ClusterBuild): void {}
}

/** Constants and exact balance readers for the Ethereum integration journey. */
export namespace EthereumRoundTripScenario {
  /** Durable handle of the holder's persisted Ethereum wallet, distinct from every bootstrap actor. */
  export const WalletName = "ethereum-round-trip-holder"
  /** Destination shared only between isolated scenario clusters. */
  export const Holder = "eth.round"
  /** Registered external chain. */
  export const Chain = Constants.ETHEREUM_CHAIN_CODENAME
  /** Registered shadow token. */
  export const Token = EthereumSyndicationTool.LiqEthTokenCodename
  /** One token in depot units. */
  export const Amount = 1_000_000_000n
  /** Wei in one depot base unit; liqETH carries nine more decimals than its shadow. */
  export const WeiPerDepotUnit = 1_000_000_000n
  /** Exact native-token amount acquired and syndicated. */
  export const Wei = Amount * WeiPerDepotUnit
  /** The holder's funded balance: the deposit plus one ether of gas headroom. */
  export const HolderBalanceWei = Wei + ethers.WeiPerEther
  /** Full principal redemption action quantity. */
  export const Quantity = "1.000000000 LIQETH"
  /** Held intake's depot epoch. */
  export const Epoch = outputKey<number>(
    "EthereumRoundTrip.epoch",
    "fresh intake epoch"
  )
  /** Baseline external custody. */
  export const PoolBefore = outputKey<bigint>(
    "EthereumRoundTrip.pool",
    "pool baseline"
  )
  /** Baseline depot principal obligations. */
  export const OutstandingBefore = outputKey<bigint>(
    "EthereumRoundTrip.outstanding",
    "outstanding baseline"
  )
  /** Desyndication fee on the full principal, in depot base units. */
  export const RedemptionFee = outputKey<bigint>(
    "EthereumRoundTrip.redemptionFee",
    "live desyndication fee on the principal"
  )
  /** Epoch observed once payout reached the recipient. */
  export const SettledEpoch = outputKey<bigint>(
    "EthereumRoundTrip.settledEpoch",
    "Ethereum inbound epoch after payout"
  )
  /**
   * The exact liqETH the outpost owes the holder for the full redemption.
   * @param ctx - The live cluster context holding the quoted fee.
   * @returns The principal net of the quoted fee, in wei.
   */
  export function netWei(ctx: ClusterBuildContext): bigint {
    return (Amount - ctx.outputs.assert(RedemptionFee)) * WeiPerDepotUnit
  }
  /** Typed destination cursor from the deployed inbound ABI. */
  export interface InboundCursorView {
    nextEpochIndex(): Promise<bigint>
  }
  /**
   * Observe actual destination OPP progress, independently of depot epoch production.
   * @param ctx - The live cluster context and its deployed chain clients.
   * @returns The destination’s next inbound epoch.
   */
  export async function readInboundEpoch(
    ctx: ClusterBuildContext
  ): Promise<bigint> {
    const inbound = loadOutpostContract<InboundCursorView>(
      ctx.config.ethereumPath,
      EthereumSyndicationTool.readDeployAddresses(ctx, "outpost-addrs.json"),
      "OPPInbound",
      ["outpost"],
      ctx.ethereum.provider
    )
    return inbound.nextEpochIndex()
  }
  /**
   * Read the real user's external liqETH holding.
   * @param ctx - The live cluster context and its deployed chain clients.
   * @returns The original wallet’s actual external liqETH balance.
   */
  export async function externalBalance(
    ctx: ClusterBuildContext
  ): Promise<bigint> {
    return EthereumSyndicationTool.readLiqEthBalance(
      ctx,
      EthereumWallet.loadKeyPair(ctx.config.dataPath, WalletName).address
    )
  }
  /**
   * Read only LIQETH in the destination wallet, refusing truncated table reads.
   * @param ctx - The live cluster context and its deployed chain clients.
   * @returns The destination’s exact shadow LIQETH balance.
   */
  export async function shadowBalance(
    ctx: ClusterBuildContext
  ): Promise<bigint> {
    return WireSyndicationTool.readLiqBalance(ctx, Holder, Token)
  }
  /**
   * One authenticated Ethereum wallet link, reported as its own write.
   * @returns One authenticated original-wallet link step.
   */
  export function planLink(): ClusterBuildStep<ClusterBuildContext, LinkInput> {
    return ClusterBuildStep.create(
      Actor.User,
      "link-ethereum-holder",
      "authenticate the original Ethereum wallet",
      SyndicationScenario.WriteOptions,
      { kind: "EthereumRoundTripScenario.LinkInput" },
      runLink
    )
  }
  /** Input for the single original-wallet link. */
  export interface LinkInput extends StepInput {
    readonly kind: "EthereumRoundTripScenario.LinkInput"
  }
  /**
   * Execute one link with the same key that syndicated externally.
   * @param ctx - The live cluster context and its deployed chain clients.
   * @param _input - The reported step input; this action needs no additional payload.
   * @param signal - Cancellation signal for the reported action.
   */
  export async function runLink(
    ctx: ClusterBuildContext,
    _input: LinkInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const wallet = EthereumFundingTool.signer(ctx, WalletName)
    await AuthExLinkTool.createLink(ctx.wire, {
      chainKind: ChainKind.EVM,
      account: Holder,
      publicKey: ethereumPublicKeyFromWallet(wallet).toString(),
      signer: wallet
    })
  }
}
