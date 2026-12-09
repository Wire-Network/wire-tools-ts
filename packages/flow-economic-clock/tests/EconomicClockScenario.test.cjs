const Assert = require("node:assert/strict")
const { test } = require("node:test")

const { SlugName, SysioContracts } = require("@wireio/sdk-core")
const {
  createUniformOutpostEpochDurations,
  mapOutpostChains,
  OutpostChainCodename,
  OutpostChainCodenames
} = require("@wireio/cluster-tool-shared")
const {
  ClusterBuild,
  OutputStore,
  ProtocolTiming,
  Steps,
  WireCollateralTool,
  WireEconomicClockTool
} = require("@wireio/cluster-tool")

const { EconomicClockScenario } = require("../lib/EconomicClockScenario.js")
const {
  EconomicClockScenarioConstants: Constants
} = require("../lib/EconomicClockScenarioConstants.js")
const { EconomicClockSteps } = require("../lib/steps/EconomicClockSteps.js")

const { WithdrawalWait } = EconomicClockSteps

/** The scenario's plan over its own defaults, resolved the way the provider fills them. */
function planned() {
  const scenario = new EconomicClockScenario(),
    config = {
      ...scenario.defaults,
      outpostEpochDurationSec: createUniformOutpostEpochDurations(scenario.defaults.epochDurationSec),
      economicStartTime: null
    },
    build = ClusterBuild.forContext({ outputs: new OutputStore(), config })
  scenario.plan(build)
  return { scenario, config, build }
}

/** The named child of a group or build. */
function child(node, name) {
  const found = node.children.find(entry => entry.name === name)
  Assert.ok(found, `missing ${name}`)
  return found
}

/** Every step under a node, in plan order. */
function stepsOf(node) {
  return node.steps ? [...node.steps] : node.children.flatMap(stepsOf)
}

/** The named step under a node. */
function step(node, name) {
  const found = stepsOf(node).find(entry => entry.name === name)
  Assert.ok(found, `missing step ${name}`)
  return found
}

test("runs every chain's consensus epoch at the flow's duration and the economic clock at four times it", () => {
  const {
    scenario: { defaults },
    config
  } = planned()
  Assert.equal(defaults.epochDurationSec, Constants.EpochDurationSec)
  Assert.equal(defaults.economicEpochDurationSec, Constants.EconomicEpochDurationSec)
  OutpostChainCodenames.forEach(chain =>
    Assert.equal(config.economicEpochDurationSec, 4 * config.outpostEpochDurationSec[chain], chain)
  )
  Assert.equal(defaults.producerCount, Constants.ProducerCount)
})

test("a request right after an economic tick passes every chain's consensus guard at least one of its epochs before the next tick", () => {
  const { config } = planned()
  OutpostChainCodenames.forEach(chain => {
    const epochDurationSec = config.outpostEpochDurationSec[chain],
      // The request lands as the tick opens its economic epoch. At the latest, the chain advanced
      // just as it landed, so its guard passes once its whole count of the chain's epochs has closed,
      // each within the envelope's effective epoch.
      guardPassedSec =
        WireCollateralTool.WithdrawWaitConsensusEpochs * ProtocolTiming.effectiveEpochSec(epochDurationSec),
      // Seconds between the guard passing and the tick one economic epoch after the request's.
      guardMarginSec = economicEpochDurationSec => economicEpochDurationSec - guardPassedSec
    Assert.ok(
      guardMarginSec(config.economicEpochDurationSec) >= epochDurationSec,
      `the ${chain} guard passes ${guardMarginSec(config.economicEpochDurationSec)} s before the next economic tick`
    )
    // At three times the chain's consensus epoch (180 s) a guard at the envelope's limit passes only
    // as the next tick opens: the two race.
    Assert.equal(guardMarginSec(3 * epochDurationSec), 0, chain)
  })
})

test("plans one phase group per phase, so a failure names its phase", () => {
  const { build } = planned()
  Assert.deepEqual(
    build.children.map(group => group.name),
    ["ClocksIndependent", "WithdrawalWaitsOnBothClocks", "HeldEmissions", "AndonCord"]
  )
})

