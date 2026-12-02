const Assert = require("node:assert/strict")
const { test, describe, afterEach, mock } = require("node:test")

const { OutpostChainCodename } = require("@wireio/cluster-tool-shared")
const { Report, Steps } = require("@wireio/cluster-tool")

const { FixedBatchOpGroupSteps } = require("../lib/steps/FixedBatchOpGroupSteps.js")
const {
  FixedBatchOpGroupScenarioConstants: Constants
} = require("../lib/FixedBatchOpGroupScenarioConstants.js")

const signal = new AbortController().signal,
  Ethereum = OutpostChainCodename.ETHEREUM,
  Solana = OutpostChainCodename.SOLANA,
  Group = ["batchop.a", "batchop.b", "batchop.c"],
  Replaced = ["batchop.b", "batchop.c", "batchop.d"],
  Standby = "batchop.d"

afterEach(() => mock.restoreAll())

/** One chain's `epochstate` row on a fixed schedule seating `group`, announcing `next`. */
function fixedState(group, next = []) {
  return {
    chain_code: 0,
    current_epoch_index: 7,
    current_epoch_start: "2026-12-02T00:00:00.000",
    traffic_since: "1970-01-01T00:00:00.000",
    due_at: "1970-01-01T00:00:00.000",
    current_batch_op_group: 0,
    batch_op_groups: [group],
    is_paused: false,
    previous_group: [],
    next_group: next
  }
}

/** A context whose key store maps every label to the account of the same name. */
function context() {
  return {
    config: { outpostEpochDurationSec: { [Ethereum]: 60, [Solana]: 60 } },
    keyStore: { assertOperator: label => ({ account: label }) }
  }
}

describe("sameMembers", () => {
  test("ignores seating order", () => {
    Assert.equal(FixedBatchOpGroupSteps.sameMembers(["c", "a", "b"], ["a", "b", "c"]), true)
  })
  test("refuses a different member or a different size", () => {
    Assert.equal(FixedBatchOpGroupSteps.sameMembers(["a", "b", "d"], ["a", "b", "c"]), false)
    Assert.equal(FixedBatchOpGroupSteps.sameMembers(["a", "b"], ["a", "b", "c"]), false)
  })
})

describe("assertGroupHolds", () => {
  test("accepts one group seating the group, nothing announced and the standby out", () => {
    Assert.doesNotThrow(() => FixedBatchOpGroupSteps.assertGroupHolds(fixedState(Group), Ethereum, Group, Standby))
  })
  test("refuses a rotating window", () => {
    const state = { ...fixedState(Group), batch_op_groups: [Group, Replaced] }
    Assert.throws(
      () => FixedBatchOpGroupSteps.assertGroupHolds(state, Ethereum, Group, Standby),
      /holds 2 groups, not a fixed schedule's one/
    )
  })
  test("refuses another group on duty", () => {
    Assert.throws(
      () => FixedBatchOpGroupSteps.assertGroupHolds(fixedState(Replaced), Ethereum, Group, "batchop.e"),
      /group on duty is/
    )
  })
  test("refuses an announcement", () => {
    Assert.throws(
      () => FixedBatchOpGroupSteps.assertGroupHolds(fixedState(Group, Replaced), Ethereum, Group, "batchop.e"),
      /announced/
    )
  })
  test("refuses a seated standby", () => {
    Assert.throws(
      () => FixedBatchOpGroupSteps.assertGroupHolds(fixedState(Group), Ethereum, Group, "batchop.a"),
      /seats the standby batchop.a/
    )
  })
  test("refuses a missing row", () => {
    Assert.throws(
      () => FixedBatchOpGroupSteps.assertGroupHolds(undefined, Solana, Group, Standby),
      /SOLANA chain has no epochstate row/
    )
  })
})

describe("isAnnouncedAhead", () => {
  test("holds once the replacement is announced while the old group is on duty", () => {
    Assert.equal(FixedBatchOpGroupSteps.isAnnouncedAhead(fixedState(Group, Replaced), Ethereum, Group, Replaced), true)
  })
  test("waits while nothing, or another group, is announced", () => {
    Assert.equal(FixedBatchOpGroupSteps.isAnnouncedAhead(fixedState(Group), Ethereum, Group, Replaced), false)
    Assert.equal(FixedBatchOpGroupSteps.isAnnouncedAhead(fixedState(Group, Group), Ethereum, Group, Replaced), false)
    Assert.equal(FixedBatchOpGroupSteps.isAnnouncedAhead(undefined, Ethereum, Group, Replaced), false)
  })
  test("refuses an announcement made while another group is on duty", () => {
    Assert.throws(
      () => FixedBatchOpGroupSteps.isAnnouncedAhead(fixedState(Replaced, Replaced), Ethereum, Group, Replaced),
      /announced .* while .* is on duty/
    )
  })
})

