import Assert from "node:assert"
import { outputKey, type OutputKey } from "../../OutputStore.js"
import { resolveLatestNonce } from "../../../utils/ethereumUtils.js"
import { Report } from "../../../report/Report.js"
import {
  approveNodeEscrow,
  BarEvent,
  commitNode,
  loadBar,
  NodeOwnerTier,
  type BarContract
} from "../../../tools/ethereum/EthereumNodeOwnerNftTool.js"
import { wireKeyFromPublicKey } from "../../../utils/keyPairUtils.js"
import { ClusterBuildContext } from "../../ClusterBuildContext.js"
import {
  ClusterBuildStep,
  type ClusterBuildStepOptions
} from "../../ClusterBuildStep.js"
import { OperatorDaemonArtifactsKey } from "../../outputs/OperatorDaemonArtifacts.js"
import type { StepInput } from "../../StepRunner.js"
import { NodeOwnerMintSteps as MintSteps } from "./NodeOwnerMintSteps.js"

/**
 * Step factory + companions for the PRODUCTION node-owner claim path —
 * `BAR.commitNode` on the Ethereum outpost. The {@link planCommitNode} write
 * queues the full `NodeOwnerRegistration` NODE_OWNER_REG_V2 attestation, which
 * rides the next outbound OPP envelope to the depot, where
 * `sysio.msgch::dispatch_node_owner_reg` inline-sends `sysio.roa::regnodev2`:
 * the registration {@link NodeOwnerRegistrationSteps} push by hand as
 * `nodeownreg`, plus a result sent back to BAR for the commitment. The committer is the run's deployer wallet (`ctx.ethereum.wallet`,
 * the random wallet the bootstrap persisted and funded): it holds the minted
 * tier token, and its uncompressed secp256k1 key is the claim's depositor key
 * (recorded as the account's `sysio.authex` ETH link).
 *
 * The commit ESCROWS the committed unit in BAR (claims draw from BAR's
 * canonical WireNodes contract, wired by deployLocal), so the committer
 * must first approve BAR as an ERC-1155 operator — the
 * {@link planApproveEscrow} write, one step before the commit.
 *
 * The bootstrap turns on tracked node commits, so each commitment has its own
 * id ({@link commitIdKey}) and its own depot result; a refused one is returned
 * by {@link planRefundTrackedCommit}.
 */
export namespace NodeOwnerCommitSteps {
  /**
   * Resolve `BAR` from the run's deploy artifacts (`outpost-addrs.json` + the
   * hardhat artifact), bound to the run's deployer wallet — the committer. A
   * pure artifact load: used inside the {@link planCommitNode} runner.
   *
   * @param ctx - The build context (ethereum path + anvil client).
   * @returns The signer-bound contract surface.
   */
  export function resolveBar<C extends ClusterBuildContext>(
    ctx: C
  ): BarContract {
    return loadBar(
      ctx.config.ethereumPath,
      ctx.outputs.assert(OperatorDaemonArtifactsKey).ethereumAddresses,
      ctx.ethereum.wallet.signer
    )
  }

  /**
   * The output holding the BAR commitment id {@link runCommitNode} recorded for
   * a claim — what `BAR.nodeCommits` and {@link planRefundTrackedCommit} name
   * the commitment by.
   *
   * @param wireAccountName - The Wire account the claim registers.
   * @returns The typed cross-step handle.
   */
  export function commitIdKey(wireAccountName: string): OutputKey<string> {
    return outputKey<string>(
      `bar-commit-${wireAccountName}`,
      `BAR commitment ID for ${wireAccountName}`
    )
  }

  /** Input for {@link planApproveEscrow} — one `setApprovalForAll` write. */
  export interface ApproveEscrowInput extends StepInput {
    readonly kind: "NodeOwnerCommitSteps.ApproveEscrowInput"
  }

