import {
  OutpostChainCodename,
  type OutpostEpochDurations
} from "@wireio/cluster-tool-shared"

/**
 * Constants for the per-chain-epochs flow. Ethereum's consensus epoch minimum is 60 s and
 * Solana's 150 s — two minimums neither of which divides the other, so a seat-second total tells
 * the chain it was earned on, and far enough apart that the faster chain's advance count over the
 * observed window, both chains kept due, provably exceeds the slower one's. Every wait derives
 * from the chain it waits on through `ProtocolTiming`, counted from the traffic the wait gives it.
 */
export namespace PerChainEpochsScenarioConstants {
  /**
   * Ethereum's consensus epoch minimum (s). Changing it moves every Ethereum wait with it, and it
   * must stay distinct from {@link SolanaEpochDurationSec} and neither a divisor nor a multiple of
   * it, or the seat-second checks can no longer tell the chains apart; {@link PacingWindowSec}
   * must still separate the two chains' advance counts.
   */
  export const EthereumEpochDurationSec = 60

  /**
   * Solana's consensus epoch minimum (s): 2.5 × Ethereum's. Not a multiple of Ethereum's, so a
   * seat-second total that is a multiple of one chain's minimum is not, for small seat counts, a
   * multiple of the other's; and slow enough that {@link PacingWindowSec} separates the two
   * chains' advance counts. Raising it lengthens every Solana wait by the same factor.
   */
  export const SolanaEpochDurationSec = 150

  /** Each outpost chain's consensus epoch duration — the scenario's `outpostEpochDurationSec`. */
  export const OutpostEpochDurationSec: OutpostEpochDurations = {
    [OutpostChainCodename.ETHEREUM]: EthereumEpochDurationSec,
    [OutpostChainCodename.SOLANA]: SolanaEpochDurationSec
  }

  /**
   * Economic epoch duration (s): twice Ethereum's epoch. A withdrawal waits two economic epochs,
   * and an open pay period's `batchduty` rows live about one economic epoch, long enough for a
   * poll to read them before settlement erases them.
   */
  export const EconomicEpochDurationSec = 120

  /**
   * Bootstrapped batch operators: one group of 3 on each chain. The serving operator, drawn ahead
   * of them, takes one seat, and the two bootstrapped members left keep the group's strict
   * majority when it misses a delivery, so no chain stalls on it.
   */
  export const BatchOperatorCount = 3

  /** Ad-hoc node port pairs to reserve: one, the serving operator's relay daemon. */
  export const AdHocDaemonCount = 1

  /** `requiredBatchOperatorCollateral` `(WIRE, WIRE)` minimum — 1 WIRE. */
  export const MinimumBond = 1_000_000_000n

  // ── The serving operator ──────────────────────────────────────────────────

  /**
   * The flow's NON-bootstrapped batch operator that serves Ethereum alone, then joins Solana and
   * leaves Ethereum (its durable label, also its account). Non-bootstrapped operators are seated
   * first, so each chain it serves seats it.
   */
  export const ServingOperatorLabel = "chainop"

  /** WIRE the serving operator bonds — 2 WIRE, above {@link MinimumBond}, so it turns ACTIVE. */
  export const ServingBond = 2_000_000_000n

  // ── The Solana-only withdrawer ────────────────────────────────────────────

  /**
   * The flow's NON-bootstrapped batch operator that serves Solana alone (its label, also its
   * account). It bonds below {@link MinimumBond}, so it stays `OPERATOR_STATUS_UNKNOWN`: no
   * schedule seats it and it needs no relay, yet its Solana membership is the one chain its
   * withdrawal waits on.
   */
  export const WithdrawerLabel = "solwithdraw"

  /** WIRE the withdrawer bonds — 0.5 WIRE, below the minimum. */
  export const WithdrawerBond = 500_000_000n

  /** WIRE the withdrawer withdraws — 0.25 WIRE. */
  export const WithdrawAmount = 250_000_000n

