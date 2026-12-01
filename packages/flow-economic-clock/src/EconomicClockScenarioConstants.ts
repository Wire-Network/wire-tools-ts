import { SysioContracts } from "@wireio/sdk-core"

import { OutpostChainCodenames } from "@wireio/cluster-tool-shared"
import {
  Constants,
  outputKey,
  ProtocolTiming,
  producerName,
  WireCollateralTool
} from "@wireio/cluster-tool"

/**
 * Constants for the economic-clock flow. The cluster runs every outpost chain's consensus epoch at
 * 60 s and the economic clock at four times that, so the two clocks tick on visibly different
 * grids while every phase stays a few economic epochs long. Every wait derives from the two
 * durations through `ProtocolTiming`.
 */
export namespace EconomicClockScenarioConstants {
  /** Consensus epoch duration (s) of every outpost chain. */
  export const EpochDurationSec = 60

  /**
   * Economic epoch duration (s): two effective consensus epochs plus one consensus epoch, 240 s.
   * A withdrawal requested as an economic epoch opens passes every chain's consensus guard within
   * two effective epochs of that chain (180 s at most), a consensus epoch before the next tick, so
   * that tick's flush runs with only the guards passed. The spare consensus epoch covers submitting
   * the request and observing the guards. Every phase lengthens with it.
   */
  export const EconomicEpochDurationSec =
    WireCollateralTool.WithdrawWaitConsensusEpochs *
      ProtocolTiming.effectiveEpochSec(EpochDurationSec) +
    EpochDurationSec

  /** Producers in the bootstrap roster: one, the producer whose pay the flow claims. */
  export const ProducerCount = 1

  /** The producer whose epoch pay the flow claims — the genesis producer's account. */
  export const Producer = producerName(0)

  /**
   * Economic epochs the clock-independence phase observes. Its window spans the two economic
   * epochs between the first and the last, 480 s, in which each chain's consensus envelope (an
   * epoch of the chain closes within 90 s) guarantees at least five advances of every chain even
   * with 30 s of crank lag between the two readings — so "every chain's consensus advances more
   * often" follows from the envelope, not from a fast run.
   */
  export const ClockObservationEpochs = 3

  /** Economic epochs each later await observes: the next one to open. */
  export const NextEconomicEpoch = 1

  /** The pay period `sysio::emitcfg` must carry: one economic epoch, so every epoch is a pay epoch. */
  export const PayCadenceEpochs = 1

  /**
   * `sysio.opreg::WITHDRAW_WAIT_ECONOMIC_EPOCHS` — economic epochs between a withdrawal request
   * and its release.
   */
  export const WithdrawWaitEconomicEpochs = 2

  /**
   * Epochs a withdrawal wait spends in the epoch its request fell in, which the wait does not
   * count: its await allows them on top of the wait itself.
   */
  export const RequestEpochs = 1

  /**
   * Economic boundaries that may pass unopened between a tick and a reading taken right after a
   * request: one, since the crank opens an economic epoch within seconds of its boundary, so a
   * request may fall in the epoch after the last one ticked.
   */
  export const UntickedEconomicBoundaries = 1

  /**
   * The flow's NON-bootstrapped batch operator (its durable label, also its account). It bonds
   * WIRE but no collateral minimum is configured, so it stays `OPERATOR_STATUS_UNKNOWN`: the
   * schedule never seats it, so it needs no relay daemon, and `withdraw` still accepts it.
   */
  export const WithdrawerLabel = "withdrawer"

  /**
   * The outpost chains the withdrawer serves: every one, so each request waits on every chain's
   * consensus guard. Joining needs no ACTIVE status, and an UNKNOWN operator is never seated.
   */
  export const WithdrawerServedChains = OutpostChainCodenames

  /**
   * The outpost chain governance pauses for the second withdrawal: that chain's consensus guard
   * holds the request after its economic wait passes, while the other chain keeps advancing.
   */
  export const PausedChain = Constants.ETHEREUM_CHAIN_CODENAME

