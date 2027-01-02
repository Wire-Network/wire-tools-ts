import type { ContractReference, NativeAmount } from "./DecodedTransaction.js"
import type { StakingChainSource } from "./StakingSource.js"

/** Where a yield-oracle round stands (identity enum). */
export enum StakingSubmittalState {
  /** Its reports are being submitted, revealed or challenged. */
  open = "open",
  /** A report won and was applied. */
  finalized = "finalized",
  /** A later report reopened its target as the next round: no report was valid, or more than one was. */
  reopened = "reopened",
  /** It was retired unresolved (YieldOracleV3). */
  expired = "expired"
}

/** A window of a yield-oracle round (identity enum), in the order they run. */
export enum StakingSubmittalWindow {
  /** Reports compete for the target; a second, different one contests the round. */
  challenge = "challenge",
  /** The reports that owe a reveal publish the balances behind their roots. */
  reveal = "reveal",
  /** Anyone may disprove a revealed report with one validator's beacon balance proof. */
  resolution = "resolution"
}

/** Why a round was reopened, or why no resolve can finalize an open one (identity enum). */
export enum StakingReopenReason {
  /** No report was revealed and left undisproved: each went unrevealed, or was disproved. */
  noValidReport = "noValidReport",
  /** More than one report was revealed and left undisproved by the end of the resolution window. */
  severalValidReports = "severalValidReports"
}

/** What became of a report's bond (identity enum). */
export enum StakingBondState {
  /** Still locked: its round, or the settling of it, is not over. */
  locked = "locked",
  /** Unlocked back to its submitter. */
  returned = "returned",
  /** Moved into the slash pot the next winner takes. */
  slashed = "slashed",
  /** Paid straight to its target's winner, another submitter (YieldOracleV1, which has no slash pot). */
  awarded = "awarded"
}

/**
 * One round of a pool's yield oracle, as `wex staking submittal` shows it:
 * the round open at a time, or the last one to end before it — every report,
 * reveal, disprove and resolve, the windows they fall in, and how it ended.
 */
export interface StakingSubmittal extends StakingChainSource {
  /** The time the round was chosen by. */
  at: Date
  /** The oracle. */
  oracle: ContractReference
  /** Each window's length, in seconds, as the oracle records it. */
  windowSeconds: Record<StakingSubmittalWindow, number>
  /** The bond a report locks, when the oracle records it. */
  bond?: NativeAmount
  /** How many rounds the oracle played up to the block read. */
  rounds: number
  /** The round; absent when the oracle had none by {@link at}. */
  round?: StakingSubmittal.Round
}

export namespace StakingSubmittal {
  /** The windows, in the order they run. */
  export const WindowOrder: readonly StakingSubmittalWindow[] = [
    StakingSubmittalWindow.challenge,
    StakingSubmittalWindow.reveal,
    StakingSubmittalWindow.resolution
  ]