test("the clock-independence phase observes five economic epochs and asserts over that observation", () => {
  const { build, config } = planned(),
    observe = child(child(build, "ClocksIndependent"), "ObserveClocks"),
    [await_, ...verifies] = observe.steps
  Assert.deepEqual(await_.input, {
    kind: "WireEconomicClockTool.AwaitEconomicEpochsOpenedInput",
    count: Constants.ClockObservationEpochs,
    observationName: Constants.ClockObservation,
    keepDueChains: OutpostChainCodenames
  })
  Assert.equal(
    await_.options.timeoutMs,
    WireEconomicClockTool.awaitEconomicEpochsStepTimeoutMs(
      config.economicEpochDurationSec,
      Constants.ClockObservationEpochs
    )
  )
  Assert.deepEqual(
    verifies.map(entry => entry.runner),
    [
      WireEconomicClockTool.runVerifyEconomicGrid,
      EconomicClockSteps.runVerifyConsensusCadence,
      EconomicClockSteps.runVerifyEmissionsPaidPerEconomicEpoch
    ]
  )
  verifies.forEach(entry => Assert.equal(entry.input.observationName, Constants.ClockObservation))
})

test("the producer's pay is recorded, claimed and verified, in that order, for the producer", () => {
  const { build } = planned()
  for (const [group, phase, snapshot] of [
    ["ClocksIndependent", "ClaimProducerPay", Constants.ClockPayClaim],
    ["AndonCord", "ClaimUnderCord", Constants.CordPayClaim]
  ]) {
    const [record, claim, verify] = child(child(build, group), phase).steps
    Assert.equal(record.runner, EconomicClockSteps.runRecordPayClaim)
    Assert.deepEqual(record.input, {
      kind: "EconomicClockSteps.PayClaimInput",
      account: Constants.Producer,
      snapshotName: snapshot
    })
    Assert.equal(claim.runner, Steps.contracts.sysio.system.runClaimpay)
    Assert.deepEqual(claim.input.data, { account_name: Constants.Producer })
    Assert.equal(verify.runner, EconomicClockSteps.runVerifyPayClaimPaid)
    Assert.deepEqual(verify.input, { ...record.input })
  }
})

test("the first withdrawal is requested as an economic epoch opens and held by its economic wait", () => {
  const { build, config } = planned(),
    phase = child(child(build, "WithdrawalWaitsOnBothClocks"), "ConsensusGuardPassesFirst"),
    [epoch, withdraw, eligibility, guard, flush, held, economicWait, matures, flushed] = phase.steps
  Assert.equal(epoch.input.observationName, Constants.ConsensusFirstObservation)
  Assert.equal(withdraw.runner, WireCollateralTool.runWithdrawal)
  Assert.equal(withdraw.input.operatorLabel, Constants.WithdrawerLabel)
  Assert.equal(withdraw.input.collateral.amount.amount, Constants.WithdrawAmount)
  Assert.equal(eligibility.input.observationName, Constants.ConsensusFirstObservation)
  Assert.equal(eligibility.input.withdrawalName, Constants.ConsensusFirstWithdrawal)
  Assert.equal(guard.input.wait, WithdrawalWait.consensus)
  Assert.equal(
    guard.options.timeoutMs,
    EconomicClockSteps.withdrawalWaitStepTimeoutMs(config, WithdrawalWait.consensus)
  )
  Assert.equal(flush.runner, WireEconomicClockTool.runAwaitEconomicEpochsOpened)
  Assert.deepEqual(flush.input, {
    kind: "WireEconomicClockTool.AwaitEconomicEpochsOpenedInput",
    count: Constants.NextEconomicEpoch,
    observationName: Constants.ConsensusFirstFlushObservation,
    keepDueChains: []
  })
  Assert.equal(
    flush.options.timeoutMs,
    WireEconomicClockTool.awaitEconomicEpochsStepTimeoutMs(
      config.economicEpochDurationSec,
      Constants.NextEconomicEpoch
    )
  )
  Assert.equal(held.runner, EconomicClockSteps.runVerifyFlushHeldByEconomicWait)
  Assert.deepEqual(held.input, {
    kind: "EconomicClockSteps.FlushHeldByEconomicWaitInput",
    label: Constants.WithdrawerLabel,
    withdrawalName: Constants.ConsensusFirstWithdrawal,
    observationName: Constants.ConsensusFirstFlushObservation,
    remitClaim: 0n
  })
  Assert.equal(matures.runner, WireCollateralTool.runVerifyRemitClaim)
  Assert.equal(matures.input.claim.amount, Constants.WithdrawAmount)
  Assert.equal(matures.options.timeoutMs, WireCollateralTool.remitClaimStepTimeoutMs(config))
  Assert.equal(economicWait.runner, EconomicClockSteps.runAwaitWithdrawalWaitPassed)
  Assert.equal(economicWait.input.wait, WithdrawalWait.economic)
  Assert.equal(economicWait.input.withdrawalName, Constants.ConsensusFirstWithdrawal)
  Assert.equal(
    economicWait.options.timeoutMs,
    EconomicClockSteps.withdrawalWaitStepTimeoutMs(config, WithdrawalWait.economic)
  )
  Assert.deepEqual(flushed.input, {
    kind: "EconomicClockSteps.WithdrawalMaturedInput",
    withdrawalName: Constants.ConsensusFirstWithdrawal
  })
})

