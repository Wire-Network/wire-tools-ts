import { ChainKind } from "@wireio/opp-typescript-models"
import { ProtocolTiming } from "@wireio/cluster-tool"

/**
 * Constants for the emissions + dclaim payout soak flow. Values carry over from
 * the previously-validated jest suite (gate-tuned 2026-06): a ~30-minute soak
 * window sampled every ≥60s, five controlled stakers seeded through
 * `sysio.dclaim::importseed` alongside a bulk synthetic load, and exact
 * per-staker claim payouts. The old suite's `process.env` tuning knobs
 * (`SOAK_DURATION_MS`, `CONTROLLED_STAKER_COUNT`, `BULK_*`, `SYNTHETIC_SEED`)
 * are preserved verbatim so local runs can shorten/grow the scenario without a
 * rebuild — the e2e gate sets none of them, so the defaults below apply there.
 */
export namespace EmissionsSoakScenarioConstants {
  /** Parse an integer env override, falling back to the gate-tuned default. */
  function envInteger(name: string, fallback: number): number {
    return Number(process.env[name] ?? fallback)
  }

  // ── Soak window ────────────────────────────────────────────────────────────

  /** Wall-clock soak duration (ms). Default 30 min ⇒ ~30 epochs at 60s epochs. */
  export const SoakDurationMs = envInteger("SOAK_DURATION_MS", 30 * 60 * 1000)
  /**
   * Interval between t5state samples (ms) — the old suite's
   * `max(60s, soak/12)` so short local windows still collect ≥1 sample and the
   * default window samples roughly per epoch.
   */
  export const SampleIntervalMs = Math.max(
    60_000,
    Math.floor(SoakDurationMs / 12)
  )
  /**
   * Margin added to the soak window for the StabilityLoop step/phase timeout —
   * the old suite's per-test budget was `SOAK_DURATION_MS + 30 min`.
   */
  export const SoakTimeoutMarginMs = 30 * 60 * 1000

  // ── Cluster topology (the old suite's `beforeAll` FlowTestContext options) ──

  /** Consensus epoch duration (s) of every outpost chain. */
  export const EpochDurationSec = envInteger("EPOCH_DURATION_SEC", 60)
  /** Producers in the bootstrap roster. */
  export const ProducerCount = 3
  /**
   * Bootstrapped batch operators in the bootstrap roster — the mainnet roster
   * size, so the soak exercises the full 3-group × 7-member sliding window (and
   * its per-epoch rotation) over the whole soak window rather than a small one.
   * Must stay ODD and divisible by {@link BatchOperatorGroupCount}.
   */
  export const BatchOperatorCount = 21
  /** Groups of each chain's rotating window: three, of seven each. */
  export const BatchOperatorGroupCount = 3
  /** Bootstrapped underwriters in the bootstrap roster. */
  export const UnderwriterCount = 0

  // ── Controlled stakers (the test holds their ETH wallets) ─────────────────

  /** Controlled ETH stakers whose link → claim path runs end-to-end. */
  export const ControlledStakerCount = envInteger("CONTROLLED_STAKER_COUNT", 5)
  /** WIRE-account prefix for controlled stakers (`soak.sa`, `soak.sb`, …). */
  export const ControlledStakerAccountPrefix = "soak.s"
  /**
   * Handle prefix of the controlled stakers' persisted Ethereum wallets
   * (`controlled-staker-0`, `controlled-staker-1`, …) — random wallets the
   * pre-bootstrap stage generates; a step runner reads one back by its handle,
   * so no key material rides step inputs or the report.
   */
  export const ControlledStakerWalletNamePrefix = "controlled-staker-"
  /** Per controlled staker, source-decimal (18) amount on the ETH side (100e18). */
  export const ControlledStakerSourceUnits = 100_000_000_000_000_000_000n
  /** EVM source-decimal (1e18) → WIRE-atomic (1e9) conversion divisor. */
  export const WireAtomicDivisor = 1_000_000_000n
  /**
   * Exact WIRE atomic each controlled staker is seeded with (and must receive
   * on claim): `ControlledStakerSourceUnits / 1e9`, zero dust by construction.
   */
  export const PerStakerClaimAtomic =
    ControlledStakerSourceUnits / WireAtomicDivisor
  /**
   * WIRE atomic pre-funded from `sysio` to `sysio.dclaim` to cover every
   * controlled-staker claim; a real launch pre-funds DClaim the same way.
   */
  export const ClaimPreFundAtomic =
    PerStakerClaimAtomic * BigInt(ControlledStakerCount)
  /** Memo on the dclaim pre-fund transfer. */
  export const PreFundMemo = "pre-fund for importseed claim payouts"

