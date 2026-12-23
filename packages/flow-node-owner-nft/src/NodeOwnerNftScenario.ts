import Assert from "node:assert"
import {
  contracts,
  getCompressedPublicKey,
  KeyType,
  PublicKey,
  SysioContracts
} from "@wireio/sdk-core"
import {
  BarNodeCommitStatus,
  ClusterBuildPhase,
  EthereumFundingTool,
  FlowScenario,
  matchesProtoEnum,
  NodeOwnerRegStatus,
  NodeOwnerTier,
  pollUntil,
  ProtocolTiming,
  Report,
  Steps,
  SyndicationUserSteps,
  verifyStep,
  WireNodeOwnerTool,
  type ClusterBuild,
  type ClusterBuildContext,
  type ClusterBuildOptions
} from "@wireio/cluster-tool"
import { NodeOwnerNftScenarioConstants as Constants } from "./NodeOwnerNftScenarioConstants.js"

const { SysioAuthexChainkind, SysioContractName, SysioRoaRejectReason } =
  SysioContracts
const { Actor } = Report
const {
  commit: CommitSteps,
  mint: MintSteps,
  registration: RegistrationSteps
} = Steps.nodeOwner

/** The owner's `nodeownerreg` audit row must be REJECTED with `reason` (reads). */
async function assertRejectedAudit(
  ctx: ClusterBuildContext,
  account: string,
  reason: SysioContracts.SysioRoaRejectReason
): Promise<void> {
  const audit = await WireNodeOwnerTool.readNodeOwnerReg(ctx.wire, account)
  Assert.strictEqual(
    Number(audit?.status),
    NodeOwnerRegStatus.Rejected,
    `audit status must be REJECTED for ${account}`
  )
  Assert.ok(
    matchesProtoEnum(audit?.reason, SysioRoaRejectReason, reason),
    `audit reason must be ${SysioRoaRejectReason[reason]} for ${account}, got ${audit?.reason}`
  )
}

/** Soft-fail verify — no `nodeowners` row for `account`, plus {@link assertRejectedAudit}. */
async function assertRejectedWithoutRow(
  ctx: ClusterBuildContext,
  account: string,
  reason: SysioContracts.SysioRoaRejectReason
): Promise<void> {
  Assert.ok(
    (await WireNodeOwnerTool.readNodeOwner(ctx.wire, account)) == null,
    `nodeowners row must be absent for ${account}`
  )
  await assertRejectedAudit(ctx, account, reason)
}

/** The depot must have refused the tier-3 commitment for the existing `account` with ACCOUNT_EXISTS. */
export async function assertRejectedCommitAudit(
  ctx: ClusterBuildContext,
  account: string
): Promise<void> {
  await assertRejectedAudit(ctx, account, SysioRoaRejectReason.NODE_OWNER_REJECT_REASON_ACCOUNT_EXISTS)
  const audit = await WireNodeOwnerTool.readNodeOwnerReg(ctx.wire, account)
  Assert.strictEqual(
    Number(audit?.tier),
    NodeOwnerTier.T3,
    `audit tier must be the commitment's tier 3 for ${account}`
  )
}

/** Compare Ethereum identities in compressed SEC1 form, regardless of RPC encoding. */
function compressedEthereumKey(value: string): string {
  const key = PublicKey.from(value)
  Assert.strictEqual(
    key.type,
    KeyType.EM,
    "AuthEx Ethereum link must contain an EM key"
  )
  return getCompressedPublicKey(key.data.hexString, KeyType.EM)
}

/** Verify that the original Ethereum identity survived and the rejected key was not linked. */
async function assertPreservedEthereumLink(
  ctx: ClusterBuildContext,
  account: string,
  linkedWalletName: string,
  rejectedWalletName: string
): Promise<void> {
  const linkedKey = RegistrationSteps.loadDepositorPublicKey(
      ctx,
      linkedWalletName
    ),
    rejectedKey = RegistrationSteps.loadDepositorPublicKey(
      ctx,
      rejectedWalletName
    ),
    links = await ctx.wire
      .getSysioContract(SysioContractName.authex)
      .tables.links.queryAll(),
    ethereumLinks = links
      .filter(row =>
        matchesProtoEnum(
          row.chain_kind,
          SysioAuthexChainkind,
          SysioAuthexChainkind.CHAIN_KIND_EVM
        )
      )
      .map(row => ({
        username: row.username,
        key: compressedEthereumKey(row.pub_key)
      }))
  Assert.deepStrictEqual(
    ethereumLinks.filter(row => row.username === account).map(row => row.key),
    [compressedEthereumKey(linkedKey)],
    `original Ethereum link must be preserved for ${account}`
  )
  const rejectedPoint = compressedEthereumKey(rejectedKey)
  Assert.ok(
    !ethereumLinks.some(row => row.key === rejectedPoint),
    `rejected depositor key must remain unlinked for ${account}`
  )
}

