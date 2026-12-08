const assert = require("node:assert/strict")
const { test } = require("node:test")
const { SysioContracts } = require("@wireio/sdk-core")
const { ClusterBuild, OutputStore } = require("@wireio/cluster-tool")
const {
  EthereumTokenCustodyScenario
} = require("../lib/EthereumTokenCustodyScenario.js")

const { SysioCustTokenRiskTier } = SysioContracts

function stepsOf(node) {
  return node.steps ? [...node.steps] : node.children.flatMap(stepsOf)
}

function planSteps() {
  const build = ClusterBuild.forContext({ outputs: new OutputStore(), config: {} })
  new EthereumTokenCustodyScenario().plan(build)
  return stepsOf(build)
}

function assertOrder(names, expected) {
  const positions = expected.map(name => names.indexOf(name))
  expected.forEach((name, index) =>
    assert.notEqual(positions[index], -1, `${name} is not planned`)
  )
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b))
}

test("every step name is unique", () => {
  const names = planSteps().map(step => step.name)
  assert.equal(new Set(names).size, names.length)
})

test("the journey runs the design's steps in order, the LIQETH redemption inside the pause", () => {
  assertOrder(
    planSteps().map(step => step.name),
    [
      "set-custody-token",
      "propose-strict",
      "OTHERUSD-config-result-1",
      "OTHERUSD-config-result-2",
      "USDCETH-config-result-1",
      "deposit-wrong-tier",
      "deposit",
      "deposit-credited",
      "transfer",
      "withdraw-settled",
      "deposit-unlinked-parked",
      "link-usdclate",
      "sweep-position",
      "withdraw-pending-blacklisted",
      "withdrawal-cancelled",
      "refund-cancelled",
      "delist-depositor",
      "refund-settled",
      "screened-transfer",
      "screened-withdraw",
      "unscreen-holder",
      "ethereum-syndicate",
      "liqeth-delivered",
      "pause-token",
      "incident-open",
      "liqeth-settled",
      "unpause-token",
      "USDCETH-config-result-10",
      "clear-incident",
      "pay-pending",
      "final-position"
    ]
  )
})

test("only the first deposit acknowledges the strict tier, and it is refused", () => {
  const steps = planSteps()
  const inputOf = name => steps.find(step => step.name === name).input
  const wrong = inputOf("deposit-wrong-tier")
  assert.equal(wrong.riskTier, SysioCustTokenRiskTier.TOKEN_RISK_TIER_STRICT)
  assert.equal(wrong.refusal, "WIRE_RiskTierMismatch")
  const right = inputOf("deposit")
  assert.equal(right.riskTier, SysioCustTokenRiskTier.TOKEN_RISK_TIER_ISSUER_RISK)
  assert.equal(right.refusal, undefined)
})

test("the scenario opts into the bond providers' imported LIQSOL", () => {
  const { defaults } = new EthereumTokenCustodyScenario()
  assert.equal(defaults.enableMockSyndicationImport, true)
  assert.equal(defaults.enableMockLiqPools, true)
})
