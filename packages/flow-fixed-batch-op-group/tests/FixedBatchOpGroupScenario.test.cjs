const Assert = require("node:assert/strict")
const { test, afterEach, mock } = require("node:test")

const { OutpostChainCodename } = require("@wireio/cluster-tool-shared")
const {
  BatchOperatorSchedule,
  ClusterBuild,
  MinBatchOperatorGroups,
  NodeConfig,
  NodeRole,
  OutputStore,
  ProtocolTiming,
  Steps,
  WireOperatorProvisioningTool
} = require("@wireio/cluster-tool")

const { FixedBatchOpGroupScenario } = require("../lib/FixedBatchOpGroupScenario.js")
const {
  FixedBatchOpGroupScenarioConstants: Constants
} = require("../lib/FixedBatchOpGroupScenarioConstants.js")
const { FixedBatchOpGroupSteps } = require("../lib/steps/FixedBatchOpGroupSteps.js")

afterEach(() => mock.restoreAll())

const Ethereum = OutpostChainCodename.ETHEREUM,
  Solana = OutpostChainCodename.SOLANA

/** The planned nodes: a producer and the four bootstrapped batch operators' relays. */
const PlannedNodes = [
  { role: NodeRole.producer, name: "node_00", batchOperatorLabel: null },
  ...Constants.BatchOperatorLabels.map((label, index) => ({
    role: NodeRole.batch_operator,
    name: `node_0${index + 1}`,
    batchOperatorLabel: label
  }))
]