  /**
   * A single `MockWireNodes.setApprovalForAll(BAR, true)` write — the
   * one-time ERC-1155 operator approval `commitNode`'s escrow pull needs.
   * Idempotent; plan it once before the first {@link planCommitNode}.
   *
   * @param actor - The narrative subject (the committing user).
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Per-step tuning.
   * @returns The definition step.
   */
  export function planApproveEscrow<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions
  ): ClusterBuildStep<C, ApproveEscrowInput> {
    return ClusterBuildStep.create<C, ApproveEscrowInput>(
      actor,
      name,
      description,
      options,
      { kind: "NodeOwnerCommitSteps.ApproveEscrowInput" },
      runApproveEscrow
    )
  }

  /**
   * Named runner — ONE `setApprovalForAll` write approving BAR on
   * MockWireNodes, both resolved from the run's deploy artifacts and bound
   * to the committer wallet.
   */
  export async function runApproveEscrow<C extends ClusterBuildContext>(
    ctx: C,
    _input: ApproveEscrowInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const receipt = await approveNodeEscrow(
      MintSteps.resolveMockWireNodes(ctx),
      await resolveBar(ctx).getAddress()
    )
    Assert.strictEqual(
      receipt.status,
      1,
      "MockWireNodes.setApprovalForAll: receipt status must be 1"
    )
  }

  /** Input for {@link planCommitNode} — one `BAR.commitNode` write. */
  export interface CommitNodeInput extends StepInput {
    readonly kind: "NodeOwnerCommitSteps.CommitNodeInput"
    /** The claimed tier — WireNodes token ids ARE the tiers, so also the ERC-1155 id committed. */
    readonly tier: NodeOwnerTier
    /** The Wire account the claim registers (created in-flow by the depot when absent). */
    readonly wireAccountName: string
    /** The account's claimed owner/active Wire key (`PUB_*` string form, for the Report). */
    readonly wirePublicKey: string
  }

  /**
   * A single `BAR.commitNode` write — the production claim entry point,
   * emitting the full `NodeOwnerRegistration` attestation via OPP and
   * escrowing the committed unit in BAR. The committer (the run's deployer
   * wallet) must already hold ≥ 1 unit of the tier's token (see
   * {@link MintSteps.planMint}) and have approved BAR as an ERC-1155
   * operator (see {@link planApproveEscrow}).
   *
   * @param actor - The narrative subject (the committing user).
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Per-step tuning.
   * @param tier - The claimed tier (= the ERC-1155 id committed).
   * @param wireAccountName - The Wire account the claim registers.
   * @param wirePublicKey - The account's claimed owner/active Wire key (`PUB_*`).
   * @returns The definition step.
   */
  export function planCommitNode<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    tier: NodeOwnerTier,
    wireAccountName: string,
    wirePublicKey: string
  ): ClusterBuildStep<C, CommitNodeInput> {
    return ClusterBuildStep.create<C, CommitNodeInput>(
      actor,
      name,
      description,
      options,
      {
        kind: "NodeOwnerCommitSteps.CommitNodeInput",
        tier,
        wireAccountName,
        wirePublicKey
      },
      runCommitNode
    )
  }

  /**
   * Named runner — ONE `BAR.commitNode` write. Resolves BAR from the deploy
   * artifacts (the WireNodes contract claims draw from is BAR's own
   * canonical config), converts the claimed Wire key to its proto
   * `WireKey`, and supplies the committer wallet's uncompressed secp256k1
   * public key as the depositor key. Records the commitment id BAR assigned
   * under {@link commitIdKey}.
   *
   * @throws If BAR reports no tracked commitment for the claim.
   */
  export async function runCommitNode<C extends ClusterBuildContext>(
    ctx: C,
    input: CommitNodeInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const bar = resolveBar(ctx),
      depositorPublicKey = ctx.ethereum.wallet.signer.signingKey.publicKey
    const receipt = await commitNode(
      bar,
      input.tier,
      input.wireAccountName,
      wireKeyFromPublicKey(input.wirePublicKey),
      depositorPublicKey
    )
    Assert.strictEqual(
      receipt.status,
      1,
      "BAR.commitNode: receipt status must be 1"
    )
    const barAddress = (await bar.getAddress()).toLowerCase(),
      tracked = receipt.logs
        .filter(log => log.address.toLowerCase() === barAddress)
        .map(log => bar.interface.parseLog(log))
        .find(event => event?.name === BarEvent.NodeCommitTracked)
    Assert.ok(
      tracked,
      `BAR.commitNode: no ${BarEvent.NodeCommitTracked} event for ${input.wireAccountName} — the bootstrap turns on tracked node commits`
    )
    Assert.strictEqual(tracked.args.wireAccount, input.wireAccountName)
    ctx.outputs.set(
      commitIdKey(input.wireAccountName),
      String(tracked.args.commitId)
    )
  }

  /** Input for {@link planRefundTrackedCommit} — one `BAR.refundNodeCommit` write. */
  export interface RefundTrackedCommitInput extends StepInput {
    readonly kind: "NodeOwnerCommitSteps.RefundTrackedCommitInput"
    /** The Wire account the refused claim named; its id is read from {@link commitIdKey}. */
    readonly wireAccountName: string
  }

  /**
   * A single `BAR.refundNodeCommit` write — returns the escrowed unit of a
   * commitment the depot refused to its depositor. The commitment must already
   * be `BarNodeCommitStatus.Rejected` on BAR.
   *
   * @param actor - The narrative subject (the depositor).
   * @param name - Step name (report row).
   * @param description - One-line description.
   * @param options - Per-step tuning.
   * @param wireAccountName - The Wire account the refused claim named.
   * @returns The definition step.
   */
  export function planRefundTrackedCommit<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    actor: Report.Actor,
    name: string,
    description: string,
    options: ClusterBuildStepOptions,
    wireAccountName: string
  ): ClusterBuildStep<C, RefundTrackedCommitInput> {
    return ClusterBuildStep.create<C, RefundTrackedCommitInput>(
      actor,
      name,
      description,
      options,
      { kind: "NodeOwnerCommitSteps.RefundTrackedCommitInput", wireAccountName },
      runRefundTrackedCommit
    )
  }

  /** Named runner — ONE `BAR.refundNodeCommit` write for the claim's recorded commitment. */
  export async function runRefundTrackedCommit<C extends ClusterBuildContext>(
    ctx: C,
    input: RefundTrackedCommitInput,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted()
    const commitId = ctx.outputs.assert(commitIdKey(input.wireAccountName)),
      bar = resolveBar(ctx),
      transaction = await bar.refundNodeCommit(commitId, {
        nonce: await resolveLatestNonce(bar)
      }),
      receipt = await transaction.wait(1)
    Assert.strictEqual(
      receipt?.status,
      1,
      "BAR.refundNodeCommit: receipt status must be 1"
    )
  }
}