async function verifyExistingAccountRejected(
  ctx: ClusterBuildContext,
  account: string,
  linkedWalletName: string,
  rejectedWalletName: string
): Promise<void> {
  await assertRejectedWithoutRow(
    ctx,
    account,
    SysioRoaRejectReason.NODE_OWNER_REJECT_REASON_ACCOUNT_EXISTS
  )
  await assertPreservedEthereumLink(
    ctx,
    account,
    linkedWalletName,
    rejectedWalletName
  )
}

async function verifyDuplicateRejected(
  ctx: ClusterBuildContext
): Promise<void> {
  const account = Constants.DuplicateAccount,
    registration = await WireNodeOwnerTool.readNodeOwner(ctx.wire, account)
  await assertRejectedAudit(ctx, account, SysioRoaRejectReason.NODE_OWNER_REJECT_REASON_DUPLICATE)
  Assert.strictEqual(
    Number(registration?.tier),
    NodeOwnerTier.T1,
    `original Tier-1 membership must be preserved for ${account}`
  )
  await assertPreservedEthereumLink(
    ctx,
    account,
    Constants.DuplicateWalletName,
    Constants.DuplicateReplayWalletName
  )
}

/**
 * Hard-abort probe — the depot invariant must REVERT the `sysio.roa::nodeownreg`
 * transaction (no state change), so the typed action invoke is asserted to
 * reject with the chain's abort message. The claim's Wire key is always the dev
 * key (accepted claims create the account under it); the eth key is the probe's
 * variable (the probe's persisted depositor wallet's EM key for the tier
 * probes, a K1 key for the non-EM probe).
 */
async function assertNodeOwnerRegistrationAborts(
  ctx: ClusterBuildContext,
  ownerAccount: string,
  tier: number,
  ethereumPublicKey: string,
  abortPattern: RegExp
): Promise<void> {
  const registration: SysioContracts.SysioRoaNodeownregAction = {
    owner: ownerAccount,
    tier,
    eth_pub_key: ethereumPublicKey,
    wire_pub_key: Constants.DEV_K1_PUBLIC_KEY,
    eth_address: "00".repeat(20)
  }
  await Assert.rejects(
    ctx.wire
      .getSysioContract(SysioContractName.roa)
      .actions.nodeownreg.invoke(registration),
    abortPattern
  )
}

/** HappyPath verify — `nodeowners` row at tier 1 + CONFIRMED audit (reads). */
async function verifyHappyPathConfirmed(
  ctx: ClusterBuildContext
): Promise<void> {
  const registration = await WireNodeOwnerTool.readNodeOwner(
    ctx.wire,
    Constants.HappyPathAccount
  )
  Assert.ok(
    registration != null,
    `missing nodeowners row for ${Constants.HappyPathAccount}`
  )
  Assert.strictEqual(
    Number(registration.tier),
    NodeOwnerTier.T1,
    "registered tier must be T1"
  )
  const audit = await WireNodeOwnerTool.readNodeOwnerReg(
    ctx.wire,
    Constants.HappyPathAccount
  )
  Assert.strictEqual(
    Number(audit?.status),
    NodeOwnerRegStatus.Confirmed,
    "audit status must be CONFIRMED"
  )
}

/**
 * Commit-path verify — the `nodeowners` row lands via the REAL OPP hop
 * (`BAR.commitNode` → outbound envelope → depot dispatch → inline
 * `regnodev2`), then the audit reads CONFIRMED. The poll
 * budget is the single-hop envelope; the row appears as soon as the depot
 * processes the consensus envelope carrying the attestation. The Ethereum
 * outpost emits that envelope with its reply to the depot's next one, and the
 * poll adds no traffic: the claim's own message on the outpost is what makes
 * Ethereum due, once the relays report the outpost's backlog to the depot
 * (`sysio.msgch::reportqueue`).
 *
 * @param ctx - The build context.
 */
