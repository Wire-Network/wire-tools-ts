const Assert = require("node:assert/strict")
const { test, describe, beforeEach, afterEach, mock } = require("node:test")

const { SlugName, SysioContracts } = require("@wireio/sdk-core")
const { OutpostChainCodename } = require("@wireio/cluster-tool-shared")
const {
  EthereumFundingTool,
  EthereumRoundTripScenario,
  ManagedProcess,
  NodeConfig,
  OutputStore,
  ProtocolTiming,
  Report,
  SolanaOutpostProgramTool,
  SolanaOutpostTarget,
  Steps,
  WireEconomicClockTool,
  WireSyndicationTool
} = require("@wireio/cluster-tool")
const StepTools = require("@wireio/cluster-tool/lib/cjs/orchestration/StepTools.js")

const { DepotPacedEpochsSteps } = require("../lib/steps/DepotPacedEpochsSteps.js")
const {
  DepotPacedEpochsScenarioConstants: Constants
} = require("../lib/DepotPacedEpochsScenarioConstants.js")

const { SysioContractName, SysioMsgchChainkind, SysioSyndItemKind } = SysioContracts,
  signal = new AbortController().signal,
  Ethereum = OutpostChainCodename.ETHEREUM,
  Solana = OutpostChainCodename.SOLANA,
  Durations = { [Ethereum]: 60, [Solana]: 30 },
  Config = { outpostEpochDurationSec: Durations, economicEpochDurationSec: 120 },
  /** The fixture clock: every time is an offset from it. */
  BaseMs = Date.UTC(2026, 10, 25, 0, 0, 0),
  Member = "batchop.a",
  Group = [Member, "batchop.b", "batchop.c"],
  /** The group the due epoch announced: its own strict majority also records the traffic. */
  NextGroup = ["batchop.d", "batchop.e", "batchop.f"],
  /** The member's group's other seats, which the flow holds. */
  HeldSeats = ["batchop.b", "batchop.c"],
  Winner = "aa".repeat(32),
  Other = "bb".repeat(32)

afterEach(() => mock.restoreAll())

/** A chain stamp (zone-less UTC) for epoch ms, as the RPC renders it. */
function stamp(ms) {
  return new Date(ms).toISOString().replace("Z", "")
}

/** One chain's consensus reading: idle and decided unless told otherwise. */
function consensus(epochIndex, overrides = {}) {
  return {
    epochIndex,
    epochStartMs: BaseMs,
    trafficSinceMs: 0,
    dueAtMs: 0,
    paused: false,
    decided: true,
    ...overrides
  }
}

/** Every chain's consensus reading. */
function readings(ethereum, solana) {
  return { [Ethereum]: ethereum, [Solana]: solana }
}

/** A clock reading at `headMs` and economic epoch `economicEpochIndex`. */
function clock(headMs, economicEpochIndex, ethereum = consensus(4), solana = consensus(2)) {
  return {
    economicEpochIndex,
    economicEpochStartMs: headMs,
    economicNextEpochStartMs: headMs + 120_000,
    consensus: readings(ethereum, solana),
    headBlockTimeMs: headMs
  }
}

/** An idle window: four readings, three economic epochs opened, 260 s apart end to end. */
function idleObservation(lastEthereum = consensus(4)) {
  return {
    start: clock(BaseMs, 5),
    ticks: [clock(BaseMs + 20_000, 6), clock(BaseMs + 140_000, 7), clock(BaseMs + 260_000, 8, lastEthereum)]
  }
}

/** A `qreports` row: `account`'s backlog report of `chain` in `epochIndex`. */
function report(account, epochIndex = 4, oldestMs = BaseMs + 100_000, pending = 3, chain = Ethereum) {
  return {
    chain_code: String(SlugName.from(chain)),
    account,
    epoch_index: epochIndex,
    pending_count: pending,
    oldest_pending_at: stamp(oldestMs)
  }
}

/**
 * A due observation of Ethereum epoch 4, its traffic since `trafficSinceMs`, due 30 s later, with
 * the epoch-4 reports of a strict majority on duty read in the same poll.
 */
function dueObservation(trafficSinceMs = BaseMs + 100_000, observedAtMs = trafficSinceMs + 15_000) {
  return {
    reading: consensus(4, { trafficSinceMs, dueAtMs: trafficSinceMs + 30_000 }),
    observedAtMs,
    group: Group,
    nextGroup: NextGroup,
    reports: [report("batchop.b"), report("batchop.c")]
  }
}

/** An `envelopes` row: `account`'s delivery of `chain`'s `epochIndex`. */
function envelope(account, epochIndex, receivedMs, checksum = Winner, chain = Ethereum) {
  return {
    id: 1,
    chain_code: String(SlugName.from(chain)),
    epoch_index: epochIndex,
    batch_op_name: account,
    chain_kind: SysioMsgchChainkind.CHAIN_KIND_EVM,
    checksum,
    raw_data: "",
    received_at: stamp(receivedMs)
  }
}

/** An `envlog` row of `chain`'s `epochIndex`: inbound (outpost → depot) unless told otherwise. */
function envelopeLog(epochIndex, emittedMs, inbound = true, chain = Ethereum) {
  const outpost = { kind: "CHAIN_KIND_EVM", id: { value: 31337 } },
    depot = { kind: "CHAIN_KIND_WIRE", id: { value: 1 } }
  return {
    id: 1,
    chain_code: String(SlugName.from(chain)),
    chain_seq: 1,
    endpoints: inbound ? { start: outpost, end: depot } : { start: depot, end: outpost },
    epoch_index: epochIndex,
    checksum: Winner,
    emitted_at: stamp(emittedMs)
  }
}

/** A `dellog` row: `account`'s hit or miss of `chain`'s `epoch`. */
function delivery(account, epoch, delivered = true, chain = Ethereum, tsMs = 1) {
  return { log_id: 1, account, chain_code: chain, epoch, delivered, ts_ms: String(tsMs) }
}

/** An idle `epochstate` row: `chain` at `epochIndex`, its window `groups` (its one group), `nextGroup` announced. */
function epochState(epochIndex, groups = [Group], nextGroup = [], chain = Ethereum) {
  return {
    chain_code: String(SlugName.from(chain)),
    current_epoch_index: epochIndex,
    current_epoch_start: stamp(BaseMs),
    traffic_since: stamp(0),
    due_at: stamp(0),
    current_batch_op_group: 0,
    batch_op_groups: groups,
    is_paused: false,
    previous_group: [],
    next_group: nextGroup
  }
}

/** An `outpcons` row recording the accepted winner of `chain`'s `epochIndex`. */
function outpostConsensus(epochIndex, winningChecksum = Winner, chain = Ethereum) {
  return {
    chain_code: String(SlugName.from(chain)),
    epoch_index: epochIndex,
    consensus_reached: true,
    winning_checksum: winningChecksum,
    envelope_digest: "",
    message_tip: "",
    previous_epoch_index: epochIndex - 1,
    previous_winning_checksum: Other
  }
}

/** A build context over the fixture config, resolving every label to `account`. */
function context(outputs = new OutputStore(), extra = {}, account = Member) {
  return { config: Config, keyStore: { assertOperator: () => ({ account }) }, outputs, ...extra }
}

/** A `ctx.wire` whose `getSysioContract(name).tables.<table>.queryAll()` returns `tables[table]`. */
function wireOf(tables, extra = {}) {
  return {
    getSysioContract: () => ({
      tables: Object.fromEntries(
        Object.entries(tables).map(([table, rows]) => [
          table,
          { queryAll: async () => rows, query: async () => ({ rows, more: false }) }
        ])
      )
    }),
    ...extra
  }
}