/** The scenario's plan over its own defaults, with the node plan stubbed. */
function planned() {
  mock.method(NodeConfig, "plan", () => PlannedNodes)
  const scenario = new FixedBatchOpGroupScenario(),
    config = {
      ...scenario.defaults,
      outpostEpochDurationSec: { [Ethereum]: Constants.EpochDurationSec, [Solana]: Constants.EpochDurationSec }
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

/** The step names under a node, in plan order. */
function namesOf(node) {
  return stepsOf(node).map(entry => entry.name)
}

test("runs one group of three and a standby: production's fixed schedule", () => {
  const { defaults } = new FixedBatchOpGroupScenario(),
    schedule = BatchOperatorSchedule.resolve(defaults)
  Assert.equal(defaults.batchOperatorCount, 4)
  Assert.equal(defaults.operatorsPerEpoch, 3)
  Assert.equal(defaults.batchOpGroups, MinBatchOperatorGroups)
  Assert.deepEqual(schedule, { operatorsPerEpoch: 3, batchOpGroups: 1, batchOperatorMinimumActive: 3 })
  Assert.equal(defaults.epochDurationSec, Constants.EpochDurationSec)
  Assert.equal(defaults.syndicationChallengeWindowSec, ProtocolTiming.SyndicationChallengeWindowSec)
})

test("plans one phase group per claim, so a failure names its phase", () => {
  const { build } = planned()
  Assert.deepEqual(
    build.children.map(group => group.name),
    ["GroupHolds", "MemberLeaves", "ReplacementTakesDuty"]
  )
})

test("the group holds across an advance kept due", () => {
  const { build, config } = planned(),
    group = child(build, "GroupHolds"),
    steps = stepsOf(group)
  Assert.deepEqual(namesOf(group), ["initial-group", "record-group-holds", "group-decides", "group-unchanged"])
  Assert.equal(steps[0].runner, FixedBatchOpGroupSteps.runVerifyGroupHolds)
  Assert.deepEqual(steps[0].input.groupLabels, Constants.InitialGroupLabels)
  Assert.equal(steps[0].input.standbyLabel, Constants.StandbyLabel)
  Assert.equal(steps[1].input.snapshotName, Constants.GroupHoldsSnapshot)
  Assert.equal(steps[2].input.snapshotName, Constants.GroupHoldsSnapshot)
  Assert.equal(
    steps[2].options.timeoutMs,
    Steps.epochAdvance.everyChainAdvanceBudgetMs(config) + ProtocolTiming.PollDeadlineBufferMs
  )
})

test("the member leaves every outpost chain, one step per chain", () => {
  const { build } = planned(),
    steps = stepsOf(child(build, "MemberLeaves"))
  Assert.deepEqual(steps.map(step => step.name), ["leave-ethereum", "leave-solana"])
  steps.forEach(step => Assert.equal(step.runner, WireOperatorProvisioningTool.runChainLeave))
  Assert.deepEqual(
    steps.map(step => [step.input.label, step.input.chain]),
    [[Constants.LeavingMemberLabel, Ethereum], [Constants.LeavingMemberLabel, Solana]]
  )
})

test("each chain announces the replacement, then puts it on duty, then decides with the standby", () => {
  const { build, config } = planned(),
    group = child(build, "ReplacementTakesDuty"),
    steps = stepsOf(group)
  Assert.deepEqual(group.children.map(phase => phase.name), ["AnnouncedThenOnDuty", "StandbyDecides"])
  Assert.deepEqual(namesOf(group), [
    "ethereum-announces-replacement",
    "ethereum-replacement-on-duty",
    "solana-announces-replacement",
    "solana-replacement-on-duty",
    "stop-held-member",
    "record-replaced-group",
    "replaced-group-decides",
    "restart-held-member",
    "replaced-group-holds"
  ])
  const [announceEthereum, dutyEthereum, announceSolana, dutySolana, stop, record, decides, restart, holds] = steps
  Assert.equal(announceEthereum.runner, FixedBatchOpGroupSteps.runAwaitGroupAnnounced)
  Assert.deepEqual(announceEthereum.input.currentLabels, Constants.InitialGroupLabels)
  Assert.deepEqual(announceEthereum.input.nextLabels, Constants.ReplacedGroupLabels)
  Assert.equal(
    announceEthereum.options.timeoutMs,
    Steps.epochAdvance.epochAdvanceBudgetMs(config, Ethereum) + ProtocolTiming.PollDeadlineBufferMs
  )
  Assert.equal(dutyEthereum.runner, FixedBatchOpGroupSteps.runAwaitGroupOnDuty)
  Assert.deepEqual(dutyEthereum.input, {
    kind: "FixedBatchOpGroupSteps.GroupOnDutyInput",
    chain: Ethereum,
    groupLabels: Constants.ReplacedGroupLabels
  })
  Assert.equal(announceSolana.runner, FixedBatchOpGroupSteps.runAwaitGroupAnnounced)
  Assert.equal(announceSolana.input.chain, Solana)
  Assert.equal(dutySolana.runner, FixedBatchOpGroupSteps.runAwaitGroupOnDuty)
  Assert.equal(dutySolana.input.chain, Solana)
  const held = PlannedNodes.find(node => node.batchOperatorLabel === Constants.HeldMemberLabel)
  Assert.equal(stop.input.nodeName, held.name)
  Assert.equal(restart.input.nodeName, held.name)
  Assert.equal(record.input.snapshotName, Constants.ReplacedGroupSnapshot)
  Assert.equal(decides.input.snapshotName, Constants.ReplacedGroupSnapshot)
  Assert.deepEqual(holds.input.groupLabels, Constants.ReplacedGroupLabels)
  Assert.equal(holds.input.standbyLabel, Constants.LeavingMemberLabel)
})

test("refuses a plan without a relay for the held member", () => {
  mock.method(NodeConfig, "plan", () => PlannedNodes.filter(node => node.batchOperatorLabel !== Constants.HeldMemberLabel))
  const scenario = new FixedBatchOpGroupScenario(),
    build = ClusterBuild.forContext({
      outputs: new OutputStore(),
      config: {
        ...scenario.defaults,
        outpostEpochDurationSec: { [Ethereum]: Constants.EpochDurationSec, [Solana]: Constants.EpochDurationSec }
      }
    })
  Assert.throws(() => scenario.plan(build), /no planned relay for batchop.c/)
})
