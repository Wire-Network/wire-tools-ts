import type {
  BurstRelease,
  SyndicationRateLimitSnapshot
} from "./outputs/index.js"
import { SysioContracts } from "@wireio/sdk-core"
import {
  outputKey,
  ProtocolTiming,
  Steps,
  SyndicationScenario,
  type WireClient
} from "@wireio/cluster-tool"

/** Token-bucket parameters and exact runtime snapshots. */
export namespace SyndicationRateLimitScenarioConstants {
  /** First arrival, whose item exceeds one burst. */
  export const UserA = {
    account: "synd.usera",
    keypairName: "rate-user-a",
    linked: true
  }
  /** Second arrival. */
  export const UserB = {
    account: "synd.userb",
    keypairName: "rate-user-b",
    linked: true
  }
  /** Syndication burst. */
  export const Burst = 1_000_000_000n
  /** Syndication refill per elapsed second, slow enough that one crank gap refills only part of a burst. */
  export const Refill = 10_000_000n
  /** Seconds an empty bucket takes to refill to the burst. */
  export const FullRefillSec = Number(Burst / Refill)
  /** Wait for a full refill: its seconds, plus one propagation budget for the chain head to reach them. */
  export const FullRefillBudgetMs =
    FullRefillSec * ProtocolTiming.MsPerSecond + ProtocolTiming.SingleHopBudgetMs
  /** The part of A's item past one burst. */
  export const Overflow = 250_000_000n
  /** A's arrival exceeds the initial burst by {@link Overflow}. */
  export const AmountA = Burst + Overflow
  /**
   * B's arrival leaves one burst and one second of refill queued after the initial release.
   * A crank releases at most one burst, so the first refill crank, however late it lands,
   * releases only part of that and leaves at least one second's refill for the final crank,
   * which a full refill later drains the rest.
   */
  export const AmountB = Burst - Overflow + Refill
  /** Both arrivals: two bursts and one second of refill. */
  export const Intake = AmountA + AmountB
  /** Desyndication burst, less than A's released balance. */
  export const DesyndicationBurst = 500_000_000n
  /** Accepted payout within the desyndication budget. */
  export const DesyndicationAmount = 250_000_000n
  /** Pair rules belong to the scenario's own governance phase. */
  export const Config: SysioContracts.SysioSyndSetconfigAction = {
    chain_code: SyndicationScenario.Chain,
    token_code: SyndicationScenario.Token,
    synd_fee_bps: 0,
    desynd_fee_bps: 0,
    synd_burst: String(Burst),
    synd_refill: String(Refill),
    desynd_burst: String(DesyndicationBurst),
    desynd_refill: 0,
    window_sec: ProtocolTiming.SyndicationChallengeWindowSec,
    bounty: 0,
    challenge_extra: "1000000000",
    min_desyndicate: Steps.registry.MinimumDesyndications[SyndicationScenario.Token],
    desynd_fee_flat: Steps.registry.DesyndicationFlatFees[SyndicationScenario.Token],
    custody_shortfall_bps: 0
  }
  /** Accepted payout after the configured proportional and flat charges. */
  export const DesyndicationNet = DesyndicationAmount - SyndicationScenario.feeOf(
    DesyndicationAmount,
    Config.desynd_fee_bps,
    BigInt(Config.desynd_fee_flat)
  )

  /** A's envelope epoch. */
  export const Epoch = outputKey<number>("rate.epoch", "burst envelope epoch")
  /** Shared request. */
  export const Request = outputKey<
    SysioContracts.SysioBondApproveAction["request_id"]
  >("rate.request", "burst request")
  /** B's independently observed epoch. */
  export const SecondEpoch = outputKey<number>(
    "rate.secondEpoch",
    "second arrival epoch"
  )
  /** B's independently observed request. */
  export const SecondRequest = outputKey<
    SysioContracts.SysioBondApproveAction["request_id"]
  >("rate.secondRequest", "second arrival request")
  /** Head block read before the shared envelope showed nothing released: every release lands in a later block. */
  export const IntakeBlock = outputKey<number>(
    "rate.intakeBlock",
    "head block before the unreleased envelope read"
  )
  /** The traced transaction that released the initial burst, where every later check's replay starts. */
  export const FirstBurst = outputKey<BurstRelease>(
    "rate.firstBurst",
    "initial burst release"
  )
  /** Bucket after the partial refill, before the full one. */
  export const RefillBucket = outputKey<SysioContracts.SysioSyndBucketRowType>(
    "rate.refillBucket",
    "bucket after refill release"
  )
  /**
   * A replay check's budget for a snapshot whose tick a finalized release made: one consistent read within a
   * single hop, then the chain head passing the read's tick and finality reaching that head, each within an
   * irreversibility budget. A snapshot read from a pending block is read again within it.
   */
  export const ReplayBudgetMs =
    ProtocolTiming.SingleHopBudgetMs + 2 * ProtocolTiming.IrreversibilityBaseMs
  /** A replay check's ceiling: {@link ReplayBudgetMs} plus the margin that keeps it from racing its poll. */
  export const ReplayVerifyOptions = {
    timeoutMs: ReplayBudgetMs + ProtocolTiming.PollDeadlineBufferMs
  }
  /** The inline action logging each syndication release, typed as its literal, which selects its generated data type. */
  export const ReleaseAction =
    "logrelease" satisfies WireClient.ActionName<SysioContracts.SysioContractName.synd>
  /** Expected refusal, verified separately. */
  export const Refusal = outputKey<string>(
    "rate.refusal",
    "desyndication refusal"
  )
  /** Redemption accounting snapshot. */
  export const BeforeDesyndication = outputKey<SyndicationRateLimitSnapshot>(
    "rate.beforeDesyndication",
    "redemption baseline"
  )
  /** Destination token balance before the accepted return. */
  export const ExternalBalanceBefore = outputKey<bigint>(
    "rate.externalBalanceBefore",
    "external redemption baseline"
  )
}
