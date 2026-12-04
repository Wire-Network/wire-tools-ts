const Assert = require("node:assert/strict")
const { test, describe, afterEach, mock } = require("node:test")

const {
  AttestationType,
  BatchOperatorGroups,
  Envelope,
  OperatorType
} = require("@wireio/opp-typescript-models")
const { SlugName, SysioContracts } = require("@wireio/sdk-core")
const { OutpostChainCodename, OutpostChainCodenames } = require("@wireio/cluster-tool-shared")
const { Constants: HarnessConstants, ProtocolTiming, Steps, WireCollateralTool } = require("@wireio/cluster-tool")

const StepTools = require("@wireio/cluster-tool/lib/cjs/orchestration/StepTools.js")

const { TerminationSteps } = require("../lib/steps/TerminationSteps.js")
const {
  TerminationScenarioConstants: Constants
} = require("../lib/TerminationScenarioConstants.js")

const {
    SysioOpregActiontype: ActionType,
    SysioOpregChainServiceStatus: ServiceStatus,
    SysioOpregOperatorstatus: OperatorStatus
  } = SysioContracts,
  signal = new AbortController().signal,
  Doomed = Constants.DoomedOperatorLabel

afterEach(() => mock.restoreAll())

/** A build context resolving every label to `account`. */
function context(extra = {}, account = Doomed) {
  return { keyStore: { assertOperator: () => ({ account }) }, ...extra }
}

/** An `operators` row. */
function operator(status, fields = {}) {
  return {
    account: Doomed,
    status,
    is_bootstrapped: false,
    terminated_at: 0,
    status_reason: "",
    recent_actions: [],
    ...fields
  }
}

/** A `servchains` row of the doomed operator. */
function membership(chain, status, fields = {}) {
  return {
    account: Doomed,
    chain_code: chain,
    status,
    joined_at_ms: "100",
    updated_at_ms: "100",
    status_reason: "",
    ...fields
  }
}

/** A `recent_actions` entry: a `WITHDRAW_REMIT` (or `type`) on the packed `chainCode`. */
function action(chainCode, success = 1, type = "ACTION_TYPE_WITHDRAW_REMIT") {
  return { action: { action_type: type, chain_code: String(chainCode) }, success }
}

/** An `epochstate` row of `chain` at `index` with its one group. */
function epochState(chain, index) {
  return {
    chain_code: String(SlugName.from(chain)),
    current_epoch_index: index,
    batch_op_groups: [["batchop.a", "batchop.b", "batchop.c"]]
  }
}

/** An outbound envelope row of `chain` publishing `windows` (each a list of groups of accounts). */
function outbound(chain, windows, epochIndex = 9) {
  const attestations = windows.map(groups => ({
    type: AttestationType.BATCH_OPERATOR_GROUPS,
    data: BatchOperatorGroups.toBinary(
      BatchOperatorGroups.create({
        groups: groups.map(members => ({ operators: members.map(account => ({ address: Buffer.from(account) })) }))
      })
    )
  }))
  return {
    id: 1,
    chain_code: String(SlugName.from(chain)),
    epoch_index: epochIndex,
    raw_envelope: Buffer.from(Envelope.toBinary(Envelope.create({ messages: [{ payload: { attestations } }] }))).toString("hex")
  }
}