// ── The first withdrawal's planned steps against a fixture depot ──────────

// Economic epoch 1 of the fixture grid opens here.
const GridStartMs = Date.UTC(2026, 11, 1),
  // The economic epoch whose tick the request follows.
  RequestEconomicEpoch = 4,
  // Submitting the request: its push and finality wait.
  SubmissionMs = 4_000,
  // Each consensus epoch after a chain's first advance past the request, just inside the 90 s
  // envelope of a chain kept due.
  ConsensusAdvanceMs = 89_500,
  // Each outpost chain's consensus: the epoch it is in until its first advance after the request
  // lands, and how long after the landing that advance comes. Solana advances as the request lands,
  // so its guard clears two near-limit epochs later; Ethereum runs out of phase and clears first.
  ConsensusSchedule = {
    [OutpostChainCodename.ETHEREUM]: { epochIndex: 10, firstAdvanceMs: 45_000 },
    [OutpostChainCodename.SOLANA]: { epochIndex: 3, firstAdvanceMs: 0 }
  },
  // The mocked clock starts this long before the request's economic epoch opens.
  LeadMs = 30_000,
  signal = new AbortController().signal

/**
 * A depot whose tables follow the mocked clock. Economic epoch N opens exactly at
 * `GridStartMs + (N - 1) × economicEpochDurationSec`; each chain, kept due, advances on its
 * `ConsensusSchedule` once the withdrawal lands and every `ConsensusAdvanceMs` after that. A chain's
 * epoch is decided only as it closes, so no current epoch is ever decided and only a chain's index
 * passes the request's wait on it. Each economic tick flushes the queue, so the request matures at
 * the first tick at which its economic wait and every chain's consensus wait have passed.
 */
