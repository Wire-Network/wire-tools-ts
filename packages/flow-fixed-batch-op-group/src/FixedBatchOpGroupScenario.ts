import Assert from "node:assert"

import { OutpostChainCodenames } from "@wireio/cluster-tool-shared"
import {
  ClusterBuildPhase,
  ClusterBuildPhaseGroup,
  FlowScenario,
  MinBatchOperatorGroups,
  NodeConfig,
  ProtocolTiming,
  Report,
  Steps,
  SyndicationScenario,
  WireOperatorProvisioningTool,
  type ClusterBuild,
  type ClusterBuildOptions
} from "@wireio/cluster-tool"

import { FixedBatchOpGroupScenarioConstants as Constants } from "./FixedBatchOpGroupScenarioConstants.js"
import { FixedBatchOpGroupSteps } from "./steps/index.js"

const { Actor } = Report

/**
 * Production's fixed schedule on both outposts: one group of three bootstrapped batch operators,
 * decided by two, beside a bootstrapped standby that serves both chains without a seat. Three phase
 * groups each show their rules once, so a failure names its phase:
 *
 * 1. **GroupHolds** — kept due, every chain decides an epoch past a snapshot while its one group
 *    stays seated, nothing is announced and the standby stays out.
 * 2. **MemberLeaves** — a member of the group leaves both chains (`sysio.opreg::leavechain`), so
 *    it is no longer in either chain's serving pool.
 * 3. **ReplacementTakesDuty** — on each chain, the next advance announces the group of the staying
 *    members and the standby (`epochstate.next_group`) while the old group stays on duty, and the
 *    advance after puts it on duty. With a staying member's relay held stopped, every chain then
 *    decides an epoch past a snapshot, which a strict majority of the new group reaches only with
 *    the standby's deliveries: the depot and both outposts accept them.
 */
export class FixedBatchOpGroupScenario extends FlowScenario {
  readonly name = "flow-fixed-batch-op-group"
  readonly description =
    "A fixed schedule keeps its one group while epochs advance and replaces a member that leaves one advance " +
    "ahead: the standby takes duty and its deliveries decide epochs on Ethereum and Solana"

  override readonly defaults: ClusterBuildOptions = {
    syndicationChallengeWindowSec: ProtocolTiming.SyndicationChallengeWindowSec,
    epochDurationSec: Constants.EpochDurationSec,
    batchOperatorCount: Constants.BatchOperatorCount,
    operatorsPerEpoch: Constants.GroupSize,
    batchOpGroups: MinBatchOperatorGroups
  }

  plan(cluster: ClusterBuild): void {
    this.planGroupHolds(cluster)
    this.planMemberLeaves(cluster)
    this.planReplacementTakesDuty(cluster)
  }

  /** Phase group 1: the fixed group stays seated while every chain advances. */
  private planGroupHolds(cluster: ClusterBuild): void {
    const { config } = cluster.context,
      group = ClusterBuildPhaseGroup.create(
        cluster,
        "GroupHolds",
        "Kept due, every chain advances while its one group stays seated and the standby stays out"
      )

    ClusterBuildPhase.create(group, "InitialGroup", "The bootstrap seats one group of three on every chain").push(
      FixedBatchOpGroupSteps.planVerifyGroupHolds(
        Actor.Sysio,
        "initial-group",
        `every chain seats [${Constants.InitialGroupLabels.join(", ")}] in its one group, nothing is announced ` +
          `and the standby ${Constants.StandbyLabel} is seated nowhere`,
        {},
        Constants.InitialGroupLabels,
        Constants.StandbyLabel
      )
    )

    ClusterBuildPhase.create(group, "AdvanceWithGroup", "Every chain decides an epoch past a snapshot").push(
      Steps.epochAdvance.planRecordEpochIndices(
        Actor.Sysio,
        "record-group-holds",
        "record every chain's epoch index",
        {},
        Constants.GroupHoldsSnapshot
      ),
      Steps.epochAdvance.planVerifyEpochIndicesAdvanced(
        Actor.BatchOperator,
        "group-decides",
        "kept due, every chain decides an epoch past the snapshot",
        ProtocolTiming.pollStepOptions(Steps.epochAdvance.everyChainAdvanceBudgetMs(config)),
        Constants.GroupHoldsSnapshot
      ),
      FixedBatchOpGroupSteps.planVerifyGroupHolds(
        Actor.Sysio,
        "group-unchanged",
        "every chain's advances kept its one group, announced nothing and left the standby out",
        {},
        Constants.InitialGroupLabels,
        Constants.StandbyLabel
      )
    )
  }