  /** One round. */
  export interface Round {
    /**
     * The oracle's number for it: its attempt at the target, from 1. A reopen
     * or an expiry counts on; a finalized round starts the count again, so the
     * number names a round only together with its target.
     */
    number: bigint
    /** The time whose validator balances the round reports (a slot's start). */
    target: Date
    /** The slot that starts at the target. */
    slot: bigint
    /** Where it stands. */
    state: StakingSubmittalState
    /** When its first report landed: the oracle's clock for its windows starts here. */
    start: Date
    /** The transaction that opened it. */
    startTransaction: string
    /** When it ended: finalized, reopened by a later report, or expired; absent while open. */
    end?: Date
    /** The transaction that ended it. */
    endTransaction?: string
    /** Seconds a pause added to its windows (YieldOracleV3); 0 without a pause. */
    pausedSeconds: number
    /** Its windows: when each opens and closes; without the reveal window on YieldOracleV1, which has none. */
    windows: Window[]
    /** Whether a second, different report contested it, which obliges every report to reveal. */
    contested: boolean
    /** Its reports, in the order they were submitted. */
    reports: Report[]
    /** The resolve calls made while it was open, in order. */
    resolves: Resolve[]
    /** Finalized: the report applied. */
    winner?: ContractReference
    /**
     * Finalized: the slash pot the winner took. Absent on YieldOracleV1, which
     * has no pot: there the winner is paid the other submitters' bonds
     * ({@link StakingBondState.awarded}).
     */
    reward?: NativeAmount
    /** Finalized: the validators' yield the winning report gave (gains less losses); negative for a loss. */
    yield?: NativeAmount
    /** Reopened: why. Open: why no resolve can finalize it. */
    reopenReason?: StakingReopenReason
    /** Open: the window open at the block read; absent once the resolution window has ended. */
    window?: StakingSubmittalWindow
    /** Open: the first second a resolve can finalize it; absent when none can, or while it has no report. */
    resolvableFrom?: Date
    /**
     * Open, when no resolve can finalize it ({@link reopenReason}): the first
     * second a new report for its target can reopen it. Absent on
     * YieldOracleV1, which takes no report after the challenge window: there
     * only a resolve reopens a round, once all its competing reports are
     * disproved.
     */
    reopenableFrom?: Date
    /** Open: the first second anyone may expire it (YieldOracleV3). */
    expirableFrom?: Date
    /** Open: when the oracle was paused, while it is (YieldOracleV3 extends the windows by the pause). */
    pausedSince?: Date
  }

  /** One window of a round, both ends included. */
  export interface Window {
    /** Which window. */
    window: StakingSubmittalWindow
    /** Its first second. */
    from: Date
    /** Its last second. */
    to: Date
  }

  /** A transaction that did one thing in a round. */
  export interface Step {
    /** When it landed. */
    time: Date
    /** The transaction. */
    transaction: string
  }

  /** One report. */
  export interface Report extends Step {
    /** Who submitted it. */
    submitter: ContractReference
    /** The balances root it committed. */
    root?: string
    /** YieldOracleV3: the validators' balance increases it reported. */
    gain?: NativeAmount
    /** YieldOracleV3: the validators' balance decreases it reported. */
    loss?: NativeAmount
    /** YieldOracleV3: the validators it reported activated. */
    activations?: bigint
    /** YieldOracleV2: the yield it reported. */
    yield?: NativeAmount
    /** Whether it owes a reveal, when known: every report of a contested round does, and so does a lone one whose sums exceed the oracle's cap (YieldOracleV3). */
    revealOwed?: boolean
    /** Its reveal. */
    reveal?: Step
    /** Its disproof. */
    disproof?: Disproof
    /** Its bond. */
    bond: Bond
  }

  /** A challenge that proved a report false. */
  export interface Disproof extends Step {
    /** Who sent it. */
    challenger?: ContractReference
    /** The validator it proved the report wrong about. */
    validator?: bigint
    /** The balance the report committed for that validator (YieldOracleV3). */
    claimed?: NativeAmount
  }

  /** What became of a report's bond. */
  export interface Bond {
    /** Its state. */
    state: StakingBondState
    /** What was locked, returned, slashed or paid to the winner. */
    amount?: NativeAmount
    /** When it was returned, slashed or paid to the winner. */
    settled?: Step
    /** Who it was paid to, when that was the winner and not its submitter. */
    recipient?: ContractReference
  }

  /** One resolve call. */
  export interface Resolve extends Step {
    /** Who sent it. */
    sender?: ContractReference
    /** Whether it finalized the round; one that did not only settled bonds, or reopened the round (YieldOracleV1). */
    finalized: boolean
    /** Bonds it returned to their submitters (the winner's included). */
    returned: number
    /** Bonds it slashed. */
    slashed: number
    /** Other submitters' bonds it paid to the winner (YieldOracleV1). */
    awarded: number
  }
}