function fixtureDepot(economicEpochDurationSec) {
  const economicEpochMs = economicEpochDurationSec * 1_000,
    epochStartMs = index => GridStartMs + (index - 1) * economicEpochMs,
    economicAt = nowMs => Math.floor((nowMs - GridStartMs) / economicEpochMs) + 1,
    chainTime = ms => new Date(ms).toISOString(),
    landed = { request: null, atMs: null },
    // A chain's current epoch and when it opened; before its first advance past the request the
    // chain is in the epoch it held at the grid start.
    consensusAt = (chain, nowMs) => {
      const { epochIndex, firstAdvanceMs } = ConsensusSchedule[chain],
        sinceFirstAdvanceMs = landed.atMs == null ? -1 : nowMs - landed.atMs - firstAdvanceMs,
        advances = Math.floor(sinceFirstAdvanceMs / ConsensusAdvanceMs)
      return sinceFirstAdvanceMs < 0
        ? { epochIndex, epochStartMs: GridStartMs }
        : {
            epochIndex: epochIndex + 1 + advances,
            epochStartMs: landed.atMs + firstAdvanceMs + advances * ConsensusAdvanceMs
          }
    },
    // The tick that opened the current economic epoch flushed the queue last.
    matured = nowMs =>
      landed.request != null &&
      economicAt(nowMs) >= landed.request.eligible_at_economic_epoch &&
      landed.request.consensus_waits.every(
        wait => consensusAt(wait.chain_code, epochStartMs(economicAt(nowMs))).epochIndex >= wait.eligible_at_epoch
      ),
    tables = {
      economystate: {
        query: async () => {
          const index = economicAt(Date.now())
          return {
            rows: [
              {
                current_epoch_index: index,
                current_epoch_start: chainTime(epochStartMs(index)),
                next_epoch_start: chainTime(epochStartMs(index + 1))
              }
            ]
          }
        }
      },
      epochstate: {
        query: async () => ({
          rows: OutpostChainCodenames.map(chain => {
            const { epochIndex, epochStartMs: startMs } = consensusAt(chain, Date.now())
            // Kept due: traffic since the epoch opened, so it is due one minimum after that.
            return {
              chain_code: String(SlugName.from(chain)),
              current_epoch_index: epochIndex,
              current_epoch_start: chainTime(startMs),
              traffic_since: chainTime(startMs),
              due_at: chainTime(startMs + Constants.EpochDurationSec * 1_000),
              is_paused: false
            }
          }),
          more: false
        })
      },
      // The depot accepts each chain's winner only as the chain advances: the epoch before its current one.
      outpcons: {
        query: async () => ({
          rows: OutpostChainCodenames.map(chain => ({
            chain_code: String(SlugName.from(chain)),
            epoch_index: consensusAt(chain, Date.now()).epochIndex - 1
          })),
          more: false
        })
      },
      disputes: { query: async () => ({ rows: [], more: false }) },
      wtdwqueue: {
        query: async () => ({
          rows: landed.request == null || matured(Date.now()) ? [] : [landed.request],
          more: false
        })
      },
      remitclaims: {
        query: async () => ({
          rows: matured(Date.now())
            ? [{ account: landed.request.account, token_code: landed.request.token_code, balance: landed.request.amount }]
            : [],
          more: false
        })
      }
    }
  return {
    epochStartMs,
    wire: {
      getInfo: async () => ({ head_block_time: chainTime(Date.now()) }),
      getSysioContract: () => ({ tables })
    },
    /** Queue the withdrawal `data` requests now, waiting on every chain the withdrawer serves. */
    land(data) {
      landed.atMs = Date.now()
      landed.request = {
        request_id: "7",
        account: data.account,
        chain_code: "WIRE",
        token_code: data.token_code,
        amount: data.amount,
        requested_at_economic_epoch: economicAt(landed.atMs),
        eligible_at_economic_epoch: economicAt(landed.atMs) + Constants.WithdrawWaitEconomicEpochs,
        consensus_waits: Constants.WithdrawerServedChains.map(chain => ({
          chain_code: chain,
          eligible_at_epoch: consensusAt(chain, landed.atMs).epochIndex + WireCollateralTool.WithdrawWaitConsensusEpochs
        }))
      }
    }
  }
}

/**
 * Run ConsensusGuardPassesFirst's planned steps in order against a fixture depot, on a mocked
 * clock that starts `LeadMs` before the request's economic epoch opens and advances one clock
 * poll whenever a step waits. The withdrawal lands `SubmissionMs` after its step starts.
 */
async function runConsensusGuardPassesFirst(t, economicEpochDurationSec) {
  const { build, config } = planned(),
    phase = child(child(build, "WithdrawalWaitsOnBothClocks"), "ConsensusGuardPassesFirst"),
    depot = fixtureDepot(economicEpochDurationSec),
    ctx = {
      config: { ...config, economicEpochDurationSec },
      outputs: new OutputStore(),
      keyStore: { assertOperator: label => ({ account: label }) },
      wire: depot.wire
    }
  t.mock.method(Steps.contracts.sysio.opreg, "runWithdraw", async (_ctx, input) => {
    await new Promise(resolve => setTimeout(resolve, SubmissionMs))
    depot.land(input.data)
  })
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: depot.epochStartMs(RequestEconomicEpoch) - LeadMs })
  let outcome = null
  phase.steps
    .reduce((previous, entry) => previous.then(() => entry.runner(ctx, entry.input, signal)), Promise.resolve())
    .then(
      () => (outcome = { failed: false }),
      error => (outcome = { failed: true, error })
    )
  while (outcome == null) {
    await new Promise(setImmediate)
    t.mock.timers.tick(WireEconomicClockTool.PollIntervalMs)
  }
  if (outcome.failed) throw outcome.error
  return { ctx, requestTickMs: depot.epochStartMs(RequestEconomicEpoch) }
}