export async function verifyCommitPathConfirmed(
  ctx: ClusterBuildContext
): Promise<void> {
  await pollUntil(
    `nodeowners row for ${Constants.CommitPathAccount} via OPP`,
    async () =>
      (await WireNodeOwnerTool.readNodeOwner(
        ctx.wire,
        Constants.CommitPathAccount
      )) != null,
    Constants.CommitPathDeadlineMs,
    Constants.CommitPathPollIntervalMs
  )
  const registration = await WireNodeOwnerTool.readNodeOwner(
    ctx.wire,
    Constants.CommitPathAccount
  )
  Assert.strictEqual(
    Number(registration.tier),
    NodeOwnerTier.T1,
    "commit-path registered tier must be T1"
  )
  const audit = await WireNodeOwnerTool.readNodeOwnerReg(
    ctx.wire,
    Constants.CommitPathAccount
  )
  Assert.strictEqual(
    Number(audit?.status),
    NodeOwnerRegStatus.Confirmed,
    "commit-path audit status must be CONFIRMED"
  )
}

/** Verify body — BAR settles each tracked commitment by its own result, and the depositor's funding account stays the first. */
async function verifyTrackedOutcomes(ctx: ClusterBuildContext): Promise<void> {
  const bar = CommitSteps.resolveBar(ctx)
  const cases = [
    [Constants.CommitPathAccount, BarNodeCommitStatus.Accepted],
    [Constants.SharedDepositorAccount, BarNodeCommitStatus.Accepted],
    [Constants.SharedTierOneAccount, BarNodeCommitStatus.Accepted],
    ...Constants.SharedTierTwoAccounts.map(
      account => [account, BarNodeCommitStatus.Accepted] as const
    ),
    [Constants.RefundedCommitAccount, BarNodeCommitStatus.Rejected],
    [Constants.UnrefundedCommitAccount, BarNodeCommitStatus.Rejected],
    ...Constants.SharedTierThreeAccounts.map(
      account => [account, BarNodeCommitStatus.Accepted] as const
    )
  ] as const
  await pollUntil(
    "Ethereum records a terminal result for each node commitment",
    async () =>
      (
        await Promise.all(
          cases.map(async ([account, status]) => {
            const commit = await bar.nodeCommits(
              ctx.outputs.assert(CommitSteps.commitIdKey(account))
            )
            return Number(commit.status) === status
          })
        )
      ).every(Boolean),
    Constants.TrackedOutcomeDeadlineMs,
    Constants.CommitPathPollIntervalMs
  )
  const second = await WireNodeOwnerTool.readNodeOwner(ctx.wire, Constants.SharedDepositorAccount)
  Assert.strictEqual(Number(second?.tier), NodeOwnerTier.T3)
  Assert.ok(!(await WireNodeOwnerTool.readNodeOwner(ctx.wire, Constants.RefundedCommitAccount)))
  Assert.ok(!(await WireNodeOwnerTool.readNodeOwner(ctx.wire, Constants.UnrefundedCommitAccount)))
  // The direct claims for these two accounts were tier 1, so a tier-3 audit row is the commitment's own.
  await assertRejectedCommitAudit(ctx, Constants.RefundedCommitAccount)
  await assertRejectedCommitAudit(ctx, Constants.UnrefundedCommitAccount)
  const auth = new contracts.sysio.authex.AuthexClient({ client: ctx.wire.api })
  const address = ctx.ethereum.wallet.address
  Assert.strictEqual(
    await auth.getEthereumFundingAccount(address),
    Constants.CommitPathAccount
  )
  const linked = (await auth.getLinksByEthereumAddress(address)).map(
    row => row.username
  )
  const expected = [
    Constants.CommitPathAccount,
    Constants.SharedDepositorAccount,
    Constants.SharedTierOneAccount,
    ...Constants.SharedTierTwoAccounts,
    ...Constants.SharedTierThreeAccounts
  ]
  Assert.deepStrictEqual(linked.sort(), expected.sort())
  Assert.strictEqual(
    Number(
      (await WireNodeOwnerTool.readNodeOwner(ctx.wire, Constants.SharedTierOneAccount))
        ?.tier
    ),
    NodeOwnerTier.T1
  )
  for (const account of Constants.SharedTierTwoAccounts) {
    Assert.strictEqual(
      Number((await WireNodeOwnerTool.readNodeOwner(ctx.wire, account))?.tier),
      NodeOwnerTier.T2
    )
  }
  for (const account of [
    Constants.CommitPathAccount,
    Constants.SharedTierOneAccount,
    ...Constants.SharedTierTwoAccounts,
    ...Constants.SharedTierThreeAccounts
  ]) {
    const data = await ctx.wire.api.v1.chain.get_account(account)
    const permission = data.permissions.find(
      row => row.perm_name.toString() === "active"
    )
    Assert.deepStrictEqual(
      permission?.required_auth.keys.map(row => row.key.toString()),
      [PublicKey.from(Constants.DEV_K1_PUBLIC_KEY).toString()]
    )
  }
}