describe("reads", () => {
  test("the doomed operator's account is resolved from the key store by its label", () => {
    const assertOperator = mock.fn(() => ({ account: "newop.acct" }))
    Assert.equal(TerminationSteps.doomedOperatorAccount({ keyStore: { assertOperator } }), "newop.acct")
    Assert.deepEqual(assertOperator.mock.calls[0].arguments, [Doomed])
  })

  test("an operator missing from the key store fails", () => {
    Assert.throws(
      () =>
        TerminationSteps.doomedOperatorAccount({
          keyStore: {
            assertOperator: label => {
              throw new Error(`no operator ${label}`)
            }
          }
        }),
      /no operator newop/
    )
  })

  test("the seat await returns once the missed chain's window seats the operator as asked", async () => {
    const read = mock.method(Steps.contracts.sysio.epoch, "readEpochState", async () => ({
        batch_op_groups: [["batchop.a"], [Doomed]]
      })),
      push = mock.method(Steps.contracts.sysio.epoch, "runNotetraffic", async () => undefined)
    await TerminationSteps.awaitMissedChainSeat(context(), true, 1_000, signal, 1)
    Assert.deepEqual(read.mock.calls[0].arguments.slice(1), [Constants.MissedChain])
    Assert.equal(push.mock.callCount(), 0)
    mock.restoreAll()
    mock.method(Steps.contracts.sysio.epoch, "readEpochState", async () => ({ batch_op_groups: [["batchop.a"]] }))
    await TerminationSteps.awaitMissedChainSeat(context(), false, 1_000, signal, 1)
  })

  test("the seat await polls past a failed read, keeps the idle missed chain due, and times out while the window still seats the operator", async () => {
    let reads = 0
    mock.method(Steps.contracts.sysio.epoch, "readEpochState", async () => {
      reads += 1
      if (reads === 1) throw new Error("transient")
      return { batch_op_groups: [[Doomed]] }
    })
    mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => ({
      [Constants.MissedChain]: { current_epoch_index: 4, due_at: "1970-01-01T00:00:00.000", is_paused: false },
      [Constants.UnservedChain]: { current_epoch_index: 4, due_at: "1970-01-01T00:00:00.000", is_paused: false }
    }))
    const push = mock.method(Steps.contracts.sysio.epoch, "runNotetraffic", async () => undefined)
    // Long enough for a slow runner to finish the failed first round and read again.
    const timeoutMs = 250
    await Assert.rejects(
      TerminationSteps.awaitMissedChainSeat(context(), false, timeoutMs, signal, 1),
      /Timed out waiting for/
    )
    Assert.ok(reads > 1)
    Assert.ok(push.mock.callCount() > 0)
    push.mock.calls.forEach(call => Assert.equal(call.arguments[1].data.chain_code, Constants.MissedChain))
  })

  test("a membership read asks for the doomed operator's account on the named chain", async () => {
    const row = membership(Constants.MissedChain, "SERVING"),
      read = mock.method(Steps.contracts.sysio.opreg, "readMembership", async () => row)
    Assert.equal(await TerminationSteps.readDoomedMembership(context(), Constants.MissedChain), row)
    Assert.deepEqual(read.mock.calls[0].arguments.slice(1), [Doomed, Constants.MissedChain])
  })

  test("a membership the operator never joined reads as absent", async () => {
    mock.method(Steps.contracts.sysio.opreg, "readMembership", async () => undefined)
    Assert.equal(await TerminationSteps.readDoomedMembership(context(), Constants.UnservedChain), undefined)
  })

  test("the operator row is read by label, and its absence fails", async () => {
    const row = operator("OPERATOR_STATUS_ACTIVE")
    mock.method(WireCollateralTool, "readOperatorRow", async (_ctx, label) => (label === Doomed ? row : undefined))
    Assert.equal(await TerminationSteps.readDoomedOperator(context()), row)
    mock.restoreAll()
    mock.method(WireCollateralTool, "readOperatorRow", async () => undefined)
    await Assert.rejects(TerminationSteps.readDoomedOperator(context()), /newop missing from sysio.opreg::operators/)
  })
})

describe("WITHDRAW_REMIT audit", () => {
  test("only successful WITHDRAW_REMIT entries count, by their chain code", () => {
    const codes = TerminationSteps.withdrawRemitChainCodes(
      operator("OPERATOR_STATUS_TERMINATED", {
        recent_actions: [
          action(HarnessConstants.WireChainCode),
          action(SlugName.from(OutpostChainCodename.SOLANA), 0),
          action(SlugName.from(OutpostChainCodename.ETHEREUM), 1, ActionType.ACTION_TYPE_WITHDRAW_REMIT),
          action(SlugName.from(OutpostChainCodename.SOLANA), true, "ACTION_TYPE_DEPOSIT")
        ]
      })
    )
    Assert.deepEqual([...codes].sort(), [HarnessConstants.WireChainCode, SlugName.from(OutpostChainCodename.ETHEREUM)].sort())
  })

  test("an operator without a row or actions has no remits", () => {
    Assert.equal(TerminationSteps.withdrawRemitChainCodes(undefined).size, 0)
    Assert.equal(TerminationSteps.withdrawRemitChainCodes(operator("OPERATOR_STATUS_ACTIVE")).size, 0)
  })

  test("a remit on a chain code that is not a packed code fails", () => {
    Assert.throws(() =>
      TerminationSteps.withdrawRemitChainCodes(
        operator("OPERATOR_STATUS_TERMINATED", { recent_actions: [action("WIRE")] })
      )
    )
  })
})

