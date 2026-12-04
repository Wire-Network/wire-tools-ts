import { OutpostChainCodename } from "@wireio/cluster-tool-shared"
import { ProtocolTiming } from "@wireio/cluster-tool"

/**
 * Constants for the batch-operator-termination flow: the doomed operator's
 * identity and the chain it serves, the eviction threshold, the WIRE bond it posts on the depot
 * through `sysio.opreg::deposit` (in depot atomic units — WIRE has 9
 * decimals), and the epoch budgets of its waits. Every poll deadline derives
 * from the epoch duration so the flow scales with it.
 */
export namespace TerminationScenarioConstants {
  /**
   * The flow's DOOMED non-bootstrapped batch operator's durable harness `label`
   * handle (provisioned by the scenario; its daemon is deliberately never
   * started), which is also its on-chain `account`. Slots next to the
   * bootstrap's `batchop.[a-c]` roster without colliding.
   */
  export const DoomedOperatorLabel = "newop"

  /**
   * The outpost chain the doomed operator serves and misses — the one chain its
   * miss rails evict it from.
   */
  export const MissedChain = OutpostChainCodename.ETHEREUM
  /** The outpost chain the doomed operator never joins, so it never holds a membership there. */
  export const UnservedChain = OutpostChainCodename.SOLANA
  /** The `status_reason` governance terminates the evicted operator with. */
  export const GovernanceTerminationReason = "governance termination after a chain eviction"

  /** Consensus epoch duration (s) of every outpost chain — the bare-cluster working baseline. */
  export const EpochDurationSec = 60
  /**
   * Bootstrapped batch operators stood up by the harness: one group of three on
   * each chain, production's shape. The draw that seats the doomed operator on
   * the missed chain keeps two of them, a strict majority that decides every
   * epoch while it never delivers; the draw after its eviction seats all three
   * again, so every draw stays full.
   */
  export const BatchOperatorCount = 3
  /**
   * Override for `terminate_max_consecutive_misses`: a run of more than 2 missed
   * scheduled epochs of the missed chain evicts it by the consecutive rail.
   */
  export const TerminateMaxConsecutiveMisses = 2
  /**
   * Override for `terminate_min_pct_samples` so `termcheck` fires inside the
   * flow's budget: the percent rail applies from the operator's second duty
   * epoch of the missed chain, so 2 missed scheduled epochs (a 100 % miss rate,
   * above the 5 % default) flip its membership EVICTED, one before the
   * consecutive rail would.
   */
  export const TerminateMinimumPercentSamples = 2

  /** `requiredBatchOperatorCollateral` `(WIRE, WIRE)` minimum — 1 WIRE. */
  export const MinimumBond = 1_000_000_000n
  /**
   * WIRE bonded in total — 2 WIRE. The eviction leaves it bonded; governance
   * termination credits the whole of it to the operator's WIRE claim, so the
   * exact value just needs to clear the minimum.
   */
  export const BondAmount = 2_000_000_000n
  /** The first deposit — half the minimum, so the operator stays UNKNOWN on it. */
  export const FirstDepositAmount = MinimumBond / 2n
  /** The second deposit — the rest of the bond, which crosses the minimum. */
  export const SecondDepositAmount = BondAmount - FirstDepositAmount
  /**
   * Epochs budgeted for the newly-ACTIVE operator to be seated on the missed
   * chain: the first advance after the ACTIVE flip draws it first (non-bootstrapped
   * operators are drawn ahead of the group's members) and announces it in
   * `epochstate.next_group`; the rest is margin.
   */
  export const SeatEpochs = 5
  /**
   * Epochs of the missed chain to wait for the eviction once the operator is seated. Announced at
   * one advance, the operator is on duty every epoch from the advance after it, and with
   * `TerminateMinimumPercentSamples = 2` the eviction lands when the books of its second missed
   * duty epoch close, at the latest at the advance after the next one: about four epochs, so 10 is
   * comfortably above it.
   */
  export const MissAccumulationEpochs = 10

  /**
   * Epochs of the missed chain to wait, after the eviction, for the evicted operator's seat to
   * go: the draw at the evicting advance, or at the next one, announces a group without it, and
   * the advance after that puts the group on duty; the rest is margin. Changing it moves the
   * wait's deadline.
   */
  export const EvictedSeatEpochs = 4

  /** Interval for long-running chain-state polls (ms). */
  export const PollIntervalMs = 3_000
  /** Timeout for direct-read verify steps (no chain-state poll involved). */
  export const QuickVerifyTimeoutMs = 30_000

  /** `getCode` length floor proving a contract is deployed (above the `"0x"` empty response). */
  export const MinimumContractCodeLength = 4

  /**
   * Epochs of its own chain each outpost must accept after the eviction, past the later of the
   * chain's epoch index and the outpost's inbound cursor. Changing it moves the post-eviction
   * target and deadline.
   */
  export const PostEvictionEpochs = 3

  /**
   * Epochs of a chain the post-eviction wait allows on top of {@link PostEvictionEpochs}: the one
   * that accepts the final envelope. Changing it moves the post-eviction deadline.
   */
  export const FinalEnvelopeEpochs = 1

  /**
   * Deadline for the operator to be seated on the missed chain: in its group or the group it
   * announced (ms).
   *
   * @returns {@link SeatEpochs} effective epochs of {@link EpochDurationSec}.
   */
  export function seatDeadlineMs(): number {
    return ProtocolTiming.effectiveEpochsMs(EpochDurationSec, SeatEpochs)
  }

  /**
   * Deadline for the miss window to accumulate and `termcheck` to flip the membership EVICTED (ms).
   *
   * @returns {@link MissAccumulationEpochs} effective epochs of {@link EpochDurationSec}.
   */
  export function terminationDeadlineMs(): number {
    return ProtocolTiming.effectiveEpochsMs(EpochDurationSec, MissAccumulationEpochs)
  }

  /**
   * Deadline for the evicted operator's seat on the missed chain to go: a group without it
   * announced and on duty (ms).
   *
   * @returns {@link EvictedSeatEpochs} effective epochs of {@link EpochDurationSec}.
   */
  export function evictedSeatDeadlineMs(): number {
    return ProtocolTiming.effectiveEpochsMs(EpochDurationSec, EvictedSeatEpochs)
  }
}