  /** Phase group 2: a member of the group leaves every chain's serving pool. */
  private planMemberLeaves(cluster: ClusterBuild): void {
    const group = ClusterBuildPhaseGroup.create(
      cluster,
      "MemberLeaves",
      `${Constants.LeavingMemberLabel} leaves every outpost chain`
    )

    ClusterBuildPhase.create(
      group,
      "LeaveChains",
      `${Constants.LeavingMemberLabel} leaves each chain (sysio.opreg::leavechain) and still owes the seat it holds`
    ).push(
      ...OutpostChainCodenames.map(chain =>
        WireOperatorProvisioningTool.planChainLeave(
          Actor.BatchOperator,
          `leave-${chain.toLowerCase()}`,
          `${Constants.LeavingMemberLabel} leaves ${chain}`,
          SyndicationScenario.WriteOptions,
          Constants.LeavingMemberLabel,
          chain
        )
      )
    )
  }

  /**
   * Phase group 3: each chain announces the replacement one advance ahead, then puts it on duty, and
   * the replaced group decides epochs only with the standby's deliveries.
   */
  private planReplacementTakesDuty(cluster: ClusterBuild): void {
    const { config } = cluster.context,
      held = NodeConfig.batchOperatorNodes(config).find(
        node => node.batchOperatorLabel === Constants.HeldMemberLabel
      ),
      group = ClusterBuildPhaseGroup.create(
        cluster,
        "ReplacementTakesDuty",
        `Each chain announces [${Constants.ReplacedGroupLabels.join(", ")}] one advance ahead, then puts it on duty, ` +
          `and its epochs are decided with the standby's deliveries`
      )
    Assert.ok(held != null, `flow-fixed-batch-op-group: no planned relay for ${Constants.HeldMemberLabel}`)

    ClusterBuildPhase.create(
      group,
      "Announced",
      "Kept due, each chain's next advance announces the replacement group while the old group stays on duty"
    ).push(
      ...OutpostChainCodenames.map(chain =>
        FixedBatchOpGroupSteps.planAwaitGroupAnnounced(
          Actor.Sysio,
          `${chain.toLowerCase()}-announces-replacement`,
          `${chain} announces [${Constants.ReplacedGroupLabels.join(", ")}] (next_group) while ` +
            `[${Constants.InitialGroupLabels.join(", ")}] stays on duty`,
          ProtocolTiming.pollStepOptions(Steps.epochAdvance.epochAdvanceBudgetMs(config, chain)),
          chain,
          Constants.InitialGroupLabels,
          Constants.ReplacedGroupLabels
        )
      )
    )

    ClusterBuildPhase.create(
      group,
      "OnDuty",
      "Kept due, the advance after the announcement puts the replacement group on duty on each chain"
    ).push(
      ...OutpostChainCodenames.map(chain =>
        FixedBatchOpGroupSteps.planAwaitGroupOnDuty(
          Actor.Sysio,
          `${chain.toLowerCase()}-replacement-on-duty`,
          `[${Constants.ReplacedGroupLabels.join(", ")}] is on duty on ${chain}, nothing announced`,
          ProtocolTiming.pollStepOptions(Steps.epochAdvance.epochAdvanceBudgetMs(config, chain)),
          chain,
          Constants.ReplacedGroupLabels
        )
      )
    )

    ClusterBuildPhase.create(
      group,
      "StandbyDecides",
      `With ${Constants.HeldMemberLabel}'s relay held stopped, every chain decides an epoch past a snapshot: ` +
        `a strict majority of the replaced group needs ${Constants.StandbyLabel}'s deliveries`
    ).push(
      Steps.processes.nodeop.planStop(
        Actor.BatchOperator,
        "stop-held-member",
        `stop and reap ${held.name} (${Constants.HeldMemberLabel}), retaining its data`,
        SyndicationScenario.VerifyOptions,
        held.name
      ),
      Steps.epochAdvance.planRecordEpochIndices(
        Actor.Sysio,
        "record-replaced-group",
        "record every chain's epoch index with the replacement group on duty",
        {},
        Constants.ReplacedGroupSnapshot
      ),
      Steps.epochAdvance.planVerifyEpochIndicesAdvanced(
        Actor.BatchOperator,
        "replaced-group-decides",
        `kept due, every chain decides an epoch past the snapshot: the depot and both outposts accept ` +
          `${Constants.StandbyLabel}'s deliveries`,
        ProtocolTiming.pollStepOptions(Steps.epochAdvance.everyChainAdvanceBudgetMs(config)),
        Constants.ReplacedGroupSnapshot
      ),
      Steps.processes.nodeop.planStart(
        Actor.BatchOperator,
        "restart-held-member",
        `relaunch ${held.name} (${Constants.HeldMemberLabel}) with its retained data and keys`,
        SyndicationScenario.VerifyOptions,
        held.name
      ),
      FixedBatchOpGroupSteps.planVerifyGroupHolds(
        Actor.Sysio,
        "replaced-group-holds",
        `every chain keeps [${Constants.ReplacedGroupLabels.join(", ")}] in its one group, announces nothing and ` +
          `seats ${Constants.LeavingMemberLabel}, gone from its pool, nowhere`,
        {},
        Constants.ReplacedGroupLabels,
        Constants.LeavingMemberLabel
      )
    )
  }
}