describe("registration", () => {
  test("a non-bootstrapped UNKNOWN row passes, by name or by value", () => {
    TerminationSteps.assertRegisteredUnbootstrapped(operator("OPERATOR_STATUS_UNKNOWN"))
    TerminationSteps.assertRegisteredUnbootstrapped(operator(OperatorStatus.OPERATOR_STATUS_UNKNOWN))
  })

  test("a missing, bootstrapped or already-active row fails", () => {
    Assert.throws(() => TerminationSteps.assertRegisteredUnbootstrapped(undefined), /missing from sysio.opreg::operators/)
    Assert.throws(
      () => TerminationSteps.assertRegisteredUnbootstrapped(operator("OPERATOR_STATUS_UNKNOWN", { is_bootstrapped: true })),
      /registered bootstrapped/
    )
    Assert.throws(
      () => TerminationSteps.assertRegisteredUnbootstrapped(operator("OPERATOR_STATUS_ACTIVE")),
      /status not UNKNOWN \(got OPERATOR_STATUS_ACTIVE\)/
    )
  })

  test("serving the missed chain alone passes", () => {
    TerminationSteps.assertServesMissedChainOnly(membership(Constants.MissedChain, ServiceStatus.SERVING), undefined)
  })

  test("not serving the missed chain, or a membership of the other chain, fails", () => {
    Assert.throws(
      () => TerminationSteps.assertServesMissedChainOnly(undefined, undefined),
      /does not SERVE ETHEREUM \(got undefined\)/
    )
    Assert.throws(
      () => TerminationSteps.assertServesMissedChainOnly(membership(Constants.MissedChain, "LEFT"), undefined),
      /does not SERVE ETHEREUM \(got LEFT\)/
    )
    Assert.throws(
      () =>
        TerminationSteps.assertServesMissedChainOnly(
          membership(Constants.MissedChain, "SERVING"),
          membership(Constants.UnservedChain, "SERVING")
        ),
      /has a SOLANA membership it never joined/
    )
  })
})

describe("eviction", () => {
  const evicted = membership(Constants.MissedChain, "EVICTED", { status_reason: "missed 2 epochs", updated_at_ms: "200" })

  test("isEvicted holds only for an EVICTED row", () => {
    Assert.ok(TerminationSteps.isEvicted(evicted))
    Assert.ok(TerminationSteps.isEvicted({ ...evicted, status: ServiceStatus.EVICTED }))
    Assert.ok(!TerminationSteps.isEvicted(membership(Constants.MissedChain, "SERVING")))
    Assert.ok(!TerminationSteps.isEvicted(undefined))
  })

  test("an EVICTED row with its reason, stamped after the join, passes", () => {
    TerminationSteps.assertEvictionRecorded(evicted, undefined)
  })

  test("a row still serving, without a reason, stamped before the join, or another chain joined fails", () => {
    Assert.throws(
      () => TerminationSteps.assertEvictionRecorded(membership(Constants.MissedChain, "SERVING"), undefined),
      /ETHEREUM membership is not EVICTED \(got SERVING\)/
    )
    Assert.throws(
      () => TerminationSteps.assertEvictionRecorded({ ...evicted, status_reason: "" }, undefined),
      /status_reason is not populated/
    )
    Assert.throws(
      () => TerminationSteps.assertEvictionRecorded({ ...evicted, updated_at_ms: "50" }, undefined),
      /stamped before the join/
    )
    Assert.throws(
      () => TerminationSteps.assertEvictionRecorded(evicted, membership(Constants.UnservedChain, "SERVING")),
      /has a SOLANA membership it never joined/
    )
  })

  test("an evicted operator still ACTIVE, unterminated and unremitted passes", () => {
    TerminationSteps.assertEvictedOperatorStaysActive(operator("OPERATOR_STATUS_ACTIVE"), new Set())
  })

  test("an evicted operator no longer ACTIVE, terminated or remitted fails", () => {
    Assert.throws(
      () => TerminationSteps.assertEvictedOperatorStaysActive(operator("OPERATOR_STATUS_TERMINATED"), new Set()),
      /status is OPERATOR_STATUS_TERMINATED, not OPERATOR_STATUS_ACTIVE/
    )
    Assert.throws(
      () =>
        TerminationSteps.assertEvictedOperatorStaysActive(operator("OPERATOR_STATUS_ACTIVE", { terminated_at: 5 }), new Set()),
      /must not terminate the operator/
    )
    Assert.throws(
      () =>
        TerminationSteps.assertEvictedOperatorStaysActive(
          operator("OPERATOR_STATUS_ACTIVE"),
          new Set([HarnessConstants.WireChainCode])
        ),
      /must not remit newop's collateral/
    )
  })
})