test("with every chain's consensus epochs after the request at the envelope's limit, the pre-eligibility tick holds it and the maturity tick releases it", async t => {
  const { ctx, requestTickMs } = await runConsensusGuardPassesFirst(t, Constants.EconomicEpochDurationSec),
    request = ctx.outputs.assert(EconomicClockSteps.withdrawalKey(Constants.ConsensusFirstWithdrawal)),
    guard = ctx.outputs.assert(
      EconomicClockSteps.withdrawalSnapshotKey(Constants.ConsensusFirstWithdrawal, WithdrawalWait.consensus)
    ),
    flush = WireEconomicClockTool.latestReading(
      ctx.outputs.assert(WireEconomicClockTool.observationKey(Constants.ConsensusFirstFlushObservation))
    ),
    released = ctx.outputs.assert(
      EconomicClockSteps.withdrawalSnapshotKey(Constants.ConsensusFirstWithdrawal, WithdrawalWait.economic)
    )
  // The guard cleared on every chain's index, no current epoch decided: Ethereum out of phase
  // first, Solana two near-limit consensus epochs after the request landed...
  Assert.deepEqual(
    EconomicClockSteps.consensusEpochIndices(guard.reading),
    WireCollateralTool.consensusWaitEpochs(request)
  )
  Assert.deepEqual(EconomicClockSteps.consensusDecisions(guard.reading), mapOutpostChains(() => false))
  Assert.ok(guard.reading.headBlockTimeMs >= requestTickMs + SubmissionMs + 2 * ConsensusAdvanceMs)
  // ...the flush the plan checked was the tick one economic epoch after the request's...
  Assert.equal(flush.economicEpochIndex, RequestEconomicEpoch + 1)
  Assert.equal(flush.economicEpochStartMs, requestTickMs + Constants.EconomicEpochDurationSec * 1_000)
  // ...and the tick at eligible_at_economic_epoch released it.
  Assert.equal(released.reading.economicEpochIndex, request.eligible_at_economic_epoch)
  Assert.equal(released.queued, false)
})

test("at three times every chain's consensus epoch the same schedule's first tick after the guards is the maturity tick, so the flush check fails", async t => {
  await Assert.rejects(
    runConsensusGuardPassesFirst(t, 3 * Constants.EpochDurationSec),
    new RegExp(
      `is at or past eligible_at_economic_epoch ${RequestEconomicEpoch + Constants.WithdrawWaitEconomicEpochs}: ` +
        "no observed tick flushed the queue"
    )
  )
})

test("the second withdrawal is requested with a chain paused on a decided epoch and matures at its economic wait", () => {
  const { build, config } = planned(),
    phase = child(child(build, "WithdrawalWaitsOnBothClocks"), "DecidedPausedChainReleases"),
    names = phase.steps.map(entry => entry.name),
    decided = step(phase, "await-decided-epoch"),
    pause = step(phase, "pause-consensus"),
    unpause = step(phase, "unpause-consensus"),
    wait = step(phase, "economic-wait-passes"),
    released = step(phase, "released-on-decided-epoch"),
    matures = step(phase, "paused-decided-matures")
  Assert.equal(decided.runner, EconomicClockSteps.runAwaitEpochDecided)
  Assert.deepEqual(decided.input, { kind: "EconomicClockSteps.AwaitEpochDecidedInput", chain: Constants.PausedChain })
  Assert.equal(decided.options.timeoutMs, EconomicClockSteps.epochDecidedStepTimeoutMs(config, Constants.PausedChain))
  Assert.equal(pause.runner, Steps.contracts.sysio.epoch.runPause)
  Assert.equal(unpause.runner, Steps.contracts.sysio.epoch.runUnpause)
  Assert.deepEqual(pause.input.data, { chain_code: Constants.PausedChain })
  Assert.deepEqual(unpause.input.data, { chain_code: Constants.PausedChain })
  Assert.deepEqual(step(phase, "paused-decided-eligibility").input.chains, Constants.WithdrawerServedChains)
  Assert.ok(names.indexOf("await-decided-epoch") < names.indexOf("pause-consensus"))
  Assert.ok(names.indexOf("pause-consensus") < names.indexOf("withdraw-paused-decided"))
  Assert.ok(names.indexOf("economic-wait-passes") < names.indexOf("released-on-decided-epoch"))
  Assert.ok(names.indexOf("paused-decided-flushed") < names.indexOf("unpause-consensus"))
  Assert.equal(wait.input.wait, WithdrawalWait.economic)
  Assert.deepEqual(released.input, {
    kind: "EconomicClockSteps.ReleasedOnDecidedEpochInput",
    withdrawalName: Constants.PausedDecidedWithdrawal,
    chain: Constants.PausedChain,
    observationName: Constants.PausedDecidedObservation,
    remitClaim: Constants.MaturedClaimAmount
  })
  Assert.equal(matures.input.claim.amount, Constants.MaturedClaimAmount)
})

