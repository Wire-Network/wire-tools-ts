/**
 * A validator's status as the beacon API reports it (the consensus specs'
 * validator status names). Values are the API's own spellings.
 */
export enum BeaconValidatorStatus {
  /** Deposited, not yet eligible for activation. */
  pending_initialized = "pending_initialized",
  /** Eligible, waiting in the activation queue. */
  pending_queued = "pending_queued",
  /** Active, not exiting. */
  active_ongoing = "active_ongoing",
  /** Active, with an exit scheduled. */
  active_exiting = "active_exiting",
  /** Active, slashed, exiting. */
  active_slashed = "active_slashed",
  /** Exited without being slashed; not yet withdrawable. */
  exited_unslashed = "exited_unslashed",
  /** Exited after a slashing; not yet withdrawable. */
  exited_slashed = "exited_slashed",
  /** Withdrawable; its balance not yet swept. */
  withdrawal_possible = "withdrawal_possible",
  /** Withdrawn: its balance swept to its withdrawal credentials. */
  withdrawal_done = "withdrawal_done"
}
