const assert = require("node:assert/strict")
const { afterEach, mock, test } = require("node:test")

const { ClusterBuild, ClusterBuildDefaults, NodeConfig, NodeRole, OutputStore } = require("@wireio/cluster-tool")
const { SysioContracts } = require("@wireio/sdk-core")

const { SolanaSplCustodyScenario } = require("../lib/SolanaSplCustodyScenario.js")
const { RiskTierNotAcknowledged } = require("../lib/SolanaSplCustodyFixture.js")

const { SysioCustChainKind, SysioCustTokenRiskTier } = SysioContracts
const DepositKind = "SolanaSplCustodyFixture.DepositInput"
const IssuerJourney = [
  "SPLUSD-fund-splholder-ram", "SPLUSD-fund-splreceiver-ram", "SPLUSD-deposit-wrong-tier", "SPLUSD-deposit", "SPLUSD-transfer", "SPLUSD-withdraw",
  "SPLUSD-settled", "SPLUSD-freeze-receiver", "SPLUSD-withdraw-to-frozen",
  "SPLUSD-pending-frozen-recipient", "SPLUSD-cancel-pending", "SPLUSD-recredited",
  "SPLUSD-thaw-receiver", "SPLUSD-screen-holder", "SPLUSD-screened-transfer",
  "SPLUSD-screened-withdraw", "SPLUSD-unscreen-holder", "SPLUSD-freeze-vault",
  "SPLUSD-incident-open", "SPLTWO-redeposit", "SPLUSD-thaw-vault",
  "SPLUSD-clearing-config", "SPLUSD-clear", "SPLUSD-cleared", "liqs-after-replay"
]

/** The strict pairs' final step, before the issuer pair's first. */
const LastStrictStep = "refund-closed"

const Relays = [{ role: NodeRole.batch_operator, name: "node-01" }]

afterEach(() => mock.restoreAll())

function steps(node) {
  return node.steps ? [...node.steps] : node.children.flatMap(steps)
}

function plannedSteps() {
  mock.method(NodeConfig, "plan", () => [
    { role: NodeRole.producer, name: "node-00" },
    ...Relays
  ])
  const build = ClusterBuild.forContext({ outputs: new OutputStore(), config: {} })
  new SolanaSplCustodyScenario().plan(build)
  return steps(build)
}

function stepNamed(planned, name) {
  const step = planned.find(candidate => candidate.name === name)
  assert.ok(step, `no step named ${name}`)
  return step
}

test("every planned step name is unique", () => {
  const names = plannedSteps().map(step => step.name)
  assert.equal(new Set(names).size, names.length)
})

test("the issuer journey runs in order after the strict pairs", () => {
  const names = plannedSteps().map(step => step.name),
    indices = IssuerJourney.map(name => names.indexOf(name))
  indices.forEach((index, position) =>
    assert.ok(index >= 0, `${IssuerJourney[position]} is not planned`))
  indices.slice(1).forEach((index, position) =>
    assert.ok(index > indices[position],
      `${IssuerJourney[position + 1]} runs before ${IssuerJourney[position]}`))
  const lastStrict = names.indexOf(LastStrictStep)
  assert.ok(lastStrict >= 0, `${LastStrictStep} is not planned`)
  assert.ok(indices[0] > lastStrict, "the issuer journey follows the strict pairs")
})

test("deposits carry the tier their depositor acknowledges", () => {
  const planned = plannedSteps(),
    wrongTier = stepNamed(planned, "SPLUSD-deposit-wrong-tier").input,
    issuer = stepNamed(planned, "SPLUSD-deposit").input,
    redeposit = stepNamed(planned, "SPLTWO-redeposit").input
  assert.equal(wrongTier.riskTier, SysioCustTokenRiskTier.TOKEN_RISK_TIER_STRICT)
  assert.equal(wrongTier.refusal, RiskTierNotAcknowledged)
  assert.equal(issuer.riskTier, SysioCustTokenRiskTier.TOKEN_RISK_TIER_ISSUER_RISK)
  assert.equal(issuer.refusal, undefined)
  assert.equal(redeposit.riskTier, SysioCustTokenRiskTier.TOKEN_RISK_TIER_STRICT)
  const deposits = planned.filter(step => step.input?.kind === DepositKind)
  assert.ok(deposits.length > 3, "the scenario plans every pair's deposits")
  deposits.forEach(step =>
    assert.notEqual(step.input.riskTier, undefined, `${step.name} has no tier`))
})

test("the issuer pair's accounts get a RAM grant before the transfer", () => {
  const planned = plannedSteps()
  ;["splholder", "splreceiver"].forEach(account => {
    const grant = stepNamed(planned, `SPLUSD-fund-${account}-ram`).input
    assert.equal(grant.kind, "AccountSteps.RamGrantInput")
    assert.equal(grant.account, account)
    assert.equal(grant.ramBytes, ClusterBuildDefaults.CustodyAccountRamBytes)
  })
})

test("screening and unscreening name the same WIRE holder", () => {
  const planned = plannedSteps(),
    screen = stepNamed(planned, "SPLUSD-screen-holder").input.data,
    unscreen = stepNamed(planned, "SPLUSD-unscreen-holder").input.data
  assert.deepEqual(screen, unscreen)
  assert.deepEqual(screen.addresses, [
    { kind: SysioCustChainKind.CHAIN_KIND_WIRE, account: "splholder", address: "" }
  ])
})

test("the pending withdrawal cancelled is the issuer pair's second", () => {
  const data = stepNamed(plannedSteps(), "SPLUSD-cancel-pending").input.data
  assert.equal(data.token_code, "SPLUSD")
  assert.equal(data.desyndication_id, "2")
})