test("the withdrawer bonds and is verified unscheduled before it withdraws", () => {
  const { build } = planned(),
    bond = child(child(build, "WithdrawalWaitsOnBothClocks"), "BondWithdrawer"),
    unscheduled = step(bond, "withdrawer-unscheduled")
  Assert.equal(unscheduled.runner, WireCollateralTool.runVerifyOperatorStatus)
  Assert.deepEqual(unscheduled.input, {
    kind: "WireCollateralTool.VerifyOperatorStatusInput",
    operatorLabel: Constants.WithdrawerLabel,
    status: SysioContracts.SysioOpregOperatorstatus.OPERATOR_STATUS_UNKNOWN
  })
})

test("the treasury drains right after an economic epoch opens and refunds right after the hold's last one", () => {
  const { build } = planned(),
    group = child(build, "HeldEmissions"),
    names = stepsOf(group).map(entry => entry.name),
    drain = step(group, "drain-spendable-wire"),
    refund = step(group, "refund-spendable-wire")
  Assert.equal(names[names.indexOf("drain-spendable-wire") - 1], "economic-epoch-before-drain")
  Assert.equal(names[names.indexOf("refund-spendable-wire") - 1], "clocks-run-while-held")
  Assert.equal(names[names.indexOf("refund-spendable-wire") + 1], "held-period-paid")
  Assert.equal(drain.input.holder, Constants.TreasuryHolder)
  Assert.equal(refund.input.holder, Constants.TreasuryHolder)
  Assert.equal(step(group, "create-treasury-holder").input.account, Constants.TreasuryHolder)
  Assert.equal(
    step(group, "opp-round-trip-during-hold").options.timeoutMs,
    Constants.RoundTripOptions.timeoutMs
  )
})

test("the hold keeps every chain due while it waits for its economic epoch, and the other economic waits add no traffic", () => {
  const { build } = planned(),
    held = step(child(build, "HeldEmissions"), "economic-epoch-during-hold"),
    drain = step(child(build, "HeldEmissions"), "economic-epoch-before-drain"),
    cord = step(child(build, "AndonCord"), "economic-epoch-under-cord")
  Assert.deepEqual(held.input.keepDueChains, OutpostChainCodenames)
  Assert.deepEqual(drain.input.keepDueChains, [])
  Assert.deepEqual(cord.input.keepDueChains, [])
})

test("the andon cord is pulled, verified throughout the claim, then cleared", () => {
  const { build } = planned(),
    group = child(build, "AndonCord")
  Assert.deepEqual(step(group, "pull-cord").input.data, { reason: Constants.AndonReason })
  Assert.deepEqual(step(group, "clear-cord").input.data, { note: Constants.AndonNote })
  Assert.equal(step(group, "cord-pulled").input.pulled, true)
  Assert.equal(step(group, "cord-still-pulled").input.pulled, true)
  Assert.equal(step(group, "cord-clear").input.pulled, false)
})