/** Make every poll evaluate its read once: one that holds returns, one that does not fails with the poll's label. */
function pollOnce() {
  mock.method(StepTools, "pollUntil", async (label, predicate) => {
    Assert.ok(await predicate(), `Timed out waiting for: ${label}`)
  })
  mock.method(StepTools, "pollFor", async (label, read) => {
    const value = await read()
    Assert.ok(value != null, `Timed out waiting for: ${label}`)
    return value
  })
}

/** Record the keep-due pump: every chain's `epochstate` at `states`, each `notetraffic` captured. */
function recordPump(states) {
  mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => states)
  const push = mock.method(Steps.contracts.sysio.epoch, "runNotetraffic", async () => undefined)
  return () => push.mock.calls.map(call => call.arguments[1].data.chain_code)
}

describe("pure rules", () => {
  test("a strict majority is more than half of the seats", () => {
    Assert.deepEqual(
      [1, 2, 3, 4, 5, 6, 7].map(DepotPacedEpochsSteps.strictMajorityOf),
      [1, 2, 2, 3, 3, 4, 4]
    )
  })

  test("the idle window awaits enough economic epochs to span three of the longest minimum from any start", () => {
    const epochs = DepotPacedEpochsSteps.idleEconomicEpochs(Config)
    Assert.equal(epochs, 3)
    // n epochs opened span more than n - 1 economic durations.
    Assert.ok((epochs - 1) * Config.economicEpochDurationSec >= Constants.IdleWindowMinimums * Durations[Ethereum])
    Assert.equal(DepotPacedEpochsSteps.idleEconomicEpochs({ ...Config, economicEpochDurationSec: 60 }), 4)
  })

  test("the advance slack is one relay poll, its tick and two blocks", () => {
    Assert.equal(DepotPacedEpochsSteps.advanceSlackMs(60), 2_500 + 1_000 + 2 * ProtocolTiming.BlockIntervalMs)
    Assert.equal(DepotPacedEpochsSteps.advanceSlackMs(30), 1_250 + 1_000 + 2 * ProtocolTiming.BlockIntervalMs)
    // A poll never comes faster than a second.
    Assert.equal(DepotPacedEpochsSteps.advanceSlackMs(10), 1_000 + 1_000 + 2 * ProtocolTiming.BlockIntervalMs)
  })

  test("each chain's newest outbound envelope is its highest retained epoch, 0 without one", () => {
    const rows = [
      { chain_code: String(SlugName.from(Ethereum)), epoch_index: 5 },
      { chain_code: String(SlugName.from(Ethereum)), epoch_index: 7 },
      { chain_code: String(SlugName.from(Ethereum)), epoch_index: 6 }
    ]
    Assert.deepEqual(DepotPacedEpochsSteps.newestOutboundEpochs(rows), { [Ethereum]: 7, [Solana]: 0 })
    Assert.deepEqual(DepotPacedEpochsSteps.newestOutboundEpochs([]), { [Ethereum]: 0, [Solana]: 0 })
  })

  test("the group on duty is the chain's one group; the next epoch's is the announced group when there is one", () => {
    Assert.deepEqual(DepotPacedEpochsSteps.groupOnDuty(epochState(4)), Group)
    Assert.deepEqual(DepotPacedEpochsSteps.announcedGroup(epochState(4)), [])
    Assert.deepEqual(DepotPacedEpochsSteps.groupOnDutyNext(epochState(4)), Group)
    Assert.deepEqual(DepotPacedEpochsSteps.announcedGroup(epochState(4, [Group], NextGroup)), NextGroup)
    Assert.deepEqual(DepotPacedEpochsSteps.groupOnDutyNext(epochState(4, [Group], NextGroup)), NextGroup)
    // An unseated schedule, or no row, has no group.
    Assert.equal(DepotPacedEpochsSteps.groupOnDuty(epochState(4, [])), undefined)
    Assert.equal(DepotPacedEpochsSteps.groupOnDutyNext(undefined), undefined)
    Assert.deepEqual(DepotPacedEpochsSteps.announcedGroup(undefined), [])
  })

  test("every seat but the member's is held, so the member alone is short of a strict majority", () => {
    Assert.equal(DepotPacedEpochsSteps.heldSeatCount(3), 2)
    Assert.equal(DepotPacedEpochsSteps.heldSeatCount(7), 6)
    Assert.throws(() => DepotPacedEpochsSteps.heldSeatCount(1), /the member's seat alone is a strict majority/)
  })
})

describe("idle", () => {
  test("every chain idle, decided and still through the window passes and returns the span", () => {
    Assert.equal(DepotPacedEpochsSteps.assertIdleObservation(idleObservation(), Durations), 260_000)
  })

  test("a chain that moved, had traffic, was undecided or paused fails", () => {
    ;[
      [consensus(5), /the idle ETHEREUM chain moved from epoch 4 to 5/],
      [consensus(4, { trafficSinceMs: BaseMs, dueAtMs: BaseMs + 60_000 }), /the ETHEREUM chain had traffic/],
      [consensus(4, { decided: false }), /the ETHEREUM epoch 4 was undecided/],
      [consensus(4, { paused: true }), /the ETHEREUM chain was paused/]
    ].forEach(([last, message]) =>
      Assert.throws(() => DepotPacedEpochsSteps.assertIdleObservation(idleObservation(last), Durations), message)
    )
  })

  test("a window under three of the longest minimum, or with no economic epoch, fails", () => {
    const short = { start: clock(BaseMs, 5), ticks: [clock(BaseMs + 120_000, 6)] },
      frozen = { start: clock(BaseMs, 5), ticks: [clock(BaseMs + 200_000, 5)] }
    Assert.throws(() => DepotPacedEpochsSteps.assertIdleObservation(short, Durations), /the idle window spans 120000 ms, under 180000 ms/)
    Assert.throws(() => DepotPacedEpochsSteps.assertIdleObservation(frozen, Durations), /the economic clock stayed at epoch 5/)
  })

  test("unchanged streams pass; a new envelope or a moved outpost cursor fails", () => {
    const before = { outboundEpoch: { [Ethereum]: 4, [Solana]: 2 }, outpostCursor: { [Ethereum]: 5, [Solana]: 3 } }
    DepotPacedEpochsSteps.assertStreamsUnchanged(before, structuredClone(before))
    Assert.throws(
      () => DepotPacedEpochsSteps.assertStreamsUnchanged(before, { ...before, outboundEpoch: { [Ethereum]: 5, [Solana]: 2 } }),
      /the depot built a ETHEREUM envelope for epoch 5 while the chain was idle/
    )
    Assert.throws(
      () => DepotPacedEpochsSteps.assertStreamsUnchanged(before, { ...before, outpostCursor: { [Ethereum]: 5, [Solana]: 4 } }),
      /the SOLANA outpost's inbound cursor moved from 3 to 4/
    )
  })

  test("runRecordOppStreams stores the depot's newest envelopes and both outposts' cursors", async () => {
    mock.method(EthereumRoundTripScenario, "readInboundEpoch", async () => 5n)
    mock.method(SolanaOutpostTarget, "resolve", () => ({
      programId: "program",
      solanaPath: "/wire-solana",
      connection: { getAccountInfo: async () => ({ data: Buffer.from("config") }) }
    }))
    mock.method(SolanaOutpostProgramTool, "derivePda", () => ({ toBase58: () => "config-pda" }))
    const decode = mock.fn(() => ({ nextEpochIndex: 3 }))
    mock.method(SolanaOutpostProgramTool, "loadReadOnlyProgram", () => ({ coder: { accounts: { decode } } }))
    const ctx = context(new OutputStore(), {
      wire: wireOf({ outenvelopes: [{ chain_code: String(SlugName.from(Ethereum)), epoch_index: 4 }] })
    })
    await DepotPacedEpochsSteps.runRecordOppStreams(ctx, { kind: "DepotPacedEpochsSteps.RecordOppStreamsInput", snapshotName: "s" }, signal)
    Assert.deepEqual(ctx.outputs.assert(DepotPacedEpochsSteps.streamSnapshotKey("s")), {
      outboundEpoch: { [Ethereum]: 4, [Solana]: 0 },
      outpostCursor: { [Ethereum]: 5, [Solana]: 3 }
    })
    Assert.equal(decode.mock.calls[0].arguments[0], DepotPacedEpochsSteps.OutpostConfigAccountName)
  })

  test("a Solana outpost without an OutpostConfig fails the cursor read", async () => {
    mock.method(SolanaOutpostTarget, "resolve", () => ({
      programId: "program",
      connection: { getAccountInfo: async () => null }
    }))
    mock.method(SolanaOutpostProgramTool, "derivePda", () => ({ toBase58: () => "config-pda" }))
    await Assert.rejects(DepotPacedEpochsSteps.readSolanaInboundCursor(context()), /the Solana OutpostConfig config-pda does not exist/)
  })

  test("runVerifyIdle reads the observation and both snapshots back", async () => {
    const streams = { outboundEpoch: { [Ethereum]: 4, [Solana]: 2 }, outpostCursor: { [Ethereum]: 5, [Solana]: 3 } },
      outputs = new OutputStore()
        .set(WireEconomicClockTool.observationKey("w"), idleObservation())
        .set(DepotPacedEpochsSteps.streamSnapshotKey("a"), streams)
        .set(DepotPacedEpochsSteps.streamSnapshotKey("b"), streams),
      input = {
        kind: "DepotPacedEpochsSteps.VerifyIdleInput",
        observationName: "w",
        fromSnapshotName: "a",
        toSnapshotName: "b"
      }
    await DepotPacedEpochsSteps.runVerifyIdle(context(outputs), input, signal)
    outputs.set(WireEconomicClockTool.observationKey("w"), idleObservation(consensus(5)))
    await Assert.rejects(DepotPacedEpochsSteps.runVerifyIdle(context(outputs), input, signal), /moved from epoch 4 to 5/)
  })
})

describe("traffic", () => {
  test("a chain's backlog reports of one epoch are its rows of that epoch only", () => {
    const rows = [report("batchop.b"), report("batchop.c", 5), report("batchop.d", 4, BaseMs, 3, Solana), report("batchop.e")]
    Assert.deepEqual(DepotPacedEpochsSteps.epochBacklogReports(rows, Ethereum, 4), [rows[0], rows[3]])
    Assert.deepEqual(DepotPacedEpochsSteps.epochBacklogReports(rows, Ethereum, 5), [rows[1]])
    Assert.deepEqual(DepotPacedEpochsSteps.epochBacklogReports(rows, Solana, 5), [])
  })

  test("a strict majority of the seats reporting, dated by its oldest message, passes", () => {
    const due = dueObservation()
    DepotPacedEpochsSteps.assertBacklogMajority([report("batchop.b"), report("batchop.c")], due, Ethereum)
    // The m-th smallest is the traffic: a third report with a later oldest does not move it.
    DepotPacedEpochsSteps.assertBacklogMajority(
      [report("batchop.b"), report("batchop.c"), report(Member, 4, BaseMs + 110_000)],
      due,
      Ethereum
    )
  })

  test("reports outside the groups, of another epoch or chain, or with nothing pending do not count", () => {
    const due = dueObservation()
    ;[
      [report("batchop.b"), report("batchop.x")],
      [report("batchop.b"), report("batchop.c", 3)],
      [report("batchop.b"), report("batchop.c", 4, BaseMs + 100_000, 0)],
      [report("batchop.b"), report("batchop.c", 4, BaseMs + 100_000, 3, Solana)]
    ].forEach(rows =>
      Assert.throws(
        () => DepotPacedEpochsSteps.assertBacklogMajority(rows, due, Ethereum),
        /1 of the 3 seats on duty and 0 of the 3 seats next reported the ETHEREUM backlog in epoch 4: neither is a strict majority/
      )
    )
  })

  test("the announced group's own strict majority passes, dated by its oldest message", () => {
    DepotPacedEpochsSteps.assertBacklogMajority([report("batchop.d"), report("batchop.e")], dueObservation(), Ethereum)
    // Without an announced group, the group on duty alone counts.
    DepotPacedEpochsSteps.assertBacklogMajority(
      [report("batchop.b"), report("batchop.c")],
      { ...dueObservation(), nextGroup: undefined },
      Ethereum
    )
  })

  test("one seat of each group is no majority of either", () => {
    Assert.throws(
      () => DepotPacedEpochsSteps.assertBacklogMajority([report("batchop.b"), report("batchop.d")], dueObservation(), Ethereum),
      /1 of the 3 seats on duty and 1 of the 3 seats next reported the ETHEREUM backlog in epoch 4: neither is a strict majority/
    )
  })

  test("with both groups at a majority, the traffic dates from the earlier majority's message", () => {
    const rows = [
      report("batchop.b"),
      report("batchop.c"),
      report("batchop.d", 4, BaseMs + 90_000),
      report("batchop.e", 4, BaseMs + 90_000)
    ]
    DepotPacedEpochsSteps.assertBacklogMajority(rows, dueObservation(BaseMs + 90_000), Ethereum)
    Assert.throws(
      () => DepotPacedEpochsSteps.assertBacklogMajority(rows, dueObservation(), Ethereum),
      /not the oldest pending message a majority reported/
    )
  })

  test("traffic dated other than the majority's oldest message fails", () => {
    Assert.throws(
      () =>
        DepotPacedEpochsSteps.assertBacklogMajority(
          [report("batchop.b", 4, BaseMs + 90_000), report("batchop.c", 4, BaseMs + 95_000)],
          dueObservation(),
          Ethereum
        ),
      /the ETHEREUM traffic dates from .*, not the oldest pending message a majority reported/
    )
  })

  test("an advance at or within the slack of due passes; early, late or skipped fails", () => {
    const due = dueObservation(),
      dueAtMs = due.reading.dueAtMs,
      slackMs = DepotPacedEpochsSteps.advanceSlackMs(60)
    DepotPacedEpochsSteps.assertTimelyAdvance(due, consensus(5, { epochStartMs: dueAtMs }), 60, Ethereum)
    DepotPacedEpochsSteps.assertTimelyAdvance(due, consensus(5, { epochStartMs: dueAtMs + slackMs }), 60, Ethereum)
    Assert.throws(
      () => DepotPacedEpochsSteps.assertTimelyAdvance(due, consensus(5, { epochStartMs: dueAtMs - 1 }), 60, Ethereum),
      /opened at .*, before it was due at/
    )
    Assert.throws(
      () => DepotPacedEpochsSteps.assertTimelyAdvance(due, consensus(5, { epochStartMs: dueAtMs + slackMs + 1 }), 60, Ethereum),
      /the ETHEREUM epoch 5 opened at .*, after/
    )
    Assert.throws(
      () => DepotPacedEpochsSteps.assertTimelyAdvance(due, consensus(6, { epochStartMs: dueAtMs }), 60, Ethereum),
      /moved from epoch 4 to 6, not once/
    )
  })

  test("traffic recorded after its due time allows the advance one slack after it was observed", () => {
    const due = dueObservation(BaseMs + 100_000, BaseMs + 140_000),
      openedMs = due.observedAtMs + DepotPacedEpochsSteps.advanceSlackMs(60)
    DepotPacedEpochsSteps.assertTimelyAdvance(due, consensus(5, { epochStartMs: openedMs }), 60, Ethereum)
  })

  test("other chains held at the snapshot pass; one that moved fails", () => {
    const before = { [Ethereum]: 4, [Solana]: 2 }
    DepotPacedEpochsSteps.assertOtherChainsHeld(before, readings(consensus(5), consensus(2)), Ethereum)
    Assert.throws(
      () => DepotPacedEpochsSteps.assertOtherChainsHeld(before, readings(consensus(5), consensus(3)), Ethereum),
      /the SOLANA chain moved from epoch 2 to 3 on ETHEREUM traffic/
    )
  })

  test("the burst in the one epoch after the due one passes; a split burst or a second advance fails", () => {
    const item = (epoch_index, pubkey = "holder") => ({
        pubkey,
        epoch_index,
        kind: "SYNDICATION",
        amount: "10000000",
        remaining: "10000000"
      }),
      due = dueObservation()
    DepotPacedEpochsSteps.assertBurstInOneEpoch([item(5), item(5), item(5), item(5, "other")], "holder", 3, due, consensus(5))
    Assert.throws(
      () => DepotPacedEpochsSteps.assertBurstInOneEpoch([item(5), item(5)], "holder", 3, due, consensus(5)),
      /2 of the 3 syndications landed in depot epoch 5/
    )
    Assert.throws(
      () => DepotPacedEpochsSteps.assertBurstInOneEpoch([item(5), item(5), item(5)], "holder", 3, due, consensus(6)),
      /moved from epoch 4 to 6, not once/
    )
  })

  test("runAwaitChainDue stores the reading, its head, both groups and that epoch's reports from one poll", async () => {
    pollOnce()
    const { reading: due } = dueObservation(),
      snapshot = { [Ethereum]: epochState(4, [Group], NextGroup), [Solana]: epochState(2, [], [], Solana) },
      states = mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => snapshot),
      read = mock.method(WireEconomicClockTool, "readConsensusReadings", async () => readings(due, consensus(2)))
    mock.method(Steps.contracts.sysio.epoch, "readEpochConfigs", async () => ({
      [Ethereum]: { epoch_duration_sec: 60, traffic_wait_sec: 30 }
    }))
    const qreports = [report("batchop.b"), report("batchop.c"), report("batchop.d", 3), report("batchop.e", 4, BaseMs, 3, Solana)],
      ctx = context(new OutputStore(), {
        wire: wireOf({ qreports }, { getInfo: async () => ({ head_block_time: stamp(BaseMs + 5_000) }) })
      })
    await DepotPacedEpochsSteps.runAwaitChainDue(ctx, { kind: "DepotPacedEpochsSteps.ChainInput", chain: Ethereum }, signal)
    Assert.deepEqual(ctx.outputs.assert(DepotPacedEpochsSteps.dueObservationKey(Ethereum)), {
      reading: due,
      observedAtMs: BaseMs + 5_000,
      group: Group,
      nextGroup: NextGroup,
      reports: [qreports[0], qreports[1]]
    })
    // The reading was taken off the very epochstate read the groups came from.
    Assert.equal(states.mock.callCount(), 1)
    Assert.equal(read.mock.calls[0].arguments[1], snapshot)
  })

  test("runAwaitChainDue cannot mix epochs when the chain advances between reads", async () => {
    pollOnce()
    // Epoch 4 is the one with traffic; any later epochstate read would find epoch 5, its groups
    // shifted, and its reports replacing epoch 4's.
    const epoch4 = { [Ethereum]: epochState(4, [Group], NextGroup), [Solana]: epochState(2, [], [], Solana) },
      epoch5 = { [Ethereum]: epochState(5, [NextGroup]), [Solana]: epochState(2, [], [], Solana) },
      served = [epoch4, epoch5],
      states = mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => served.shift() ?? epoch5),
      { reading: due } = dueObservation()
    mock.method(WireEconomicClockTool, "readConsensusReadings", async (_ctx, snapshot) =>
      readings(snapshot[Ethereum].current_epoch_index === 4 ? due : consensus(5), consensus(2))
    )
    const separateRead = mock.method(Steps.contracts.sysio.epoch, "readEpochState", async () => epoch5[Ethereum])
    mock.method(Steps.contracts.sysio.epoch, "readEpochConfigs", async () => ({
      [Ethereum]: { epoch_duration_sec: 60, traffic_wait_sec: 30 }
    }))
    const qreports = [report("batchop.b"), report("batchop.c"), report("batchop.e", 5)],
      ctx = context(new OutputStore(), {
        wire: wireOf({ qreports }, { getInfo: async () => ({ head_block_time: stamp(BaseMs + 5_000) }) })
      })
    await DepotPacedEpochsSteps.runAwaitChainDue(ctx, { kind: "DepotPacedEpochsSteps.ChainInput", chain: Ethereum }, signal)
    const observed = ctx.outputs.assert(DepotPacedEpochsSteps.dueObservationKey(Ethereum))
    Assert.equal(observed.reading.epochIndex, 4)
    Assert.deepEqual([observed.group, observed.nextGroup], [Group, NextGroup])
    Assert.deepEqual(observed.reports, [qreports[0], qreports[1]])
    Assert.equal(states.mock.callCount(), 1)
    Assert.equal(separateRead.mock.callCount(), 0)
    // The stored evidence scores epoch 4's majority against epoch 4's groups.
    DepotPacedEpochsSteps.assertBacklogMajority(observed.reports, observed, Ethereum)
  })

  test("runAwaitChainDue fails while the chain is idle, and on a due_at off the rule", async () => {
    pollOnce()
    mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => ({
      [Ethereum]: epochState(4, [Group], NextGroup),
      [Solana]: epochState(2, [], [], Solana)
    }))
    const read = mock.method(WireEconomicClockTool, "readConsensusReadings", async () => readings(consensus(4), consensus(2)))
    mock.method(Steps.contracts.sysio.epoch, "readEpochConfigs", async () => ({
      [Ethereum]: { epoch_duration_sec: 60, traffic_wait_sec: 30 }
    }))
    const ctx = context(new OutputStore(), {
        wire: wireOf({ qreports: [report("batchop.b"), report("batchop.c")] }, { getInfo: async () => ({ head_block_time: stamp(BaseMs) }) })
      }),
      input = { kind: "DepotPacedEpochsSteps.ChainInput", chain: Ethereum }
    await Assert.rejects(DepotPacedEpochsSteps.runAwaitChainDue(ctx, input, signal), /Timed out waiting for: the ETHEREUM chain has traffic/)
    read.mock.mockImplementation(async () =>
      readings(consensus(4, { trafficSinceMs: BaseMs, dueAtMs: BaseMs + 60_000 * 3 }), consensus(2))
    )
    await Assert.rejects(DepotPacedEpochsSteps.runAwaitChainDue(ctx, input, signal), /is not due at the later of its start/)
  })

  test("runVerifyBacklogReports checks the observation's own epoch reports, never a later read", async () => {
    const outputs = new OutputStore().set(DepotPacedEpochsSteps.dueObservationKey(Ethereum), dueObservation()),
      input = { kind: "DepotPacedEpochsSteps.ChainInput", chain: Ethereum },
      // The live table now holds the next epoch's reports in their place: a read would fail.
      laterReports = wireOf({ qreports: [report("batchop.b", 5), report("batchop.c", 5)] })
    await DepotPacedEpochsSteps.runVerifyBacklogReports(context(outputs, { wire: laterReports }), input, signal)
    outputs.set(DepotPacedEpochsSteps.dueObservationKey(Ethereum), { ...dueObservation(), reports: [report("batchop.b")] })
    await Assert.rejects(
      DepotPacedEpochsSteps.runVerifyBacklogReports(
        context(outputs, { wire: wireOf({ qreports: [report("batchop.b"), report("batchop.c")] }) }),
        input,
        signal
      ),
      /1 of the 3 seats on duty and 0 of the 3 seats next reported/
    )
  })

  test("runAwaitDueAdvance checks the advance and the other chain against the snapshot", async () => {
    pollOnce()
    const due = dueObservation(),
      outputs = new OutputStore()
        .set(DepotPacedEpochsSteps.dueObservationKey(Ethereum), due)
        .set(Steps.epochAdvance.epochIndicesKey("before"), { [Ethereum]: 4, [Solana]: 2 }),
      input = { kind: "DepotPacedEpochsSteps.AwaitDueAdvanceInput", chain: Ethereum, beforeSnapshotName: "before" },
      read = mock.method(WireEconomicClockTool, "readConsensusReadings", async () =>
        readings(consensus(5, { epochStartMs: due.reading.dueAtMs + 1_000 }), consensus(2))
      )
    await DepotPacedEpochsSteps.runAwaitDueAdvance(context(outputs), input, signal)
    read.mock.mockImplementation(async () => readings(consensus(4), consensus(2)))
    await Assert.rejects(DepotPacedEpochsSteps.runAwaitDueAdvance(context(outputs), input, signal), /advances past epoch 4/)
    read.mock.mockImplementation(async () =>
      readings(consensus(5, { epochStartMs: due.reading.dueAtMs + 1_000 }), consensus(3))
    )
    await Assert.rejects(DepotPacedEpochsSteps.runAwaitDueAdvance(context(outputs), input, signal), /SOLANA chain moved from epoch 2 to 3/)
  })

  test("runVerifyBurstInOneEpoch reads the pair's items of the epoch after the due one", async () => {
    mock.method(EthereumFundingTool, "compressedPubkey", () => "0xholder")
    const items = mock.method(WireSyndicationTool, "readItems", async () =>
      [5, 5, 5].map(epoch_index => ({ pubkey: "holder", epoch_index, kind: SysioSyndItemKind.SYNDICATION }))
    )
    mock.method(WireEconomicClockTool, "readConsensusReadings", async () => readings(consensus(5), consensus(2)))
    const outputs = new OutputStore().set(DepotPacedEpochsSteps.dueObservationKey(Ethereum), dueObservation())
    await DepotPacedEpochsSteps.runVerifyBurstInOneEpoch(
      context(outputs),
      { kind: "DepotPacedEpochsSteps.VerifyBurstInOneEpochInput", walletName: "w", count: 3 },
      signal
    )
    Assert.deepEqual(items.mock.calls[0].arguments.slice(1), [Ethereum, "LIQETH", 5])
  })
})

