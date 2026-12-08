import { Constants as HarnessConstants } from "@wireio/cluster-tool"

/**
 * Constants of the fixed-batch-op-group flow: production's fixed schedule, one group of three
 * bootstrapped batch operators decided by two, plus one bootstrapped standby that serves both
 * outposts without a seat. The depot seats the serving pool non-bootstrapped first, then by
 * account, and the bootstrapped accounts sort as their labels, so the group is the first three
 * labels and the standby the fourth; the flow verifies that before relying on it.
 */
export namespace FixedBatchOpGroupScenarioConstants {
  /** Consensus epoch duration (s) of every outpost chain — the bare-cluster working baseline. */
  export const EpochDurationSec = 60
  /** Members of the fixed schedule's one group: three, so a strict majority is two. */
  export const GroupSize = 3
  /** Bootstrapped standbys: serving both outposts, seated in no group. */
  export const StandbyCount = 1
  /** Bootstrapped batch operators: the group and the standby. */
  export const BatchOperatorCount = GroupSize + StandbyCount
  /** Every bootstrapped batch operator's durable label, in index order. */
  export const BatchOperatorLabels = HarnessConstants.batchOperatorLabels(BatchOperatorCount)
  /** The group the depot seats at bootstrap: the first {@link GroupSize} labels. */
  export const InitialGroupLabels = BatchOperatorLabels.slice(0, GroupSize)
  /** The standby: the label past the group. */
  export const StandbyLabel = BatchOperatorLabels[GroupSize]
  /** The member that leaves both outpost chains: the first of the group. */
  export const LeavingMemberLabel = InitialGroupLabels[0]
  /** The group after the replacement: the members that stay, then the standby. */
  export const ReplacedGroupLabels = [
    ...InitialGroupLabels.filter(label => label !== LeavingMemberLabel),
    StandbyLabel
  ]
  /**
   * The staying member whose relay is held stopped while the replaced group decides: with it
   * stopped, a strict majority of the group needs the standby's deliveries on every chain.
   */
  export const HeldMemberLabel = InitialGroupLabels[GroupSize - 1]

  /** Interval of the schedule polls (ms): the group changes at most once per advance. */
  export const PollIntervalMs = 3_000

  /** The epoch-index snapshot the initial group's advance is verified past. */
  export const GroupHoldsSnapshot = "fixed-group-holds"
  /** The epoch-index snapshot the replaced group, its held member stopped, must decide past. */
  export const ReplacedGroupSnapshot = "replaced-group-decides"
}