test("every observation, withdrawal, snapshot, hold and release is written before a step reads it", () => {
  const { build } = planned(),
    written = new Set()
  for (const entry of stepsOf(build)) {
    const input = entry.input ?? {}
    const reads = [
        ...(input.observationNames ?? []).map(name => `observation:${name}`),
        ...(entry.runner === WireEconomicClockTool.runAwaitEconomicEpochsOpened ||
        entry.runner === WireEconomicClockTool.runRecordClockReading
          ? []
          : input.observationName != null
            ? [`observation:${input.observationName}`]
            : []),
        ...(entry.runner === EconomicClockSteps.runVerifyWithdrawalEligibility || input.withdrawalName == null
          ? []
          : [`withdrawal:${input.withdrawalName}`]),
        ...(entry.runner === EconomicClockSteps.runAwaitEmissionsHeld || input.holdName == null
          ? []
          : [`hold:${input.holdName}`]),
        ...(entry.runner === EconomicClockSteps.runVerifyEmissionsReleased
          ? [`release:${input.releaseName}`]
          : []),
        ...(entry.runner === EconomicClockSteps.runVerifyPayClaimPaid
          ? [`pay:${input.snapshotName}`]
          : []),
        ...(entry.runner === EconomicClockSteps.runVerifyWithdrawalMatured
          ? [`wait:${input.withdrawalName}.${WithdrawalWait.economic}`]
          : [])
      ],
      writes = [
        ...(entry.runner === WireEconomicClockTool.runAwaitEconomicEpochsOpened ||
        entry.runner === WireEconomicClockTool.runRecordClockReading
          ? [`observation:${input.observationName}`]
          : []),
        ...(entry.runner === EconomicClockSteps.runVerifyWithdrawalEligibility
          ? [`withdrawal:${input.withdrawalName}`]
          : []),
        ...(entry.runner === EconomicClockSteps.runAwaitEmissionsHeld ? [`hold:${input.holdName}`] : []),
        ...(entry.runner === EconomicClockSteps.runAwaitEmissionsReleased
          ? [`release:${input.releaseName}`]
          : []),
        ...(entry.runner === EconomicClockSteps.runRecordPayClaim ? [`pay:${input.snapshotName}`] : []),
        ...(entry.runner === EconomicClockSteps.runAwaitWithdrawalWaitPassed
          ? [`wait:${input.withdrawalName}.${input.wait}`]
          : [])
      ]
    reads.forEach(name => Assert.ok(written.has(name), `${entry.name} reads ${name} before any step writes it`))
    writes.forEach(name => written.add(name))
  }
})

test("the withdrawer serves every outpost chain, so each request waits on every chain's guard", () => {
  const { build } = planned(),
    joins = stepsOf(child(child(build, "WithdrawalWaitsOnBothClocks"), "ProvisionWithdrawer")).filter(
      entry => entry.input?.kind === "WireOperatorProvisioningTool.ChainJoinInput"
    )
  Assert.deepEqual(
    joins.map(entry => entry.input.chain),
    [...OutpostChainCodenames]
  )
  Assert.deepEqual([...Constants.WithdrawerServedChains], [...OutpostChainCodenames])
  Assert.ok(Constants.WithdrawerServedChains.includes(Constants.PausedChain))
})

/** The worst real length (s) of one kept-due 60 s consensus epoch: pump latency, relay poll and a block on top. */
const KeptDueCycleSec = 73
/** The crank lag the clock-independence bound allows between its two readings (s). */
const CrankLagSec = 30

test("the clock-independence window proves consensus faster from the envelope, with two epochs of slack", () => {
  const effectiveEpochSec = ProtocolTiming.effectiveEpochSec(Constants.EpochDurationSec),
    windowSec = observationEpochs => (observationEpochs - 1) * Constants.EconomicEpochDurationSec - CrankLagSec,
    slackEpochs = observationEpochs =>
      windowSec(observationEpochs) / KeptDueCycleSec - windowSec(observationEpochs) / effectiveEpochSec,
    economicAdvanced = Constants.ClockObservationEpochs - 1,
    lowerBound = Math.floor(windowSec(Constants.ClockObservationEpochs) / effectiveEpochSec)
  Assert.equal(Constants.ClockObservationEpochs, 5)
  // The kept-due lower bound alone exceeds the economic epochs the window opens.
  Assert.ok(lowerBound > economicAdvanced, `${lowerBound} <= ${economicAdvanced}`)
  // A healthy kept-due chain closes at least two epochs more than that bound...
  Assert.ok(Math.floor(windowSec(Constants.ClockObservationEpochs) / KeptDueCycleSec) - lowerBound >= 2)
  Assert.ok(slackEpochs(Constants.ClockObservationEpochs) >= 2)
  // ...which one economic epoch fewer would not leave.
  Assert.ok(slackEpochs(Constants.ClockObservationEpochs - 1) < 2)
})