describe("termination", () => {
  const terminated = operator("OPERATOR_STATUS_TERMINATED", {
    terminated_at: 7,
    status_reason: Constants.GovernanceTerminationReason
  })

  test("a TERMINATED row stamped with the governance reason passes", () => {
    TerminationSteps.assertTerminationRecorded(terminated)
  })

  test("a row not TERMINATED, unstamped, or with another reason fails", () => {
    Assert.throws(
      () => TerminationSteps.assertTerminationRecorded({ ...terminated, status: "OPERATOR_STATUS_ACTIVE" }),
      /not OPERATOR_STATUS_TERMINATED/
    )
    Assert.throws(
      () => TerminationSteps.assertTerminationRecorded({ ...terminated, terminated_at: 0 }),
      /terminated_at not populated/
    )
    Assert.throws(
      () => TerminationSteps.assertTerminationRecorded({ ...terminated, status_reason: "missed" }),
      /does not carry the governance termination reason/
    )
  })

  test("the termination step names the operator by label and resolves its account at run time", async () => {
    const step = TerminationSteps.planTermination(
        "Sysio",
        "terminate",
        "probe",
        {},
        Doomed,
        Constants.GovernanceTerminationReason
      ),
      push = mock.method(Steps.contracts.sysio.opreg, "runTerminate", async () => undefined)
    Assert.deepEqual(step.input, {
      kind: "TerminationSteps.TerminationInput",
      label: Doomed,
      reason: Constants.GovernanceTerminationReason
    })
    Assert.equal(step.runner, TerminationSteps.runTermination)
    await TerminationSteps.runTermination(context({}, "newop.acct"), step.input, signal)
    Assert.deepEqual(push.mock.calls[0].arguments[1], {
      kind: "OpregContractSteps.TerminateInput",
      data: { account: "newop.acct", reason: Constants.GovernanceTerminationReason }
    })
  })

  test("terminating an operator missing from the key store pushes nothing", async () => {
    const push = mock.method(Steps.contracts.sysio.opreg, "runTerminate", async () => undefined)
    await Assert.rejects(
      TerminationSteps.runTermination(
        {
          keyStore: {
            assertOperator: label => {
              throw new Error(`no operator ${label}`)
            }
          }
        },
        { kind: "TerminationSteps.TerminationInput", label: Doomed, reason: "r" },
        signal
      ),
      /no operator newop/
    )
    Assert.equal(push.mock.callCount(), 0)
  })
})

