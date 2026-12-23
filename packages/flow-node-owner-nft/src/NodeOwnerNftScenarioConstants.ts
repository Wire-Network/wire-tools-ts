import { Constants, NodeOwnerTier, ProtocolTiming } from "@wireio/cluster-tool"

/**
 * Constants for the node-owner NFT flow. Account names, the wrong-key fixture,
 * tier bounds, and the hard-abort patterns carry over from the
 * previously-validated jest flow (tests/NodeOwnerNFT.test.ts, 2026-06): every
 * registration outcome keeps its original owner account so the `nodeownerreg`
 * audit reads stay per-owner, and every claim carries its own RANDOM depositor
 * EM key — a wallet `EthereumFundingTool.planCreateWallet` generates and
 * persists under the claim's durable handle, read back by handle wherever the
 * flow needs the depositor key again.
 */
export namespace NodeOwnerNftScenarioConstants {
  /** Consensus epoch duration (s) of every outpost chain. */
  export const EpochDurationSec = 60

  /** Producer nodes stood up by the bootstrap (from the validated flow run). */
  export const ProducerCount = 3
  /** Bootstrapped batch operators stood up by the bootstrap. */
  export const BatchOperatorCount = 3
  /** Bootstrapped underwriters stood up by the bootstrap. */
  export const UnderwriterCount = 0

  /** The dev K1 key each fixture owner account is created under (controls `owner@active`). */
  export const DEV_K1_PUBLIC_KEY = Constants.DEV_K1_PUBLIC_KEY

  /**
   * A second, distinct Wire K1 key (from `clio create key --k1`) — the
   * wrong-key claim names it while the account is NOT controlled by it.
   */
  export const OtherWireKey =
    "PUB_K1_84yPGCSNRdSTrdpYnfzWun477PzuKR4L4R8eYumxqLjoG8s2Jo"

  /** Happy-path owner — created under the dev key, registers CONFIRMED at tier 1. */
  export const HappyPathAccount = "nfta"
  /** Wrong-key owner — exists under the dev key; the claim carries {@link OtherWireKey}. */
  export const WrongKeyAccount = "nftb"
  /** 11-char name — valid charset, over the tier-1 2-6 char prefix budget. */
  export const NameInvalidAccount = "toolongname"
  /** Pre-existing account claimed using its matching public active key. */
  export const ExistingAccount = "ghost"
  /** Replay owner — registered CONFIRMED, then re-registered → DUPLICATE. */
  export const DuplicateAccount = "nftd"
  /** Hard-abort owner for the tier-out-of-[1,3] invariant. */
  export const InvalidTierAccount = "nfte"
  /** Hard-abort owner for the non-EM (K1) eth-key invariant. */
  export const NonEmKeyAccount = "nftf"
  /** Commit-path owner — claimed via `BAR.commitNode` on the outpost, registered through OPP. */
  export const CommitPathAccount = "nftg"
  /** Second node of the commit path's depositor, tier 3, under {@link OtherWireKey}. */
  export const SharedDepositorAccount = "sharednode"
  /** Further tier-3 nodes committed by the same depositor. */
  export const SharedTierThreeAccounts = ["sharedthird", "sharedlast"] as const
  /** Tier-2 nodes committed by the same depositor. */
  export const SharedTierTwoAccounts = ["sharedsecond", "sharedseat"] as const
  /** Second tier-1 node committed by the same depositor. */
  export const SharedTierOneAccount = "sharea"
  /** Existing account a tracked commitment names → rejected on BAR, then refunded. */
  export const RefundedCommitAccount = ExistingAccount
  /** Existing account a second tracked commitment names → rejected, its unit left in escrow. */
  export const UnrefundedCommitAccount = WrongKeyAccount

  /** Tier below the depot's [1,3] window → hard abort. */
  export const TierBelowMinimum = 0
  /** Tier above the depot's [1,3] window → hard abort. */
  export const TierAboveMaximum = 4
  /** Replay tier for the DUPLICATE case (differs from the first registration's tier 1). */
  export const DuplicateReplayTier = NodeOwnerTier.T2

  /** Depot abort message for a tier outside [1,3]. */
  export const InvalidTierAbortPattern = /Tier level must be between 1 and 3/
  /** Depot abort message for a non-EM eth key. */
  export const NonEmKeyAbortPattern = /EM \(secp256k1\) public key/

  /** Durable handle of the happy-path claim's depositor wallet. */
  export const HappyPathWalletName = "node-owner-happy-path"
  /** Durable handle of the wrong-key claim's depositor wallet. */
  export const WrongKeyWalletName = "node-owner-wrong-key"
  /** Durable handle of the name-invalid claim's depositor wallet. */
  export const NameInvalidWalletName = "node-owner-name-invalid"
  /** Durable handle of the existing-account claim's depositor wallet. */
  export const ExistingWalletName = "node-owner-existing"
  /** Durable handle of the duplicate owner's FIRST (confirmed) claim's depositor wallet. */
  export const DuplicateWalletName = "node-owner-duplicate"
  /** Durable handle of the duplicate owner's REPLAY claim's depositor wallet (a new key, like the original flow). */
  export const DuplicateReplayWalletName = "node-owner-duplicate-replay"
  /** Durable handle of the tier-below-minimum hard-abort probe's depositor wallet. */
  export const TierBelowMinimumWalletName = "node-owner-tier-below-minimum"
  /** Durable handle of the tier-above-maximum hard-abort probe's depositor wallet. */
  export const TierAboveMaximumWalletName = "node-owner-tier-above-maximum"
  /** Durable handle of the wallet linked to the wrong-key fixture before its claim (distinct from the claim's). */
  export const WrongKeyLinkedWalletName = "node-owner-wrong-key-linked"
  /** Durable handle of the wallet linked to the matching-key fixture before its claim (distinct from the claim's). */
  export const ExistingLinkedWalletName = "node-owner-existing-linked"

  /** ERC-1155 units minted from MockWireNodes (the contract charges `1 ether` per unit). */
  export const MintAmount = 1
  /** Tier-3 units the shared depositor mints: one per tier-3 commitment, refused ones included. */
  export const SharedTierThreeMintAmount = 5
  /** Tier-2 units the shared depositor mints: one per {@link SharedTierTwoAccounts} entry. */
  export const SharedTierTwoMintAmount = SharedTierTwoAccounts.length
  /** Tier-1 units the shared depositor mints for {@link SharedTierOneAccount}. */
  export const SharedTierOneMintAmount = 1
  /** Tier-3 units back with the depositor after the refund: every other one stays escrowed. */
  export const RefundedTierThreeBalance = 1n
  /** Expected `viewTotalSupply` delta after the mint. */
  export const ExpectedSupplyDelta = 1n
  /** Minimum `balanceOf(minter, tier)` after the mint. */
  export const MinimumMinterBalance = 1n

  /** Hard ceiling per write / verify step (finality waits + hard-abort push retries). */
  export const StepTimeoutMs = 120_000

  /**
   * Outpost-act → depot-verify deadline for the commit-path claim: the
   * NODE_OWNER_REG_V2 attestation rides the next outbound OPP envelope (one hop).
   */
  export const CommitPathDeadlineMs = ProtocolTiming.SingleHopBudgetMs
  /**
   * Outpost-act → depot → outpost deadline for a tracked commitment's result:
   * the claim's hop to the depot, then the result's hop back to BAR.
   */
  export const TrackedOutcomeDeadlineMs = ProtocolTiming.DoubleHopBudgetMs
  /** Poll gap while waiting for the commit-path depot rows. */
  export const CommitPathPollIntervalMs = 5_000
}