/** Verify body — only the refunded commitment's unit is back with the depositor. */
async function verifyTrackedRefund(ctx: ClusterBuildContext): Promise<void> {
  const bar = CommitSteps.resolveBar(ctx)
  const commit = await bar.nodeCommits(
    ctx.outputs.assert(CommitSteps.commitIdKey(Constants.RefundedCommitAccount))
  )
  Assert.strictEqual(Number(commit.status), BarNodeCommitStatus.Refunded)
  Assert.strictEqual(
    Number(
      (
        await bar.nodeCommits(
          ctx.outputs.assert(CommitSteps.commitIdKey(Constants.UnrefundedCommitAccount))
        )
      ).status
    ),
    BarNodeCommitStatus.Rejected
  )
  const tokens = MintSteps.resolveMockWireNodes(ctx)
  Assert.strictEqual(
    await tokens.balanceOf(ctx.ethereum.wallet.address, NodeOwnerTier.T3),
    Constants.RefundedTierThreeBalance
  )
}

/** Mint snapshot — record the pre-mint tier-1 `viewTotalSupply` into `ctx.outputs` (a read checkpoint). */
async function snapshotTotalSupplyBefore(
  ctx: ClusterBuildContext
): Promise<void> {
  const contract = MintSteps.resolveMockWireNodes(ctx)
  ctx.outputs.set(
    MintSteps.TotalSupplyBeforeKey,
    await contract.viewTotalSupply(NodeOwnerTier.T1)
  )
}

/** Mint verify — `viewTotalSupply` bumped by exactly the mint; the minter holds ≥ 1 (reads). */
async function verifyMintSupplyAndBalance(
  ctx: ClusterBuildContext
): Promise<void> {
  const contract = MintSteps.resolveMockWireNodes(ctx),
    totalSupplyBefore = ctx.outputs.assert(MintSteps.TotalSupplyBeforeKey),
    totalSupplyAfter = await contract.viewTotalSupply(NodeOwnerTier.T1)
  Assert.strictEqual(
    totalSupplyAfter - totalSupplyBefore,
    Constants.ExpectedSupplyDelta,
    "totalSupply must bump by the minted amount"
  )
  const minterBalance = await contract.balanceOf(
    ctx.ethereum.wallet.address,
    NodeOwnerTier.T1
  )
  Assert.ok(
    minterBalance >= Constants.MinimumMinterBalance,
    `minter balance must be >= ${Constants.MinimumMinterBalance}`
  )
}

/**
 * Node owner NFT registration (create-in-flow) — ERC-1155 mint observation +
 * the `sysio.roa::nodeownreg` registration, driven directly for each outcome,
 * then BAR's tracked commitments over OPP:
 *
 * 1. **HappyPath** — create + register → `nodeowners` row + CONFIRMED audit.
 * 2. **WrongKey** — existing account, different Wire key → REJECTED/ACCOUNT_EXISTS.
 * 3. **NameInvalid** — tier-1 name over the 2-6 char prefix budget → REJECTED/NAME_INVALID.
 * 4. **ExistingAccount** — matching public active key still rejects → REJECTED/ACCOUNT_EXISTS.
 * 5. **Duplicate** — replay for a confirmed owner → REJECTED/DUPLICATE.
 * 6. **HardAborts** — tier 0 / tier 4 and a non-EM (K1) eth key REVERT the tx
 *    (depot/system invariants — asserted via `Assert.rejects`, not scenario failures).
 * 7. **MockNodesMint** — MockWireNodes accepts a tier-1 mint at 1 ether; the
 *    `TransferSingle`-observed supply bumps and the minter's balance reflects it.
 * 8. **CommitNodePath** — the PRODUCTION path end-to-end: mint, approve BAR
 *    as ERC-1155 operator, then `BAR.commitNode` escrows the unit in BAR and
 *    emits the full NodeOwnerRegistration via OPP; the depot dispatches it
 *    and the `nodeowners` row + CONFIRMED audit land on WIRE. The same
 *    depositor commits further nodes in every tier and two claims for existing
 *    accounts; BAR settles each by its own depot result, and only the refused
 *    claim that is refunded returns its unit.
 *
 * Claim-payload problems (2-5) soft-fail into a `nodeownerreg` audit row rather
 * than throwing (trust-OPP); only the depot/system invariants (6) hard-abort.
 */
export class NodeOwnerNftScenario extends FlowScenario {
  readonly name = "flow-node-owner-nft"
  readonly description =
    "ERC-1155 mint + sysio.roa create-in-flow node-owner registration: CONFIRMED happy path, per-reason soft-fail audits, depot hard-aborts"