describe("majority and a late delivery", () => {
  const duty = { epochIndex: 5, group: Group, heldSeats: HeldSeats },
    secondMs = BaseMs + 8_000

  test("two of three seats, the winner's bytes, accepted with the second delivery, passes", () => {
    DepotPacedEpochsSteps.assertMajorityDecision(
      [envelope("batchop.b", 5, BaseMs + 5_000), envelope("batchop.c", 5, secondMs)],
      [envelopeLog(5, BaseMs + 1_000, false), envelopeLog(5, secondMs), envelopeLog(4, BaseMs - 60_000)],
      duty,
      Member,
      Winner,
      Ethereum
    )
  })

  test("a bucket that is not the majority, holds the stopped member or another envelope, fails", () => {
    const log = [envelopeLog(5, secondMs)]
    Assert.throws(
      () =>
        DepotPacedEpochsSteps.assertMajorityDecision(
          [envelope("batchop.b", 5, BaseMs), envelope("batchop.c", 5, BaseMs), envelope(Member, 5, secondMs)],
          log,
          duty,
          Member,
          Winner,
          Ethereum
        ),
      /holds 3 deliveries, not the 2 of 3 seats a strict majority needs/
    )
    Assert.throws(
      () =>
        DepotPacedEpochsSteps.assertMajorityDecision(
          [envelope("batchop.b", 5, BaseMs), envelope(Member, 5, secondMs)],
          log,
          duty,
          Member,
          Winner,
          Ethereum
        ),
      /the stopped batchop.a delivered the ETHEREUM epoch 5/
    )
    Assert.throws(
      () =>
        DepotPacedEpochsSteps.assertMajorityDecision(
          [envelope("batchop.b", 5, BaseMs), envelope("batchop.c", 5, secondMs, Other)],
          log,
          duty,
          Member,
          Winner,
          Ethereum
        ),
      /differs from its accepted envelope/
    )
  })

  test("an acceptance missing or not with the last delivery fails", () => {
    const bucket = [envelope("batchop.b", 5, BaseMs + 5_000), envelope("batchop.c", 5, secondMs)]
    Assert.throws(
      () => DepotPacedEpochsSteps.assertMajorityDecision(bucket, [envelopeLog(5, secondMs, false)], duty, Member, Winner, Ethereum),
      /has 0 inbound envlog rows/
    )
    Assert.throws(
      () => DepotPacedEpochsSteps.assertMajorityDecision(bucket, [envelopeLog(5, secondMs + 500)], duty, Member, Winner, Ethereum),
      /was accepted at .*, not with its last delivery/
    )
  })

  test("a late delivery of the winner's bytes inside the window passes; outside it or different fails", () => {
    const windowStartMs = BaseMs + 60_000
    DepotPacedEpochsSteps.assertLateDelivery(envelope(Member, 5, windowStartMs), Winner, windowStartMs, 30, Ethereum)
    DepotPacedEpochsSteps.assertLateDelivery(envelope(Member, 5, windowStartMs + 29_500), Winner, windowStartMs, 30, Ethereum)
    Assert.throws(
      () => DepotPacedEpochsSteps.assertLateDelivery(envelope(Member, 5, windowStartMs - 500), Winner, windowStartMs, 30, Ethereum),
      /before the next epoch opened: it was not late/
    )
    Assert.throws(
      () => DepotPacedEpochsSteps.assertLateDelivery(envelope(Member, 5, windowStartMs + 30_000), Winner, windowStartMs, 30, Ethereum),
      /after the late window closed/
    )
    Assert.throws(
      () => DepotPacedEpochsSteps.assertLateDelivery(envelope(Member, 5, windowStartMs, Other), Winner, windowStartMs, 30, Ethereum),
      /late ETHEREUM delivery differs from the accepted envelope/
    )
  })

  test("books closed after the late window and before the next epoch could advance pass; inside it or later fail", () => {
    const windowStartMs = BaseMs + 60_000,
      closedAt = tsMs => delivery(Member, 5, true, Ethereum, tsMs)
    DepotPacedEpochsSteps.assertBooksClosedAfterLateWindow(closedAt(windowStartMs + 30_000), windowStartMs, 30, 60, Ethereum)
    DepotPacedEpochsSteps.assertBooksClosedAfterLateWindow(closedAt(windowStartMs + 59_500), windowStartMs, 30, 60, Ethereum)
    Assert.throws(
      () => DepotPacedEpochsSteps.assertBooksClosedAfterLateWindow(closedAt(windowStartMs + 29_500), windowStartMs, 30, 60, Ethereum),
      /closed at .*, inside its late window/
    )
    Assert.throws(
      () => DepotPacedEpochsSteps.assertBooksClosedAfterLateWindow(closedAt(windowStartMs + 60_000), windowStartMs, 30, 60, Ethereum),
      /once the epoch after it could advance .*: an advance closed them/
    )
  })

  test("the books credit one delivered row of the member's epoch; a miss, none or several fail", () => {
    const rows = [delivery(Member, 5), delivery(Member, 4, false), delivery("batchop.b", 5), delivery(Member, 5, true, Solana)],
      own = DepotPacedEpochsSteps.memberDeliveryRows(rows, Member, Ethereum, 5)
    Assert.deepEqual(own, [delivery(Member, 5)])
    DepotPacedEpochsSteps.assertDeliveryCredited(own, Member, 5)
    Assert.throws(() => DepotPacedEpochsSteps.assertDeliveryCredited([delivery(Member, 5, false)], Member, 5), /record batchop.a's delivery as a miss/)
    Assert.throws(() => DepotPacedEpochsSteps.assertDeliveryCredited([], Member, 5), /batchop.a has 0 dellog rows of epoch 5/)
    Assert.throws(
      () => DepotPacedEpochsSteps.assertDeliveryCredited([delivery(Member, 5), delivery(Member, 5)], Member, 5),
      /batchop.a has 2 dellog rows of epoch 5/
    )
  })

  test("the member is next on duty on a decided epoch whose advance is idle or a graceful stop away", () => {
    const headMs = BaseMs + 10_000,
      dueIn = ms => ({ ...epochState(4), traffic_since: stamp(BaseMs), due_at: stamp(headMs + ms) })
    Assert.deepEqual(DepotPacedEpochsSteps.nextDutyEpochOf(epochState(4), outpostConsensus(4), Member, headMs), duty)
    // An announced group seating the member takes duty next; its other seats are the ones held.
    Assert.deepEqual(
      DepotPacedEpochsSteps.nextDutyEpochOf(
        epochState(4, [["batchop.x", "batchop.y", "batchop.z"]], [Member, "batchop.y", "batchop.z"]),
        outpostConsensus(4),
        Member,
        headMs
      ),
      { epochIndex: 5, group: [Member, "batchop.y", "batchop.z"], heldSeats: ["batchop.y", "batchop.z"] }
    )
    Assert.deepEqual(
      DepotPacedEpochsSteps.nextDutyEpochOf(dueIn(ManagedProcess.GracefulKillMs), outpostConsensus(4), Member, headMs),
      duty
    )
    // The advance is closer than a graceful stop, the epoch is undecided, or another group is next.
    Assert.equal(
      DepotPacedEpochsSteps.nextDutyEpochOf(dueIn(ManagedProcess.GracefulKillMs - 1), outpostConsensus(4), Member, headMs),
      undefined
    )
    Assert.equal(DepotPacedEpochsSteps.nextDutyEpochOf(epochState(4), outpostConsensus(3), Member, headMs), undefined)
    Assert.equal(
      DepotPacedEpochsSteps.nextDutyEpochOf(epochState(4, [Group], NextGroup), outpostConsensus(4), Member, headMs),
      undefined
    )
    Assert.equal(DepotPacedEpochsSteps.nextDutyEpochOf(undefined, outpostConsensus(4), Member, headMs), undefined)
  })

  test("runAwaitMemberNextOnDuty records the next epoch and its group once the member is next", async () => {
    pollOnce()
    const pushed = recordPump({ [Ethereum]: epochState(4), [Solana]: epochState(2, undefined, [], Solana) })
    mock.method(Steps.contracts.sysio.msgch, "readOutpostConsensus", async () => ({ [Ethereum]: outpostConsensus(4) }))
    const ctx = context(new OutputStore(), { wire: { getInfo: async () => ({ head_block_time: stamp(BaseMs) }) } }),
      input = { kind: "DepotPacedEpochsSteps.MemberInput", chain: Ethereum, label: Member }
    await DepotPacedEpochsSteps.runAwaitMemberNextOnDuty(ctx, input, signal)
    Assert.deepEqual(ctx.outputs.assert(DepotPacedEpochsSteps.DutyEpochKey), duty)
    Assert.deepEqual(pushed(), [])
  })

  test("runAwaitMemberNextOnDuty pumps an idle chain whose announced group leaves the member out", async () => {
    pollOnce()
    const pushed = recordPump({
      [Ethereum]: epochState(4, [Group], NextGroup),
      [Solana]: epochState(2, undefined, [], Solana)
    })
    mock.method(Steps.contracts.sysio.msgch, "readOutpostConsensus", async () => ({ [Ethereum]: outpostConsensus(4) }))
    const ctx = context(new OutputStore(), { wire: { getInfo: async () => ({ head_block_time: stamp(BaseMs) }) } })
    await Assert.rejects(
      DepotPacedEpochsSteps.runAwaitMemberNextOnDuty(
        ctx,
        { kind: "DepotPacedEpochsSteps.MemberInput", chain: Ethereum, label: Member },
        signal
      ),
      /batchop.a sits in the ETHEREUM group on duty next/
    )
    Assert.deepEqual(pushed(), [Ethereum])
  })

  describe("the group's held seats", () => {
    /** The planned relays: one per seat of the member's group, the member's first. */
    const Relays = Group.map((label, index) => ({ name: `node_0${index + 1}`, batchOperatorLabel: label })),
      seatInput = seat => ({ kind: "DepotPacedEpochsSteps.HeldSeatInput", seat })

    beforeEach(() => mock.method(NodeConfig, "batchOperatorNodes", () => Relays))

    /** A context whose recorded duty epoch is `recorded`, every label its own account. */
    function seatContext(recorded = duty) {
      const outputs = recorded == null ? new OutputStore() : new OutputStore().set(DepotPacedEpochsSteps.DutyEpochKey, recorded)
      return { config: Config, keyStore: { assertOperator: label => ({ account: label }) }, outputs }
    }

    test("a held seat's node is the planned relay whose operator sits in it, never the member's", () => {
      const ctx = seatContext()
      Assert.equal(DepotPacedEpochsSteps.heldSeatNode(ctx, 0).name, "node_02")
      Assert.equal(DepotPacedEpochsSteps.heldSeatNode(ctx, 1).name, "node_03")
    })

    test("a seat past the held seats, one no planned relay runs, or no recorded duty epoch fails", () => {
      Assert.throws(() => DepotPacedEpochsSteps.heldSeatNode(seatContext(), 2), /the group on duty for epoch 5 has no held seat 3/)
      Assert.throws(
        () => DepotPacedEpochsSteps.heldSeatNode(seatContext({ ...duty, heldSeats: undefined }), 0),
        /the group on duty for epoch 5 has no held seat 1/
      )
      Assert.throws(
        () => DepotPacedEpochsSteps.heldSeatNode(seatContext({ ...duty, heldSeats: ["batchop.z"] }), 0),
        /no planned batch-operator node runs batchop.z, held seat 1 of epoch 5/
      )
      Assert.throws(() => DepotPacedEpochsSteps.heldSeatNode(seatContext(null), 0), /Missing asserted output: depotPacedEpochs.dutyEpoch/)
    })

    test("runHoldSeat stops and reaps the seat's relay", async () => {
      const stop = mock.method(Steps.processes.nodeop, "runStop", async () => undefined),
        ctx = seatContext()
      await DepotPacedEpochsSteps.runHoldSeat(ctx, seatInput(1), signal)
      Assert.deepEqual(stop.mock.calls[0].arguments, [ctx, { kind: "NodeopProcessSteps.StopInput", nodeName: "node_03" }, signal])
      await Assert.rejects(DepotPacedEpochsSteps.runHoldSeat(ctx, seatInput(2), signal), /has no held seat 3/)
      Assert.equal(stop.mock.callCount(), 1)
    })

    test("runReleaseSeat relaunches the seat's relay", async () => {
      const start = mock.method(Steps.processes.nodeop, "runStart", async () => undefined),
        ctx = seatContext()
      await DepotPacedEpochsSteps.runReleaseSeat(ctx, seatInput(0), signal)
      Assert.deepEqual(start.mock.calls[0].arguments, [ctx, { kind: "NodeopProcessSteps.StartInput", nodeName: "node_02" }, signal])
      await Assert.rejects(
        DepotPacedEpochsSteps.runReleaseSeat(seatContext(null), seatInput(0), signal),
        /Missing asserted output: depotPacedEpochs.dutyEpoch/
      )
      Assert.equal(start.mock.callCount(), 1)
    })

    test("the hold and release factories carry the seat to their runners", () => {
      const { BatchOperator } = Report.Actor,
        hold = DepotPacedEpochsSteps.planHoldSeat(BatchOperator, "hold", "hold seat 2", {}, 1),
        release = DepotPacedEpochsSteps.planReleaseSeat(BatchOperator, "release", "release seat 2", {}, 1)
      Assert.equal(hold.runner, DepotPacedEpochsSteps.runHoldSeat)
      Assert.deepEqual(hold.input, seatInput(1))
      Assert.equal(release.runner, DepotPacedEpochsSteps.runReleaseSeat)
      Assert.deepEqual(release.input, seatInput(1))
    })
  })

  test("the chain holds the decided duty epoch only while it is current and idle", () => {
    DepotPacedEpochsSteps.assertHeldAtDutyEpoch(epochState(5), duty, Ethereum)
    Assert.throws(
      () => DepotPacedEpochsSteps.assertHeldAtDutyEpoch(epochState(6), duty, Ethereum),
      /the ETHEREUM chain moved to epoch 6 once the duty epoch 5 was decided/
    )
    Assert.throws(
      () =>
        DepotPacedEpochsSteps.assertHeldAtDutyEpoch(
          { ...epochState(5), traffic_since: stamp(BaseMs), due_at: stamp(BaseMs + 60_000) },
          duty,
          Ethereum
        ),
      /the ETHEREUM chain has traffic in the decided duty epoch 5/
    )
    Assert.throws(() => DepotPacedEpochsSteps.assertHeldAtDutyEpoch(undefined, duty, Ethereum), /epochstate has no ETHEREUM row/)
  })

  test("runAwaitDutyEpochOpened keeps the chain due until the duty epoch opens; one past it fails", async () => {
    pollOnce()
    const input = { kind: "DepotPacedEpochsSteps.ChainInput", chain: Ethereum },
      outputs = new OutputStore().set(DepotPacedEpochsSteps.DutyEpochKey, duty)
    let pushed = recordPump({ [Ethereum]: epochState(5), [Solana]: epochState(2, undefined, [], Solana) })
    await DepotPacedEpochsSteps.runAwaitDutyEpochOpened(context(outputs), input, signal)
    Assert.deepEqual(pushed(), [])
    mock.restoreAll()
    pollOnce()
    pushed = recordPump({ [Ethereum]: epochState(4), [Solana]: epochState(2, undefined, [], Solana) })
    await Assert.rejects(DepotPacedEpochsSteps.runAwaitDutyEpochOpened(context(outputs), input, signal), /opens epoch 5/)
    Assert.deepEqual(pushed(), [Ethereum])
    mock.restoreAll()
    pollOnce()
    recordPump({ [Ethereum]: epochState(6), [Solana]: epochState(2, undefined, [], Solana) })
    await Assert.rejects(
      DepotPacedEpochsSteps.runAwaitDutyEpochOpened(context(outputs), input, signal),
      /moved to epoch 6, past the duty epoch 5/
    )
  })

  test("runAwaitDutyEpochDue gives the held chain traffic until it is due; a chain past the duty epoch fails", async () => {
    pollOnce()
    const headMs = BaseMs + 120_000,
      input = { kind: "DepotPacedEpochsSteps.ChainInput", chain: Ethereum },
      outputs = new OutputStore().set(DepotPacedEpochsSteps.DutyEpochKey, duty),
      ctx = context(outputs, { wire: { getInfo: async () => ({ head_block_time: stamp(headMs) }) } }),
      dueAt = ms => ({ ...epochState(5), traffic_since: stamp(BaseMs), due_at: stamp(ms) })
    let pushed = recordPump({ [Ethereum]: dueAt(headMs), [Solana]: epochState(2, undefined, [], Solana) })
    await DepotPacedEpochsSteps.runAwaitDutyEpochDue(ctx, input, signal)
    Assert.deepEqual(pushed(), [])
    mock.restoreAll()
    pollOnce()
    pushed = recordPump({ [Ethereum]: epochState(5), [Solana]: epochState(2, undefined, [], Solana) })
    await Assert.rejects(DepotPacedEpochsSteps.runAwaitDutyEpochDue(ctx, input, signal), /duty epoch 5 is due its advance/)
    Assert.deepEqual(pushed(), [Ethereum])
    mock.restoreAll()
    pollOnce()
    recordPump({ [Ethereum]: dueAt(headMs + 10_000), [Solana]: epochState(2, undefined, [], Solana) })
    await Assert.rejects(DepotPacedEpochsSteps.runAwaitDutyEpochDue(ctx, input, signal), /duty epoch 5 is due its advance/)
    mock.restoreAll()
    pollOnce()
    recordPump({ [Ethereum]: epochState(6), [Solana]: epochState(2, undefined, [], Solana) })
    await Assert.rejects(
      DepotPacedEpochsSteps.runAwaitDutyEpochDue(ctx, input, signal),
      /moved to epoch 6 while its group's relays were down/
    )
  })

  test("runAwaitMajorityDecision checks the decided epoch's bucket, pumping nothing, and records its winner", async () => {
    pollOnce()
    const pushed = recordPump({ [Ethereum]: epochState(5), [Solana]: epochState(2, undefined, [], Solana) }),
      state = mock.method(Steps.contracts.sysio.epoch, "readEpochState", async () => epochState(5))
    mock.method(Steps.contracts.sysio.msgch, "readOutpostConsensus", async () => ({ [Ethereum]: outpostConsensus(5) }))
    mock.method(Steps.contracts.sysio.msgch, "readEnvelopes", async () => [
      envelope("batchop.b", 5, BaseMs + 5_000),
      envelope("batchop.c", 5, secondMs),
      envelope("batchop.d", 4, BaseMs)
    ])
    const outputs = new OutputStore().set(DepotPacedEpochsSteps.DutyEpochKey, duty),
      ctx = context(outputs, { wire: wireOf({ envlog: [envelopeLog(5, secondMs)] }) }),
      input = { kind: "DepotPacedEpochsSteps.MemberInput", chain: Ethereum, label: Member }
    await DepotPacedEpochsSteps.runAwaitMajorityDecision(ctx, input, signal)
    Assert.equal(outputs.assert(DepotPacedEpochsSteps.WinningChecksumKey), Winner)
    Assert.deepEqual(pushed(), [])
    // A chain with traffic in the decided epoch would advance before the group's other seats are held.
    state.mock.mockImplementation(async () => ({ ...epochState(5), traffic_since: stamp(BaseMs), due_at: stamp(BaseMs + 60_000) }))
    await Assert.rejects(DepotPacedEpochsSteps.runAwaitMajorityDecision(ctx, input, signal), /has traffic in the decided duty epoch 5/)
  })

  test("runAwaitMajorityDecision stops at a cancellation during a read: no further read, no winner recorded", async () => {
    pollOnce()
    const controller = new AbortController(),
      envelopes = mock.method(Steps.contracts.sysio.msgch, "readEnvelopes", async () => [])
    mock.method(Steps.contracts.sysio.msgch, "readOutpostConsensus", async () => {
      controller.abort()
      return { [Ethereum]: outpostConsensus(5) }
    })
    const outputs = new OutputStore().set(DepotPacedEpochsSteps.DutyEpochKey, duty)
    await Assert.rejects(
      DepotPacedEpochsSteps.runAwaitMajorityDecision(
        context(outputs),
        { kind: "DepotPacedEpochsSteps.MemberInput", chain: Ethereum, label: Member },
        controller.signal
      ),
      { name: "AbortError" }
    )
    Assert.equal(envelopes.mock.callCount(), 0)
    Assert.equal(outputs.get(DepotPacedEpochsSteps.WinningChecksumKey), null)
  })

  test("runAwaitMajorityDecision stops polling at a cancellation between reads", async () => {
    const controller = new AbortController(),
      consensus = mock.method(Steps.contracts.sysio.msgch, "readOutpostConsensus", async () => {
        controller.abort()
        return { [Ethereum]: outpostConsensus(4) }
      }),
      outputs = new OutputStore().set(DepotPacedEpochsSteps.DutyEpochKey, duty)
    await Assert.rejects(
      DepotPacedEpochsSteps.runAwaitMajorityDecision(
        context(outputs),
        { kind: "DepotPacedEpochsSteps.MemberInput", chain: Ethereum, label: Member },
        controller.signal
      ),
      { name: "AbortError" }
    )
    Assert.equal(consensus.mock.callCount(), 1)
    Assert.equal(outputs.get(DepotPacedEpochsSteps.WinningChecksumKey), null)
  })

  test("runAwaitMajorityDecision fails on a decision past the duty epoch", async () => {
    pollOnce()
    recordPump({ [Ethereum]: epochState(6), [Solana]: epochState(2, undefined, [], Solana) })
    mock.method(Steps.contracts.sysio.msgch, "readOutpostConsensus", async () => ({ [Ethereum]: outpostConsensus(6) }))
    const ctx = context(new OutputStore().set(DepotPacedEpochsSteps.DutyEpochKey, duty))
    await Assert.rejects(
      DepotPacedEpochsSteps.runAwaitMajorityDecision(ctx, { kind: "DepotPacedEpochsSteps.MemberInput", chain: Ethereum, label: Member }, signal),
      /the ETHEREUM chain decided epoch 6 past epoch 5/
    )
  })

  test("runAwaitNextEpochOpened records the next epoch's start; a skipped epoch fails", async () => {
    pollOnce()
    recordPump({ [Ethereum]: epochState(6), [Solana]: epochState(2, undefined, [], Solana) })
    const outputs = new OutputStore().set(DepotPacedEpochsSteps.DutyEpochKey, duty),
      input = { kind: "DepotPacedEpochsSteps.ChainInput", chain: Ethereum },
      read = mock.method(WireEconomicClockTool, "readConsensusReadings", async () =>
        readings(consensus(6, { epochStartMs: BaseMs + 60_000 }), consensus(2))
      )
    await DepotPacedEpochsSteps.runAwaitNextEpochOpened(context(outputs), input, signal)
    Assert.equal(outputs.assert(DepotPacedEpochsSteps.LateWindowStartKey), BaseMs + 60_000)
    read.mock.mockImplementation(async () => readings(consensus(7), consensus(2)))
    await Assert.rejects(DepotPacedEpochsSteps.runAwaitNextEpochOpened(context(outputs), input, signal), /moved from epoch 5 to 7/)
  })

  test("runAwaitLateDelivery finds the member's row and checks it against the chain's late window", async () => {
    pollOnce()
    const windowStartMs = BaseMs + 60_000,
      outputs = new OutputStore()
        .set(DepotPacedEpochsSteps.DutyEpochKey, duty)
        .set(DepotPacedEpochsSteps.WinningChecksumKey, Winner)
        .set(DepotPacedEpochsSteps.LateWindowStartKey, windowStartMs),
      input = { kind: "DepotPacedEpochsSteps.MemberInput", chain: Ethereum, label: Member },
      rows = mock.method(Steps.contracts.sysio.msgch, "readEnvelopes", async () => [
        envelope("batchop.b", 5, BaseMs),
        envelope(Member, 5, windowStartMs + 10_000)
      ])
    mock.method(Steps.contracts.sysio.epoch, "readEpochConfig", async () => ({ late_window_sec: 30 }))
    await DepotPacedEpochsSteps.runAwaitLateDelivery(context(outputs), input, signal)
    rows.mock.mockImplementation(async () => [envelope("batchop.b", 5, BaseMs)])
    await Assert.rejects(DepotPacedEpochsSteps.runAwaitLateDelivery(context(outputs), input, signal), /batchop.a delivers the ETHEREUM epoch 5 late/)
  })

  test("runAwaitDeliveryCredited waits, pumping nothing, for the member's dellog row and checks when the books closed", async () => {
    pollOnce()
    const pushed = recordPump({ [Ethereum]: epochState(6), [Solana]: epochState(2, undefined, [], Solana) }),
      windowStartMs = BaseMs + 60_000,
      closedMs = windowStartMs + 31_000,
      outputs = new OutputStore()
        .set(DepotPacedEpochsSteps.DutyEpochKey, duty)
        .set(DepotPacedEpochsSteps.LateWindowStartKey, windowStartMs),
      input = { kind: "DepotPacedEpochsSteps.MemberInput", chain: Ethereum, label: Member },
      run = rows => DepotPacedEpochsSteps.runAwaitDeliveryCredited(context(outputs, { wire: wireOf({ dellog: rows }) }), input, signal)
    mock.method(Steps.contracts.sysio.epoch, "readEpochConfig", async () => ({ late_window_sec: 30, epoch_duration_sec: 60 }))
    await run([delivery(Member, 5, true, Ethereum, closedMs)])
    await Assert.rejects(run([delivery(Member, 5, false, Ethereum, closedMs)]), /as a miss/)
    await Assert.rejects(run([delivery(Member, 5, true, Ethereum, windowStartMs + 60_000)]), /an advance closed them/)
    await Assert.rejects(run([]), /the books of the ETHEREUM epoch 5 close/)
    Assert.deepEqual(pushed(), [])
  })

  test("runAwaitDecidedAndIdle waits on the chain at the flow's poll interval", async () => {
    const wait = mock.method(Steps.epochAdvance, "awaitDecidedAndIdle", async () => undefined),
      ctx = context()
    await DepotPacedEpochsSteps.runAwaitDecidedAndIdle(ctx, { kind: "DepotPacedEpochsSteps.ChainInput", chain: Solana }, signal)
    Assert.deepEqual(wait.mock.calls[0].arguments, [ctx, Solana, Constants.PollIntervalMs])
  })
})

describe("reads", () => {
  test("the outbound envelope read refuses a truncated table", async () => {
    const ctx = context(new OutputStore(), {
      wire: { getSysioContract: () => ({ tables: { outenvelopes: { query: async () => ({ rows: [], more: true }) } } }) }
    })
    await Assert.rejects(DepotPacedEpochsSteps.readOutboundEnvelopes(ctx), /outenvelopes has more than 100 rows; the read is truncated/)
  })

  test("the log reads ask sysio.msgch and sysio.opreg for every row", async () => {
    const asked = [],
      ctx = context(new OutputStore(), {
        wire: {
          getSysioContract: name => {
            asked.push(name)
            return { tables: { qreports: { queryAll: async () => [] }, envlog: { queryAll: async () => [] }, dellog: { queryAll: async () => [] } } }
          }
        }
      })
    await DepotPacedEpochsSteps.readQueueReports(ctx)
    await DepotPacedEpochsSteps.readEnvelopeLog(ctx)
    await DepotPacedEpochsSteps.readDeliveryLog(ctx)
    Assert.deepEqual(asked, [SysioContractName.msgch, SysioContractName.msgch, SysioContractName.opreg])
  })
})