  /** WIRE the withdrawer bonds — 2 WIRE. */
  export const BondAmount = 2_000_000_000n

  /** WIRE each of the two withdrawal requests takes — 0.5 WIRE. */
  export const WithdrawAmount = 500_000_000n

  /** The withdrawer's claim once both requests have matured. */
  export const MaturedClaimAmount = WithdrawAmount * 2n

  /**
   * The account that holds `sysio`'s spendable WIRE while emissions are held, created under the
   * dev key so the flow signs the refund.
   */
  export const TreasuryHolder = "econ.holder"

  /** Memo on the transfer that drains `sysio`'s spendable WIRE. */
  export const DrainMemo = "flow-economic-clock: hold emissions"

  /** Memo on the transfer that refunds it. */
  export const RefundMemo = "flow-economic-clock: release emissions"

  /** `sysio.andon::pull` reason. */
  export const AndonReason = "flow-economic-clock: emissions under the cord"

  /** `sysio.andon::clear` note. */
  export const AndonNote = "flow-economic-clock: cord cleared"

  /**
   * The two outposts whose envelope round trip the held-emissions phase waits for, as
   * `sysio.msgch::envlog` endpoints spell them.
   */
  export const OutpostChainKinds = [
    SysioContracts.SysioMsgchChainkind.CHAIN_KIND_EVM,
    SysioContracts.SysioMsgchChainkind.CHAIN_KIND_SVM
  ] as const

  // ── Observation, snapshot and record names ────────────────────────────────

  /** The clock-independence observation. */
  export const ClockObservation = "clock-independence"
  /** The reading before the withdrawal whose consensus guard passes first. */
  export const ConsensusFirstObservation = "consensus-first-request"
  /**
   * The economic epoch that opens once that withdrawal's consensus guard has passed: its tick
   * flushes the queue with only the consensus guard passed.
   */
  export const ConsensusFirstFlushObservation = "consensus-first-flush"
  /** The reading before the withdrawal whose economic wait passes first. */
  export const EconomicFirstObservation = "economic-first-request"
  /** The epoch the treasury drain lands in. */
  export const DrainObservation = "treasury-drain"
  /** An economic epoch that opens while emissions are held. */
  export const HeldObservation = "emissions-held"
  /** An economic epoch that opens while the andon cord is pulled. */
  export const CordObservation = "andon-cord"

  /** The withdrawal whose consensus guard passes first. */
  export const ConsensusFirstWithdrawal = "consensus-first"
  /** The withdrawal whose economic wait passes first. */
  export const EconomicFirstWithdrawal = "economic-first"

  /** The producer pay claimed after the clock-independence phase. */
  export const ClockPayClaim = "clock-independence"
  /** The producer pay claimed under the andon cord. */
  export const CordPayClaim = "andon-cord"

  /** The emissions hold. */
  export const Hold = "balance-insufficient"
  /** The release of that hold. */
  export const Release = "refunded"

  /** `sysio`'s spendable WIRE the drain moved to {@link TreasuryHolder}; the refund returns it. */
  export const DrainedWire = outputKey<bigint>(
    "economicClock.drainedWire",
    "sysio's spendable WIRE moved to the treasury holder while emissions are held"
  )

  // ── Step options ──────────────────────────────────────────────────────────

  /**
   * Economic epochs the hold and release awaits allow: the epoch the triggering write lands in,
   * and the next, whose tick holds or pays.
   */
  export const HoldEpochBudget = 2

  /**
   * The envelope round trip during the hold: one depot envelope out to each outpost and that
   * outpost's answering envelope back — a single-hop class wait on each leg's consensus.
   */
  export const RoundTripOptions = {
    timeoutMs:
      ProtocolTiming.SingleHopBudgetMs + ProtocolTiming.PollDeadlineBufferMs
  }
}