  override readonly defaults: ClusterBuildOptions = {
    syndicationChallengeWindowSec: ProtocolTiming.SyndicationChallengeWindowSec,
    epochDurationSec: Constants.EpochDurationSec,
    producerCount: Constants.ProducerCount,
    batchOperatorCount: Constants.BatchOperatorCount,
    underwriterCount: Constants.UnderwriterCount
  }

  plan(cluster: ClusterBuild): void {
    const stepOptions = { timeoutMs: Constants.StepTimeoutMs }

    // ── 1. Happy path — create with the holder's key, register, CONFIRMED ──
    ClusterBuildPhase.create(
      cluster,
      "HappyPath",
      "Create + register a tier-1 owner → nodeowners row + CONFIRMED audit"
    ).push(
      EthereumFundingTool.planCreateWallet(
        Actor.User,
        "create-happy-owner-wallet",
        `generate ${Constants.HappyPathAccount}'s depositor wallet`,
        stepOptions,
        Constants.HappyPathWalletName,
        "node-owner NFT — happy-path depositor wallet"
      ),
      RegistrationSteps.planRegisterNodeOwner(
        Actor.User,
        "register-happy-owner",
        `register ${Constants.HappyPathAccount} at tier 1`,
        stepOptions,
        Constants.HappyPathAccount,
        NodeOwnerTier.T1,
        Constants.HappyPathWalletName,
        Constants.DEV_K1_PUBLIC_KEY
      ),
      verifyStep(
        Actor.Sysio,
        "confirmed-happy-owner",
        "nodeowners row exists at tier 1; audit status CONFIRMED",
        verifyHappyPathConfirmed,
        stepOptions
      )
    )

    // ── 2. Existing account controlled by a different key → soft-fail ──
    ClusterBuildPhase.create(
      cluster,
      "WrongKey",
      "Claim for an existing account controlled by a different key → REJECTED/ACCOUNT_EXISTS"
    ).push(
      RegistrationSteps.planCreateNamedUser(
        Actor.User,
        "create-wrong-key-owner",
        `create ${Constants.WrongKeyAccount} under the dev key`,
        stepOptions,
        Constants.WrongKeyAccount,
        Constants.DEV_K1_PUBLIC_KEY,
        NodeOwnerTier.T1
      ),
      EthereumFundingTool.planCreateWallet(
        Actor.User,
        "create-wrong-key-linked-wallet",
        `generate the wallet ${Constants.WrongKeyAccount} links before the claim`,
        stepOptions,
        Constants.WrongKeyLinkedWalletName,
        "node-owner NFT — wrong-key fixture's existing Ethereum link wallet"
      ),
      SyndicationUserSteps.planLinkEthereumKey(
        Actor.User,
        "link-wrong-key-owner",
        `record ${Constants.WrongKeyAccount}'s existing Ethereum link`,
        stepOptions,
        Constants.WrongKeyAccount,
        Constants.WrongKeyLinkedWalletName
      ),
      EthereumFundingTool.planCreateWallet(
        Actor.User,
        "create-wrong-key-owner-wallet",
        `generate ${Constants.WrongKeyAccount}'s depositor wallet`,
        stepOptions,
        Constants.WrongKeyWalletName,
        "node-owner NFT — wrong-key depositor wallet"
      ),
      RegistrationSteps.planRegisterNodeOwner(
        Actor.User,
        "register-wrong-key-owner",
        `claim ${Constants.WrongKeyAccount} with a Wire key it is NOT controlled by`,
        stepOptions,
        Constants.WrongKeyAccount,
        NodeOwnerTier.T1,
        Constants.WrongKeyWalletName,
        Constants.OtherWireKey
      ),
      verifyStep(
        Actor.Sysio,
        "rejected-wrong-key-owner",
        "no nodeowners row; audit REJECTED/ACCOUNT_EXISTS; original Ethereum link preserved",
        ctx =>
          verifyExistingAccountRejected(
            ctx,
            Constants.WrongKeyAccount,
            Constants.WrongKeyLinkedWalletName,
            Constants.WrongKeyWalletName
          ),
        stepOptions
      )
    )

    // ── 3. Name invalid for tier (tier-1 names are a 2-6 char prefix) → soft-fail ──
    ClusterBuildPhase.create(
      cluster,
      "NameInvalid",
      "Tier-1 name over the 2-6 char prefix budget → REJECTED/NAME_INVALID"
    ).push(
      EthereumFundingTool.planCreateWallet(
        Actor.User,
        "create-name-invalid-owner-wallet",
        `generate the ${Constants.NameInvalidAccount} claim's depositor wallet`,
        stepOptions,
        Constants.NameInvalidWalletName,
        "node-owner NFT — name-invalid depositor wallet"
      ),
      RegistrationSteps.planRegisterNodeOwner(
        Actor.User,
        "register-name-invalid-owner",
        `claim the 11-char name ${Constants.NameInvalidAccount} at tier 1`,
        stepOptions,
        Constants.NameInvalidAccount,
        NodeOwnerTier.T1,
        Constants.NameInvalidWalletName,
        Constants.DEV_K1_PUBLIC_KEY
      ),
      verifyStep(
        Actor.Sysio,
        "rejected-name-invalid-owner",
        "no nodeowners row; audit REJECTED/NAME_INVALID",
        ctx =>
          assertRejectedWithoutRow(
            ctx,
            Constants.NameInvalidAccount,
            SysioRoaRejectReason.NODE_OWNER_REJECT_REASON_NAME_INVALID
          ),
        stepOptions
      )
    )

    // ── 4. Copying an existing account's public key does not authorize a claim ──
    ClusterBuildPhase.create(
      cluster,
      "ExistingAccount",
      "Existing account with matching public key → REJECTED/ACCOUNT_EXISTS"
    ).push(
      RegistrationSteps.planCreateNamedUser(
        Actor.User,
        "create-existing-owner",
        `create ${Constants.ExistingAccount} before the claim`,
        stepOptions,
        Constants.ExistingAccount,
        Constants.DEV_K1_PUBLIC_KEY,
        NodeOwnerTier.T1
      ),
      EthereumFundingTool.planCreateWallet(
        Actor.User,
        "create-existing-linked-wallet",
        `generate the wallet ${Constants.ExistingAccount} links before the claim`,
        stepOptions,
        Constants.ExistingLinkedWalletName,
        "node-owner NFT — existing-account fixture's existing Ethereum link wallet"
      ),
      SyndicationUserSteps.planLinkEthereumKey(
        Actor.User,
        "link-existing-owner",
        `record ${Constants.ExistingAccount}'s existing Ethereum link`,
        stepOptions,
        Constants.ExistingAccount,
        Constants.ExistingLinkedWalletName
      ),
      EthereumFundingTool.planCreateWallet(
        Actor.User,
        "create-existing-owner-wallet",
        `generate the ${Constants.ExistingAccount} claim's depositor wallet`,
        stepOptions,
        Constants.ExistingWalletName,
        "node-owner NFT — existing-account depositor wallet"
      ),
      RegistrationSteps.planRegisterNodeOwner(
        Actor.User,
        "reject-existing-owner",
        `claim ${Constants.ExistingAccount} with its public active key`,
        stepOptions,
        Constants.ExistingAccount,
        NodeOwnerTier.T1,
        Constants.ExistingWalletName,
        Constants.DEV_K1_PUBLIC_KEY
      ),
      verifyStep(
        Actor.Sysio,
        "rejected-existing-owner",
        "no nodeowners row; audit REJECTED/ACCOUNT_EXISTS; original Ethereum link preserved",
        ctx =>
          verifyExistingAccountRejected(
            ctx,
            Constants.ExistingAccount,
            Constants.ExistingLinkedWalletName,
            Constants.ExistingWalletName
          ),
        stepOptions
      )
    )

    // ── 5. Replay for a confirmed owner → soft-fail DUPLICATE ──
    ClusterBuildPhase.create(
      cluster,
      "Duplicate",
      "A second registration for the same owner → REJECTED/DUPLICATE"
    ).push(
      EthereumFundingTool.planCreateWallet(
        Actor.User,
        "create-duplicate-owner-wallet",
        `generate ${Constants.DuplicateAccount}'s first depositor wallet`,
        stepOptions,
        Constants.DuplicateWalletName,
        "node-owner NFT — duplicate owner's first depositor wallet"
      ),
      RegistrationSteps.planRegisterNodeOwner(
        Actor.User,
        "register-duplicate-first",
        `register ${Constants.DuplicateAccount} at tier 1 (confirms)`,
        stepOptions,
        Constants.DuplicateAccount,
        NodeOwnerTier.T1,
        Constants.DuplicateWalletName,
        Constants.DEV_K1_PUBLIC_KEY
      ),
      EthereumFundingTool.planCreateWallet(
        Actor.User,
        "create-duplicate-replay-wallet",
        `generate ${Constants.DuplicateAccount}'s replay depositor wallet`,
        stepOptions,
        Constants.DuplicateReplayWalletName,
        "node-owner NFT — duplicate owner's replay depositor wallet"
      ),
      RegistrationSteps.planRegisterNodeOwner(
        Actor.User,
        "register-duplicate-replay",
        `replay ${Constants.DuplicateAccount} at tier 2 with a new eth key`,
        stepOptions,
        Constants.DuplicateAccount,
        Constants.DuplicateReplayTier,
        Constants.DuplicateReplayWalletName,
        Constants.DEV_K1_PUBLIC_KEY
      ),
      verifyStep(
        Actor.Sysio,
        "rejected-duplicate-owner",
        "audit REJECTED/DUPLICATE; original Tier-1 membership and Ethereum link preserved",
        verifyDuplicateRejected,
        stepOptions
      )
    )

    // ── 6. Depot/system invariants → hard abort (the tx REVERTS) ──
    ClusterBuildPhase.create(
      cluster,
      "HardAborts",
      "Tier out of [1,3] and a non-EM eth key REVERT the registration tx"
    ).push(
      EthereumFundingTool.planCreateWallet(
        Actor.User,
        "create-tier-below-minimum-wallet",
        `generate the tier ${Constants.TierBelowMinimum} probe's depositor wallet`,
        stepOptions,
        Constants.TierBelowMinimumWalletName,
        "node-owner NFT — tier-below-minimum probe depositor wallet"
      ),
      verifyStep(
        Actor.Sysio,
        "hard-abort-tier-below-minimum",
        `tier ${Constants.TierBelowMinimum} registration reverts`,
        ctx =>
          assertNodeOwnerRegistrationAborts(
            ctx,
            Constants.InvalidTierAccount,
            Constants.TierBelowMinimum,
            RegistrationSteps.loadDepositorPublicKey(
              ctx,
              Constants.TierBelowMinimumWalletName
            ),
            Constants.InvalidTierAbortPattern
          ),
        stepOptions
      ),
      EthereumFundingTool.planCreateWallet(
        Actor.User,
        "create-tier-above-maximum-wallet",
        `generate the tier ${Constants.TierAboveMaximum} probe's depositor wallet`,
        stepOptions,
        Constants.TierAboveMaximumWalletName,
        "node-owner NFT — tier-above-maximum probe depositor wallet"
      ),
      verifyStep(
        Actor.Sysio,
        "hard-abort-tier-above-maximum",
        `tier ${Constants.TierAboveMaximum} registration reverts`,
        ctx =>
          assertNodeOwnerRegistrationAborts(
            ctx,
            Constants.InvalidTierAccount,
            Constants.TierAboveMaximum,
            RegistrationSteps.loadDepositorPublicKey(
              ctx,
              Constants.TierAboveMaximumWalletName
            ),
            Constants.InvalidTierAbortPattern
          ),
        stepOptions
      ),
      verifyStep(
        Actor.Sysio,
        "hard-abort-non-em-key",
        "a K1 key where an EM (secp256k1) key is required reverts",
        ctx =>
          assertNodeOwnerRegistrationAborts(
            ctx,
            Constants.NonEmKeyAccount,
            NodeOwnerTier.T1,
            Constants.DEV_K1_PUBLIC_KEY,
            Constants.NonEmKeyAbortPattern
          ),
        stepOptions
      )
    )

    // ── 7. MockWireNodes sanity — the ERC-1155 surface the production flow observes ──
    ClusterBuildPhase.create(
      cluster,
      "MockNodesMint",
      "MockWireNodes accepts a tier-1 mint at 1 ether; totalSupply bumps"
    ).push(
      verifyStep(
        Actor.EthereumOutpost,
        "snapshot-total-supply",
        "record the tier-1 totalSupply before the mint",
        snapshotTotalSupplyBefore,
        stepOptions
      ),
      MintSteps.planMint(
        Actor.User,
        "mint-tier-one",
        `mint ${Constants.MintAmount} tier-1 NFT at 1 ether`,
        stepOptions,
        NodeOwnerTier.T1,
        Constants.MintAmount
      ),
      verifyStep(
        Actor.EthereumOutpost,
        "supply-and-balance",
        "totalSupply bumped by the mint; minter balance reflects it",
        verifyMintSupplyAndBalance,
        stepOptions
      )
    )

    // ── 8. The PRODUCTION path — BAR.commitNode → OPP → depot dispatch ──
    ClusterBuildPhase.create(
      cluster,
      "CommitNodePath",
      "A shared wallet registers distinct nodes and refunds only the rejected commitment"
    ).push(
      MintSteps.planMint(
        Actor.User,
        "mint-commit-path",
        `mint ${Constants.MintAmount} tier-1 NFT for the commit-path claim`,
        stepOptions,
        NodeOwnerTier.T1,
        Constants.MintAmount
      ),
      CommitSteps.planApproveEscrow(
        Actor.User,
        "approve-escrow",
        "approve BAR as ERC-1155 operator so commitNode can escrow the committed unit",
        stepOptions
      ),
      CommitSteps.planCommitNode(
        Actor.User,
        "commit-node",
        `commit the tier-1 node via BAR.commitNode, claiming ${Constants.CommitPathAccount}`,
        stepOptions,
        NodeOwnerTier.T1,
        Constants.CommitPathAccount,
        Constants.DEV_K1_PUBLIC_KEY
      ),
      MintSteps.planMint(
        Actor.User,
        "mint-shared-tier-three",
        "Mint five Tier 3 NFTs",
        stepOptions,
        NodeOwnerTier.T3,
        Constants.SharedTierThreeMintAmount
      ),
      CommitSteps.planCommitNode(
        Actor.User,
        "commit-shared-tier-three",
        "Register a second node with the same Ethereum depositor",
        stepOptions,
        NodeOwnerTier.T3,
        Constants.SharedDepositorAccount,
        Constants.OtherWireKey
      ),
      CommitSteps.planCommitNode(
        Actor.User,
        "commit-existing-wire-account",
        "Submit a separate commitment naming an existing WIRE account",
        stepOptions,
        NodeOwnerTier.T3,
        Constants.RefundedCommitAccount,
        Constants.DEV_K1_PUBLIC_KEY
      ),
      ...Constants.SharedTierThreeAccounts.map((account, index) =>
        CommitSteps.planCommitNode(
          Actor.User,
          `commit-more-tier-three-${index + 1}`,
          "Register another Tier 3 node from the same depositor",
          stepOptions,
          NodeOwnerTier.T3,
          account,
          Constants.DEV_K1_PUBLIC_KEY
        )
      ),
      CommitSteps.planCommitNode(
        Actor.User,
        "commit-second-existing-wire-account",
        "Reject another commitment naming an existing WIRE account",
        stepOptions,
        NodeOwnerTier.T3,
        Constants.UnrefundedCommitAccount,
        Constants.DEV_K1_PUBLIC_KEY
      ),
      MintSteps.planMint(
        Actor.User,
        "mint-shared-tier-one",
        "Mint one more Tier 1 NFT",
        stepOptions,
        NodeOwnerTier.T1,
        Constants.SharedTierOneMintAmount
      ),
      CommitSteps.planCommitNode(
        Actor.User,
        "commit-shared-tier-one",
        "Register another Tier 1 node from the same depositor",
        stepOptions,
        NodeOwnerTier.T1,
        Constants.SharedTierOneAccount,
        Constants.DEV_K1_PUBLIC_KEY
      ),
      MintSteps.planMint(
        Actor.User,
        "mint-shared-tier-two",
        "Mint two Tier 2 NFTs",
        stepOptions,
        NodeOwnerTier.T2,
        Constants.SharedTierTwoMintAmount
      ),
      ...Constants.SharedTierTwoAccounts.map((account, index) =>
        CommitSteps.planCommitNode(
          Actor.User,
          `commit-shared-tier-two-${index + 1}`,
          "Register a Tier 2 node from the same depositor",
          stepOptions,
          NodeOwnerTier.T2,
          account,
          Constants.DEV_K1_PUBLIC_KEY
        )
      ),
      verifyStep(
        Actor.Sysio,
        "confirmed-commit-path",
        "nodeowners row lands via the OPP hop; audit status CONFIRMED",
        verifyCommitPathConfirmed,
        {
          timeoutMs:
            Constants.CommitPathDeadlineMs + ProtocolTiming.PollDeadlineBufferMs
        }
      ),
      verifyStep(
        Actor.EthereumOutpost,
        "tracked-outcomes",
        "Each accepted commit and the rejected commit settle on BAR, with one funding account",
        verifyTrackedOutcomes,
        {
          timeoutMs:
            Constants.TrackedOutcomeDeadlineMs +
            ProtocolTiming.PollDeadlineBufferMs
        }
      ),
      CommitSteps.planRefundTrackedCommit(
        Actor.User,
        "refund-rejected-commit",
        `Refund the rejected commitment for ${Constants.RefundedCommitAccount}`,
        stepOptions,
        Constants.RefundedCommitAccount
      ),
      verifyStep(
        Actor.EthereumOutpost,
        "tracked-refund",
        "Only the rejected NFT returns to the depositor",
        verifyTrackedRefund,
        stepOptions
      )
    )
  }
}
