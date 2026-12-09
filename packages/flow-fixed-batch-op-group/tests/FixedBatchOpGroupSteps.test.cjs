const Assert = require("node:assert/strict")
const { test, describe, afterEach, mock } = require("node:test")

const { OutpostChainCodename } = require("@wireio/cluster-tool-shared")
const { OutputStore, Report, Steps } = require("@wireio/cluster-tool")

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

/** One chain's `epochstate` row in epoch `epoch` on a fixed schedule seating `group`, announcing `next`. */
function fixedState(group, next = [], epoch = 7) {
  return {
    chain_code: 0,
    current_epoch_index: epoch,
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
    keyStore: { assertOperator: label => ({ account: label }) },
    outputs: new OutputStore()
  }
}

/**
 * Mock `readEpochStates` to return `chain`'s rows in order, one per read, repeating the last; the
 * other chain reads as the initial group.
 */
function readRowsInOrder(chain, rows) {
  let read = 0
  mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => ({
    [Ethereum]: fixedState(Group),
    [Solana]: fixedState(Group),
    [chain]: rows[Math.min(read++, rows.length - 1)]
  }))
}

/**
 * Mock both keep-due polls as loops of at most `checks` checks, then a timeout. Each check hands
 * the predicate or read one `readEpochStates` snapshot (`null` when the read fails), as the
 * helpers do.
 */
function pollEachRow(checks) {
  const snapshot = () => Steps.contracts.sysio.epoch.readEpochStates().catch(() => null)
  mock.method(Steps.epochAdvance, "pollForKeepingDue", async (_ctx, _chains, label, readValue) => {
    for (let check = 0; check < checks; check++) {
      const value = await readValue(await snapshot())
      if (value != null) return value
    }
    throw new Error(`Timed out waiting for: ${label}`)
  })
  mock.method(Steps.epochAdvance, "pollUntilKeepingDue", async (_ctx, _chains, label, predicate) => {
    for (let check = 0; check < checks; check++) if (await predicate(await snapshot())) return
    throw new Error(`Timed out waiting for: ${label}`)
  })
}

/**
 * Mock `readEpochStates` to show `chain` as `row` once, then fail every later read; returns the
 * stubbed `notetraffic` runner.
 */
function readOnceThenFail(chain, row) {
  let reads = 0
  mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => {
    if (reads++ > 0) throw new Error("rpc down")
    return { [Ethereum]: fixedState(Group), [Solana]: fixedState(Group), [chain]: row }
  })
  return mock.method(Steps.contracts.sysio.epoch, "runNotetraffic", async () => undefined)
}

/** The input of {@link FixedBatchOpGroupSteps.runAwaitGroupAnnounced} for `chain`. */
function announcedInput(chain) {
  return { kind: "FixedBatchOpGroupSteps.GroupAnnouncedInput", chain, currentLabels: Group, nextLabels: Replaced }
}