describe("isOnDuty", () => {
  test("holds once the group is on duty with nothing announced", () => {
    Assert.equal(FixedBatchOpGroupSteps.isOnDuty(fixedState(Replaced), Replaced), true)
  })
  test("waits while the announcement is pending or another group is on duty", () => {
    Assert.equal(FixedBatchOpGroupSteps.isOnDuty(fixedState(Group, Replaced), Replaced), false)
    Assert.equal(FixedBatchOpGroupSteps.isOnDuty(fixedState(Group), Replaced), false)
    Assert.equal(FixedBatchOpGroupSteps.isOnDuty(undefined, Replaced), false)
  })
  test("refuses a rotating window that happens to lead with the group", () => {
    Assert.equal(FixedBatchOpGroupSteps.isOnDuty({ ...fixedState(Replaced), batch_op_groups: [Replaced, Group] }, Replaced), false)
  })
})

describe("planVerifyGroupHolds / runVerifyGroupHolds", () => {
  test("carries the labels and runs over every chain", async () => {
    const step = FixedBatchOpGroupSteps.planVerifyGroupHolds(Report.Actor.Sysio, "verify", "verify", {}, Group, Standby)
    Assert.deepEqual(step.input, { kind: "FixedBatchOpGroupSteps.GroupHoldsInput", groupLabels: Group, standbyLabel: Standby })
    Assert.equal(step.runner, FixedBatchOpGroupSteps.runVerifyGroupHolds)
    mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => ({
      [Ethereum]: fixedState(Group),
      [Solana]: fixedState(Group)
    }))
    await FixedBatchOpGroupSteps.runVerifyGroupHolds(context(), step.input, signal)
  })
  test("fails when one chain differs", async () => {
    mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => ({
      [Ethereum]: fixedState(Group),
      [Solana]: fixedState(Group, Replaced)
    }))
    await Assert.rejects(
      FixedBatchOpGroupSteps.runVerifyGroupHolds(
        context(),
        { kind: "FixedBatchOpGroupSteps.GroupHoldsInput", groupLabels: Group, standbyLabel: Standby },
        signal
      ),
      /SOLANA schedule announced/
    )
  })
})

describe("planAwaitGroupAnnounced / runAwaitGroupAnnounced", () => {
  test("keeps only its chain due and resolves on the announcement", async () => {
    const step = FixedBatchOpGroupSteps.planAwaitGroupAnnounced(
      Report.Actor.Sysio, "announced", "announced", {}, Solana, Group, Replaced
    )
    Assert.deepEqual(step.input, {
      kind: "FixedBatchOpGroupSteps.GroupAnnouncedInput",
      chain: Solana,
      currentLabels: Group,
      nextLabels: Replaced
    })
    mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => ({
      [Ethereum]: fixedState(Group),
      [Solana]: fixedState(Group, Replaced)
    }))
    const poll = mock.method(Steps.epochAdvance, "pollUntilKeepingDue", async (_ctx, chains, _label, predicate) => {
      Assert.deepEqual(chains, [Solana])
      Assert.equal(await predicate(), true)
    })
    await FixedBatchOpGroupSteps.runAwaitGroupAnnounced(context(), step.input, signal)
    Assert.equal(poll.mock.callCount(), 1)
  })
  test("retries a failed read instead of failing the wait", async () => {
    mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => {
      throw new Error("rpc down")
    })
    mock.method(Steps.epochAdvance, "pollUntilKeepingDue", async (_ctx, _chains, _label, predicate) =>
      Assert.equal(await predicate(), false)
    )
    await FixedBatchOpGroupSteps.runAwaitGroupAnnounced(
      context(),
      { kind: "FixedBatchOpGroupSteps.GroupAnnouncedInput", chain: Ethereum, currentLabels: Group, nextLabels: Replaced },
      signal
    )
  })
})

describe("planAwaitGroupOnDuty / runAwaitGroupOnDuty", () => {
  test("keeps only its chain due and resolves once the group is on duty", async () => {
    const step = FixedBatchOpGroupSteps.planAwaitGroupOnDuty(Report.Actor.Sysio, "duty", "duty", {}, Ethereum, Replaced)
    Assert.deepEqual(step.input, { kind: "FixedBatchOpGroupSteps.GroupOnDutyInput", chain: Ethereum, groupLabels: Replaced })
    mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => ({
      [Ethereum]: fixedState(Replaced),
      [Solana]: fixedState(Group, Replaced)
    }))
    mock.method(Steps.epochAdvance, "pollUntilKeepingDue", async (_ctx, chains, _label, predicate) => {
      Assert.deepEqual(chains, [Ethereum])
      Assert.equal(await predicate(), true)
    })
    await FixedBatchOpGroupSteps.runAwaitGroupOnDuty(context(), step.input, signal)
  })
})

describe("constants", () => {
  test("the replaced group is the staying members and the standby; the held member stays", () => {
    Assert.deepEqual(Constants.InitialGroupLabels, Group)
    Assert.equal(Constants.StandbyLabel, Standby)
    Assert.deepEqual(Constants.ReplacedGroupLabels, Replaced)
    Assert.ok(!Constants.ReplacedGroupLabels.includes(Constants.LeavingMemberLabel))
    Assert.ok(Constants.ReplacedGroupLabels.includes(Constants.HeldMemberLabel))
    Assert.notEqual(Constants.HeldMemberLabel, Constants.StandbyLabel)
  })
})