describe("post-eviction epochs", () => {
  const cursors = { [OutpostChainCodename.ETHEREUM]: 3, [OutpostChainCodename.SOLANA]: 40 }

  test("each chain's target is PostEvictionEpochs of its OWN chain past its own start", () => {
    const targets = TerminationSteps.postEvictionTargets(
      {
        [OutpostChainCodename.ETHEREUM]: epochState(OutpostChainCodename.ETHEREUM, 10),
        [OutpostChainCodename.SOLANA]: epochState(OutpostChainCodename.SOLANA, 20)
      },
      cursors
    )
    Assert.deepEqual(targets, {
      [OutpostChainCodename.ETHEREUM]: 10 + Constants.PostEvictionEpochs,
      [OutpostChainCodename.SOLANA]: 40 + Constants.PostEvictionEpochs
    })
  })

  test("a chain without an epochstate row fails with an assertion, not a TypeError", () => {
    Assert.throws(
      () =>
        TerminationSteps.postEvictionTargets(
          { [OutpostChainCodename.ETHEREUM]: epochState(OutpostChainCodename.ETHEREUM, 10) },
          cursors
        ),
      /epochstate has no SOLANA row/
    )
  })

  test("the deadline is the slowest chain's post-eviction epochs plus the final envelope's epoch", () => {
    const epochs = Constants.PostEvictionEpochs + Constants.FinalEnvelopeEpochs
    Assert.equal(
      TerminationSteps.postEvictionDeadlineMs({
        outpostEpochDurationSec: { [OutpostChainCodename.ETHEREUM]: 60, [OutpostChainCodename.SOLANA]: 150 }
      }),
      ProtocolTiming.effectiveEpochsMs(150, epochs)
    )
    Assert.equal(
      TerminationSteps.postEvictionDeadlineMs({
        outpostEpochDurationSec: { [OutpostChainCodename.ETHEREUM]: 90, [OutpostChainCodename.SOLANA]: 30 }
      }),
      ProtocolTiming.effectiveEpochsMs(90, epochs)
    )
  })

  test("the standing operators are every batch operator but the evicted one", () => {
    const standing = TerminationSteps.standingOperators(
      [
        { account: "batchop.a", type: OperatorType.BATCH },
        { account: Doomed, type: OperatorType.BATCH },
        { account: "producer", type: OperatorType.PRODUCER }
      ],
      Doomed
    )
    Assert.deepEqual([...standing], ["batchop.a"])
  })

  test("a chain's published windows are decoded from its own outbound envelope", () => {
    const windows = TerminationSteps.publishedWindows(
      [
        outbound(OutpostChainCodename.ETHEREUM, [[["a"], ["b"]]]),
        outbound(OutpostChainCodename.SOLANA, [[["c"], ["d"], ["e"]], [["f"], ["g"], ["h"]]])
      ],
      OutpostChainCodename.SOLANA
    )
    Assert.deepEqual(windows, [[["c"], ["d"], ["e"]], [["f"], ["g"], ["h"]]])
  })

  test("a chain without an outbound envelope fails; an envelope publishing no group yields none", () => {
    Assert.throws(
      () => TerminationSteps.publishedWindows([outbound(OutpostChainCodename.ETHEREUM, [[["a"]]])], OutpostChainCodename.SOLANA),
      /missing outbound envelope for chain SOLANA/
    )
    Assert.deepEqual(
      TerminationSteps.publishedWindows([outbound(OutpostChainCodename.SOLANA, [])], OutpostChainCodename.SOLANA),
      []
    )
  })

  describe("replacement windows", () => {
    const standing = new Set(["a", "b", "c", "d"]),
      window = [["a", "b", "c"]],
      published = "the published ETHEREUM window"

    test("one full group of standing operators without the evicted one passes", () => {
      TerminationSteps.assertReplacementWindow(published, window, 3, Doomed, standing)
    })

    test("a window holding other than one group fails", () => {
      Assert.throws(
        () => TerminationSteps.assertReplacementWindow("the published SOLANA window", [["a", "b", "c"], ["d", "a", "b"]], 3, Doomed, standing),
        /the published SOLANA window does not hold one group/
      )
      Assert.throws(
        () => TerminationSteps.assertReplacementWindow("the published SOLANA window", [], 3, Doomed, standing),
        /the published SOLANA window does not hold one group/
      )
    })

    test("an unfilled seat, the evicted operator, a repeat or a stranger fails", () => {
      Assert.throws(
        () => TerminationSteps.assertReplacementWindow(published, [["a", "b"]], 3, Doomed, standing),
        /standing operators did not fill every seat of the published ETHEREUM window/
      )
      Assert.throws(
        () => TerminationSteps.assertReplacementWindow(published, [["a", "b", Doomed]], 3, Doomed, standing),
        /the evicted operator re-entered the published ETHEREUM window/
      )
      Assert.throws(
        () => TerminationSteps.assertReplacementWindow(published, [["a", "b", "a"]], 3, Doomed, standing),
        /the published ETHEREUM window repeats an operator/
      )
      Assert.throws(
        () => TerminationSteps.assertReplacementWindow(published, [["a", "b", "x"]], 3, Doomed, standing),
        /the published ETHEREUM window seats an operator that is not standing/
      )
    })
  })
})

