import { Constants, NodeOwnerTier, outputKey } from "@wireio/cluster-tool"

/**
 * Constants for the account-creation freeze flow: the cluster shape, the two
 * tier-1 owners that sponsor `newuser` accounts, the trip rate, every nonce the
 * flow spends, the governance-created exempt account and the notes written
 * through `sysio.andon@pull` / `@clear` when the account-creation cord is pulled
 * and cleared.
 */
export namespace AccountCreationFreezeScenarioConstants {
  /** Epoch duration (s) — the `sysio.epoch::setconfig` floor is 60. */
  export const EpochDurationSec = 60

  /** Producer nodes stood up by the bootstrap. */
  export const ProducerCount = 3
  /** Bootstrapped batch operators stood up by the bootstrap. */
  export const BatchOperatorCount = 3
  /** Bootstrapped underwriters stood up by the bootstrap. */
  export const UnderwriterCount = 0

  /** Ceiling (ms) for each write and verify step: one irreversible WIRE transaction plus reads. */
  export const StepTimeoutMs = 120_000

  /** The dev K1 key every account the flow creates is controlled by. */
  export const DEV_K1_PUBLIC_KEY = Constants.DEV_K1_PUBLIC_KEY

  /** First tier-1 owner — sponsors two of the trip's three accounts. */
  export const OwnerA = "acfa"
  /** Second tier-1 owner — sponsors the middle account of the trip and the post-clear account. */
  export const OwnerB = "acfb"
  /** The tier `sysio.roa::forcereg` registers both owners at; only tier 1 may call `newuser`. */
  export const OwnerTier = NodeOwnerTier.T1

  /** `newuser` accounts in one window that pull the account-creation cord. */
  export const Threshold = 3
  /**
   * The rate window (s): a positive multiple of 60, long enough that every
   * account the flow creates counts in one window. It also differs from the
   * contract's default window, so the first counted `newuser` starts a fresh one.
   */
  export const WindowSec = 7_200
  /** Accounts counted after the first two `newuser` calls — one short of the trip. */
  export const BelowThreshold = Threshold - 1
  /** Accounts counted in the window a clear restarts, after its first `newuser`. */
  export const AfterRestart = 1

  /** Owner A's first sponsorship nonce. */
  export const FirstNonce = "trip1"
  /** Owner B's sponsorship nonce — the count reaches {@link BelowThreshold}. */
  export const SecondNonce = "trip2"
  /** Owner A's second sponsorship nonce — the count reaches {@link Threshold} and the cord is pulled. */
  export const TripNonce = "trip3"
  /** Owner B's nonce refused while the automatically pulled cord is up. */
  export const RefusedAfterTripNonce = "frozen1"
  /** Owner B's nonce after the first clear — counted in the restarted window. */
  export const RestartNonce = "restart1"
  /** Owner A's nonce refused while the manually pulled cord is up. */
  export const RefusedAfterPullNonce = "frozen2"

  /** Account governance creates with `newnameduser` while the cord is pulled. */
  export const ExemptAccount = "acfexempt"
  /** The exempt account's tier: a vanity name, which tier 2 accepts. */
  export const ExemptTier = NodeOwnerTier.T2

  /** The `sysio.andon@clear` delegate's note when it clears the automatically pulled cord. */
  export const FirstClearNote = "account creation flood reviewed"
  /** The `sysio.andon@pull` delegate's reason when it pulls the cord by hand. */
  export const ManualPullReason = "panic drill: freeze account creation"
  /** The `sysio.andon@clear` delegate's note when it clears the manually pulled cord. */
  export const SecondClearNote = "panic drill over"

  /** `sysio.roa::newuser`'s refusal while the account-creation cord is pulled. */
  export const FrozenPattern =
    /the account-creation andon cord is pulled: account creation is frozen/

  /** Row limit for a singleton table read. */
  export const SingletonRowLimit = 1

  /** The account-creation cord's `clears` count before the scenario's first write. */
  export const BaselineClearsKey = outputKey<number>(
    "AccountCreationFreezeScenario.baselineClears",
    "account-creation cord clears before the scenario"
  )
}
