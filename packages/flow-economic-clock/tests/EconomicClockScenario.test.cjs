const Assert = require("node:assert/strict")
const { test } = require("node:test")

const { SysioContracts } = require("@wireio/sdk-core")
const {
  createUniformOutpostEpochDurations,
  OutpostChainCodenames
} = require("@wireio/cluster-tool-shared")
const {
  ClusterBuild,
  OutputStore,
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

test("runs every chain's consensus epoch at the flow's duration and the economic clock at three times it", () => {
  const {
    scenario: { defaults },
    config
  } = planned()
  Assert.equal(defaults.epochDurationSec, Constants.EpochDurationSec)
  Assert.equal(defaults.economicEpochDurationSec, Constants.EconomicEpochDurationSec)
  OutpostChainCodenames.forEach(chain =>
    Assert.equal(config.economicEpochDurationSec, 3 * config.outpostEpochDurationSec[chain], chain)
  )
  Assert.equal(defaults.producerCount, Constants.ProducerCount)
})

test("a request right after an economic tick passes every chain's consensus guard at least one of its epochs before the next tick", () => {
  const { config } = planned()
  OutpostChainCodenames.forEach(chain => {
    const epochDurationSec = config.outpostEpochDurationSec[chain],
      // The request lands as the tick opens its economic epoch. At the latest, the chain advanced
      // just as it landed, so its guard passes once its whole count of the chain's epochs has closed.
      guardPassedSec = WireCollateralTool.WithdrawWaitConsensusEpochs * epochDurationSec,
      // Seconds between the guard passing and the tick one economic epoch after the request's.
      guardMarginSec = economicEpochDurationSec => economicEpochDurationSec - guardPassedSec
    Assert.ok(
      guardMarginSec(config.economicEpochDurationSec) >= epochDurationSec,
      `the ${chain} guard passes ${guardMarginSec(config.economicEpochDurationSec)} s before the next economic tick`
    )
    // At twice the chain's consensus epoch its guard passes only as the next tick opens: the two race.
    Assert.equal(guardMarginSec(2 * epochDurationSec), 0, chain)
  })
})

test("plans one phase group per phase, so a failure names its phase", () => {
  const { build } = planned()
  Assert.deepEqual(
    build.children.map(group => group.name),
    ["ClocksIndependent", "WithdrawalWaitsOnBothClocks", "HeldEmissions", "AndonCord"]
  )
})

test("the clock-independence phase observes six economic epochs and asserts over that observation", () => {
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
  const { ProtocolTiming } = require("@wireio/cluster-tool"),
    economicAdvanced = Constants.ClockObservationEpochs - 1,
    windowSec = economicAdvanced * Constants.EconomicEpochDurationSec - CrankLagSec,
    lowerBound = Math.floor(windowSec / ProtocolTiming.effectiveEpochSec(Constants.EpochDurationSec))
  Assert.equal(Constants.ClockObservationEpochs, 6)
  // The kept-due lower bound alone exceeds the economic epochs the window opens.
  Assert.ok(lowerBound > economicAdvanced, `${lowerBound} <= ${economicAdvanced}`)
  // A healthy kept-due chain closes at least two epochs more than that bound.
  Assert.ok(Math.floor(windowSec / KeptDueCycleSec) - lowerBound >= 2)
  Assert.ok(windowSec / KeptDueCycleSec - windowSec / ProtocolTiming.effectiveEpochSec(Constants.EpochDurationSec) >= 2)
})