describe("the replacement on the missed chain's outpost", () => {
  const Group = ["batchop.a", "batchop.b", "batchop.c"],
    start = { [OutpostChainCodename.ETHEREUM]: 10, [OutpostChainCodename.SOLANA]: 40 },
    targets = TerminationSteps.postEvictionTargets(
      {
        [OutpostChainCodename.ETHEREUM]: epochState(OutpostChainCodename.ETHEREUM, 10),
        [OutpostChainCodename.SOLANA]: epochState(OutpostChainCodename.SOLANA, 20)
      },
      start
    ),
    past = { [OutpostChainCodename.ETHEREUM]: 20, [OutpostChainCodename.SOLANA]: 50 },
    installed = new Map([...Group.map(account => [account, true]), [Doomed, false]]),
    stillSeated = new Map([...Group.map(account => [account, true]), [Doomed, true]]),
    // Newest envelopes that publish no BATCH_OPERATOR_GROUPS: the depot ships the group only with an
    // announcement or a roster, and the announcing envelope may already be pruned.
    silentRows = [outbound(OutpostChainCodename.ETHEREUM, []), outbound(OutpostChainCodename.SOLANA, [])]

  test("the outpost installed the replacement only when it seats every member and not the evicted operator", () => {
    Assert.equal(TerminationSteps.isReplacementInstalled(installed, Group, Doomed), true)
    Assert.equal(TerminationSteps.isReplacementInstalled(stillSeated, Group, Doomed), false)
    Assert.equal(TerminationSteps.isReplacementInstalled(new Map([...installed, ["batchop.c", false]]), Group, Doomed), false)
    Assert.equal(TerminationSteps.isReplacementInstalled(new Map([[Doomed, false]]), Group, Doomed), false)
    Assert.equal(TerminationSteps.isReplacementInstalled(installed, [], Doomed), false)
    Assert.equal(TerminationSteps.isReplacementInstalled(installed, [Doomed, "batchop.a"], Doomed), false)
  })

  test("cursors past their targets with no published group are not enough while the outpost still seats the evicted operator", () => {
    // The vacuous pass: no published window to check, so no group assertion runs at all.
    OutpostChainCodenames.forEach(chain => Assert.deepEqual(TerminationSteps.publishedWindows(silentRows, chain), []))
    Assert.equal(TerminationSteps.isPostEvictionComplete(past, targets, stillSeated, Group, Doomed), false)
    Assert.equal(TerminationSteps.isPostEvictionComplete(past, targets, installed, Group, Doomed), true)
    Assert.equal(TerminationSteps.isPostEvictionComplete(start, targets, installed, Group, Doomed), false)
  })

  describe("awaitPostEvictionEpochs", () => {
    /** A context with the three bootstrapped operators, the evicted one, and silent newest envelopes. */
    function postEvictionContext() {
      return {
        config: {
          batchOperatorCount: Group.length,
          operatorsPerEpoch: null,
          outpostEpochDurationSec: { [OutpostChainCodename.ETHEREUM]: 60, [OutpostChainCodename.SOLANA]: 60 }
        },
        keyStore: {
          assertOperator: () => ({ account: Doomed }),
          operators: [...Group, Doomed].map(account => ({ account, type: OperatorType.BATCH }))
        },
        wire: { getOutboundEnvelopes: async () => ({ rows: silentRows }) }
      }
    }

    /**
     * Run every poll once, serve `seats`, the depot's Ethereum `window` and the cursors (`start`,
     * then `past`), and record the pump. With `failedReads`, every `epochstate` read after the first
     * (the targets') fails, so the pump's snapshot is missing.
     */
    function serve(seats, window = [Group], failedReads = false) {
      mock.method(StepTools, "pollUntil", async (label, predicate) => {
        Assert.ok(await predicate(), `Timed out waiting for: ${label}`)
      })
      let reads = 0
      mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => {
        reads += 1
        if (failedReads && reads > 1) throw new Error("transient")
        return {
          [OutpostChainCodename.ETHEREUM]: { ...epochState(OutpostChainCodename.ETHEREUM, 10), current_batch_op_group: 0, batch_op_groups: window, due_at: "1970-01-01T00:00:00.000", is_paused: false },
          [OutpostChainCodename.SOLANA]: { ...epochState(OutpostChainCodename.SOLANA, 20), current_batch_op_group: 0, due_at: "1970-01-01T00:00:00.000", is_paused: false }
        }
      })
      mock.method(Steps.contracts.sysio.epoch, "runNotetraffic", async () => undefined)
      const cursors = [start, past]
      mock.method(TerminationSteps, "readInboundCursors", async () => cursors.shift() ?? past)
      return mock.method(TerminationSteps, "readEthereumOutpostSeats", async () => seats)
    }

    test("times out while the outpost still seats the evicted operator, though every cursor passed and no group was published", async () => {
      serve(stillSeated)
      await Assert.rejects(TerminationSteps.awaitPostEvictionEpochs(postEvictionContext(), signal), /Timed out waiting for/)
    })

    test("completes once the outpost seats the replacement, reading the group's members and the evicted operator", async () => {
      const seats = serve(installed)
      await TerminationSteps.awaitPostEvictionEpochs(postEvictionContext(), signal)
      Assert.deepEqual(seats.mock.calls[0].arguments[1], [...Group, Doomed])
    })

    test("a depot group of two seats is refused while a standby stands by, though the outpost seats both and no group was published", async () => {
      // The reviewer's case: two seats reach quorum, every cursor passes, and the standby batchop.c is unseated.
      const seats = serve(new Map([["batchop.a", true], ["batchop.b", true], ["batchop.c", false], [Doomed, false]]), [["batchop.a", "batchop.b"]])
      await Assert.rejects(
        TerminationSteps.awaitPostEvictionEpochs(postEvictionContext(), signal),
        /standing operators did not fill every seat of the depot's ETHEREUM window/
      )
      Assert.equal(seats.mock.callCount(), 0)
    })

    test("a depot window seating the evicted operator, a stranger or two groups is refused before the seats are read", async () => {
      const cases = [
        [[["batchop.a", "batchop.b", Doomed]], /the evicted operator re-entered the depot's ETHEREUM window/],
        [[["batchop.a", "batchop.b", "batchop.x"]], /the depot's ETHEREUM window seats an operator that is not standing/],
        [[Group, Group], /the depot's ETHEREUM window does not hold one group/]
      ]
      for (const [window, refusal] of cases) {
        const seats = serve(installed, window)
        await Assert.rejects(TerminationSteps.awaitPostEvictionEpochs(postEvictionContext(), signal), refusal)
        Assert.equal(seats.mock.callCount(), 0)
        mock.restoreAll()
      }
    })

    test("a failed epochstate read polls again without reading the outpost's seats", async () => {
      const seats = serve(installed, [Group], true)
      await Assert.rejects(TerminationSteps.awaitPostEvictionEpochs(postEvictionContext(), signal), /Timed out waiting for/)
      Assert.equal(seats.mock.callCount(), 0)
    })

    test("a cancelled wait reads nothing", async () => {
      const seats = serve(installed),
        controller = new AbortController()
      controller.abort()
      await Assert.rejects(TerminationSteps.awaitPostEvictionEpochs(postEvictionContext(), controller.signal), { name: "AbortError" })
      Assert.equal(seats.mock.callCount(), 0)
    })
  })
})