  // ── Windows and budgets (counts of epochs of the chain waited on) ─────────

  /**
   * The pacing observation window (s). Over W seconds a chain of minimum d, kept due, closes at
   * least `floor(W / (d + 30))` epochs (`ProtocolTiming.EpochExtensionMaxSec`), and any chain at
   * most `floor(W / d) + 1` (two advances are at least one minimum apart). At 840 s Ethereum
   * closes at least 9 and Solana at most 6, so the faster chain's count exceeds the slower one's
   * on any run. Sized for slack: a kept-due Ethereum cycle really runs ≤ 73 s (60 s, plus ≤ 10 s
   * of keep-due pump latency, ≤ 2.5 s of relay `chkcons` poll and a block), so it closes at least
   * `floor(840 / 73)` = 11 — 2 epochs above the bound (`840 × (1/73 − 1/90)` ≈ 2.2), where 720 s
   * left ≈ 1.9. Shrinking it below ≈ 770 s leaves under 2 epochs of slack.
   */
  export const PacingWindowSec = 840

  /**
   * Epochs of a chain budgeted for a newly ACTIVE (or newly joined) operator to be seated: the
   * chain's next advance draws it ahead of the group's bootstrapped members (non-bootstrapped
   * operators are drawn first) and announces it in `epochstate.next_group`; the rest is margin.
   */
  export const ScheduleWindowEpochs = 5

  /**
   * Epochs of a chain a seat-change wait allows: the advance whose draw announces the changed
   * group, the one after, which puts it on duty, the one that closes the first epoch it serves,
   * and one more for the advance that lands the last of them. Changing it moves every seat wait's
   * deadline and the length of the stays-unseated watch.
   */
  export const SeatChangeEpochs = 4

  /** One more epoch a consensus-advance wait allows: the advance that lands the last epoch it needs. */
  export const MarginEpochs = 1

  /** Economic epochs a duty wait allows on top of the chain's seat change: the open period's close. */
  export const DutyPeriodEconomicEpochs = 1

  /**
   * Epochs of a chain a duty wait allows after a seat's own epoch closes: that epoch's books, which credit the
   * seat's seat-seconds, close once the next epoch's late window has passed, or at the advance after it.
   * Changing it moves every seat-seconds deadline.
   */
  export const BookClosingEpochs = 1

  /** Ethereum epochs the resumed chain must advance after the unpause. */
  export const ResumeEpochs = 1

  /**
   * Ethereum epochs budgeted for that advance, counted from the traffic the wait gives it: the
   * resumed chain may first need its paused epoch decided.
   */
  export const ResumeBudgetEpochs = 3

  /** Interval for chain-state polls (ms). */
  export const PollIntervalMs = 2_000

  /** Row ceiling of the `sysio.system::batchduty` read; a truncated read is refused. */
  export const DutyRowLimit = 200

  // ── Observation, snapshot and record names ────────────────────────────────

  /** The clock reading the pacing window starts from. */
  export const PacingStartObservation = "pacing-start"
  /** The clock reading the pacing window ends at. */
  export const PacingEndObservation = "pacing-end"
  /** Every chain's epoch index, taken as the serving operator leaves Ethereum. */
  export const LeaveSnapshot = "leave-ethereum"
  /** Every chain's epoch index, taken right before the withdrawal request. */
  export const WithdrawalSnapshot = "withdrawal-request"
  /** The open duty period once the serving operator serves Solana alone. */
  export const SolanaOnlyDutyPeriod = "solana-only"
  /** Both clocks once Ethereum is paused, before the withdrawal. */
  export const PausedStartObservation = "ethereum-paused-start"
  /** Both clocks once the withdrawal has matured, Ethereum still paused. */
  export const PausedEndObservation = "ethereum-paused-end"
  /** Both clocks once Solana, kept due, advanced under the Ethereum pause. */
  export const SolanaAdvancedObservation = "solana-advanced"
}