  // ── Bulk synthetic load (exercises larger importseed batches) ─────────────

  /** Standalone ETH purchaser rows. */
  export const BulkEthereumPurchasers = envInteger("BULK_ETH_PURCHASERS", 40)
  /** Standalone ETH staker rows. */
  export const BulkEthereumStakers = envInteger("BULK_ETH_STAKERS", 40)
  /** ETH addresses appearing in BOTH purchasers and stakers (dedup path). */
  export const BulkEthereumOverlapping = envInteger("BULK_ETH_OVERLAPPING", 8)
  /** ETH stakers with non-zero `yieldClaimed` (netting path). */
  export const BulkEthereumYieldClaimed = envInteger(
    "BULK_ETH_YIELD_CLAIMED",
    8
  )
  /** Standalone SOL purchaser rows. */
  export const BulkSolanaPurchasers = envInteger("BULK_SOL_PURCHASERS", 20)
  /** Standalone SOL staker rows. */
  export const BulkSolanaStakers = envInteger("BULK_SOL_STAKERS", 20)
  /** Deterministic PRNG seed for the synthetic dumps (reproducible failures). */
  export const SyntheticSeed = envInteger("SYNTHETIC_SEED", 1)

  // ── importseed chain kinds (proto `ChainKind` members) ────────────────────

  /** Proto `ChainKind` for the ETH dump. */
  export const EthereumChain = ChainKind.EVM
  /** Proto `ChainKind` for the SOL dump. */
  export const SolanaChain = ChainKind.SVM

  // ── Expected bootstrap emission splits (pinned — alerts on default drift) ──

  /** Expected `emitcfg.compute_bps` seeded by the bootstrap. */
  export const ExpectedComputeBps = 4000
  /** Expected `emitcfg.capex_bps` seeded by the bootstrap. */
  export const ExpectedCapexBps = 2000
  /** Expected `emitcfg.governance_bps` seeded by the bootstrap. */
  export const ExpectedGovernanceBps = 1000

  // ── Poll / query budgets ───────────────────────────────────────────────────

  /** 1 s in ms — multiplies epoch counts into ms deadlines. */
  export const MsPerSecond = 1_000
  /** Epochs budgeted for `pending_claims` after AuthX performs its inline sweeps. */
  export const PendingClaimsEpochBudget = 3
  /** Deadline for `pending_claims` rows to land after the inline AuthX sweeps —
   *  depot-internal, so extension-inclusive epochs rather than a hop class. */
  export const PendingClaimsTimeoutMs =
    ProtocolTiming.effectiveEpochSec(EpochDurationSec) *
    PendingClaimsEpochBudget *
    MsPerSecond
  /** Poll interval for the `pending_claims` wait (ms). */
  export const PendingClaimsPollIntervalMs = 2_000
  /**
   * Row limit for the `unmapped` verification query — the default 100 would
   * undercount bulk fixtures larger than one page.
   */
  export const UnmappedQueryLimit = 5000
  /** Ceiling on each single-write step (multi-finality-wait headroom). */
  export const ActionStepTimeoutMs = 120_000
  /** Buffer added on top of a poll deadline for the enclosing step timeout (ms). */
  export const PollDeadlineBufferMs = 30_000
}