/** The input of {@link FixedBatchOpGroupSteps.runAwaitGroupOnDuty} for `chain`. */
function onDutyInput(chain) {
  return { kind: "FixedBatchOpGroupSteps.GroupOnDutyInput", chain, groupLabels: Replaced }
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

describe("isOnDutyAfterAnnouncement", () => {
  test("waits while the chain is still in the announcement's epoch, or unread", () => {
    Assert.equal(
      FixedBatchOpGroupSteps.isOnDutyAfterAnnouncement(fixedState(Group, Replaced, 12), Ethereum, Replaced, 12),
      false
    )
    Assert.equal(FixedBatchOpGroupSteps.isOnDutyAfterAnnouncement(undefined, Ethereum, Replaced, 12), false)
  })
  test("holds once the group is on duty, nothing announced, in the epoch after the announcement", () => {
    Assert.equal(
      FixedBatchOpGroupSteps.isOnDutyAfterAnnouncement(fixedState(Replaced, [], 13), Ethereum, Replaced, 12),
      true
    )
  })
  test("refuses the old group holding the epoch after the announcement", () => {
    Assert.throws(
      () => FixedBatchOpGroupSteps.isOnDutyAfterAnnouncement(fixedState(Group, [], 13), Ethereum, Replaced, 12),
      /in ETHEREUM epoch 13, the one after the announcement, \[batchop.a, batchop.b, batchop.c\] is on duty/
    )
  })
  test("refuses the group on duty with another announcement pending", () => {
    Assert.throws(
      () =>
        FixedBatchOpGroupSteps.isOnDutyAfterAnnouncement(fixedState(Replaced, Group, 13), Solana, Replaced, 12),
        /with \[batchop.a, batchop.b, batchop.c\] announced/
    )
  })
  test("refuses a first read past the announcement that is a later epoch", () => {
    Assert.throws(
      () => FixedBatchOpGroupSteps.isOnDutyAfterAnnouncement(fixedState(Replaced, [], 14), Ethereum, Replaced, 12),
      /first read past it is epoch 14: epoch 13 went unobserved/
    )
  })
})

describe("announcedEpochKey", () => {
  test("keeps one key per chain under the prefix", () => {
    Assert.equal(
      FixedBatchOpGroupSteps.announcedEpochKey(Ethereum).name,
      `${FixedBatchOpGroupSteps.AnnouncedEpochKeyPrefix}${Ethereum}`
    )
    Assert.notEqual(
      FixedBatchOpGroupSteps.announcedEpochKey(Ethereum).name,
      FixedBatchOpGroupSteps.announcedEpochKey(Solana).name
    )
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
  test("keeps only its chain due and records the epoch of the announcement", async () => {
    const step = FixedBatchOpGroupSteps.planAwaitGroupAnnounced(
      Report.Actor.Sysio, "announced", "announced", {}, Solana, Group, Replaced
    )
    Assert.deepEqual(step.input, announcedInput(Solana))
    Assert.equal(step.runner, FixedBatchOpGroupSteps.runAwaitGroupAnnounced)
    readRowsInOrder(Solana, [fixedState(Group, [], 11), fixedState(Group, Replaced, 12)])
    pollEachRow(2)
    const poll = Steps.epochAdvance.pollForKeepingDue,
      ctx = context()
    await FixedBatchOpGroupSteps.runAwaitGroupAnnounced(ctx, step.input, signal)
    Assert.deepEqual(poll.mock.calls[0].arguments[1], [Solana])
    Assert.equal(ctx.outputs.assert(FixedBatchOpGroupSteps.announcedEpochKey(Solana)), 12)
    Assert.equal(ctx.outputs.get(FixedBatchOpGroupSteps.announcedEpochKey(Ethereum)), null)
  })
  test("retries a failed read instead of failing the wait", async () => {
    mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => {
      throw new Error("rpc down")
    })
    pollEachRow(3)
    await Assert.rejects(
      FixedBatchOpGroupSteps.runAwaitGroupAnnounced(context(), announcedInput(Ethereum), signal),
      /Timed out waiting for: the ETHEREUM schedule announces/
    )
  })
})

describe("planAwaitGroupOnDuty / runAwaitGroupOnDuty", () => {
  test("keeps only its chain due and resolves once the group is on duty in the epoch after its announcement", async () => {
    const step = FixedBatchOpGroupSteps.planAwaitGroupOnDuty(Report.Actor.Sysio, "duty", "duty", {}, Ethereum, Replaced)
    Assert.deepEqual(step.input, onDutyInput(Ethereum))
    Assert.equal(step.runner, FixedBatchOpGroupSteps.runAwaitGroupOnDuty)
    const ctx = context()
    ctx.outputs.set(FixedBatchOpGroupSteps.announcedEpochKey(Ethereum), 12)
    readRowsInOrder(Ethereum, [fixedState(Group, Replaced, 12), fixedState(Replaced, [], 13)])
    pollEachRow(2)
    await FixedBatchOpGroupSteps.runAwaitGroupOnDuty(ctx, step.input, signal)
    Assert.deepEqual(Steps.epochAdvance.pollUntilKeepingDue.mock.calls[0].arguments[1], [Ethereum])
  })
  test("refuses to run without the chain's recorded announcement epoch", async () => {
    await Assert.rejects(
      FixedBatchOpGroupSteps.runAwaitGroupOnDuty(context(), onDutyInput(Ethereum), signal),
      /Missing asserted output: FixedBatchOpGroupSteps.announcedEpoch.ETHEREUM/
    )
  })
})

describe("the replacement takes duty in the epoch after its announcement", () => {
  test("announced in epoch 12, on duty in epoch 13: passes", async () => {
    const ctx = context()
    readRowsInOrder(Ethereum, [
      fixedState(Group, [], 11),
      fixedState(Group, Replaced, 12),
      fixedState(Group, Replaced, 12),
      fixedState(Replaced, [], 13)
    ])
    pollEachRow(4)
    await FixedBatchOpGroupSteps.runAwaitGroupAnnounced(ctx, announcedInput(Ethereum), signal)
    await FixedBatchOpGroupSteps.runAwaitGroupOnDuty(ctx, onDutyInput(Ethereum), signal)
  })
  test("announced in epoch 12, the old group holds epoch 13, on duty in epoch 14: fails", async () => {
    const ctx = context()
    readRowsInOrder(Ethereum, [
      fixedState(Group, Replaced, 12),
      fixedState(Group, [], 13),
      fixedState(Replaced, [], 14)
    ])
    pollEachRow(3)
    await FixedBatchOpGroupSteps.runAwaitGroupAnnounced(ctx, announcedInput(Ethereum), signal)
    await Assert.rejects(
      FixedBatchOpGroupSteps.runAwaitGroupOnDuty(ctx, onDutyInput(Ethereum), signal),
      /in ETHEREUM epoch 13, the one after the announcement, \[batchop.a, batchop.b, batchop.c\] is on duty/
    )
  })
})

describe("the runners judge the snapshot the keep-due pump decides on", () => {
  test("an announcement the snapshot shows ends the wait without a second read", async () => {
    const ctx = context(),
      notetraffic = readOnceThenFail(Solana, fixedState(Group, Replaced, 12))
    await FixedBatchOpGroupSteps.runAwaitGroupAnnounced(ctx, announcedInput(Solana), signal)
    Assert.equal(ctx.outputs.assert(FixedBatchOpGroupSteps.announcedEpochKey(Solana)), 12)
    Assert.equal(notetraffic.mock.callCount(), 0)
  })
  test("a handoff the snapshot shows in the epoch after the announcement ends the wait without a second read", async () => {
    const ctx = context(),
      notetraffic = readOnceThenFail(Ethereum, fixedState(Replaced, [], 13))
    ctx.outputs.set(FixedBatchOpGroupSteps.announcedEpochKey(Ethereum), 12)
    await FixedBatchOpGroupSteps.runAwaitGroupOnDuty(ctx, onDutyInput(Ethereum), signal)
    Assert.equal(notetraffic.mock.callCount(), 0)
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
