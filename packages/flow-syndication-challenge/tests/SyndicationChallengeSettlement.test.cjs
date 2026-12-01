const Assert = require("node:assert/strict")
const { test, afterEach, mock } = require("node:test")
const {
  ClusterBuild,
  OutputStore,
  SyndicationScenario,
  SolanaFundingTool,
  SolanaLiqSyndicationTool,
  WireSyndicationTool
} = require("@wireio/cluster-tool")
const StepTools = require("@wireio/cluster-tool/lib/cjs/orchestration/StepTools.js")
const {
  SyndicationChallengeScenario
} = require("../lib/SyndicationChallengeScenario.js")
const {
  SyndicationChallengeScenarioConstants: Constants
} = require("../lib/SyndicationChallengeScenarioConstants.js")
afterEach(() => mock.restoreAll())

function steps(node) {
  return node.steps ? [...node.steps] : node.children.flatMap(steps)
}

for (const complete of [true, false])
  test(`settlement requires the complete destination balance: ${complete}`, async () => {
    const ctx = {
        outputs: new OutputStore(),
        config: { dataPath: "/tmp/unused-unit-wallet" }
      },
      build = ClusterBuild.forContext(ctx),
      baseline = 123456n,
      expected =
        baseline +
        Constants.Burst -
        SyndicationScenario.feeOf(Constants.Burst, Constants.FeeBps) +
        Constants.ProbeAmount,
      balance = complete ? expected : expected - 1n
    new SyndicationChallengeScenario().plan(build)
    const step = steps(build).find(value => value.name === "probe-in-wallet")
    Assert.ok(step, "flow must contain its final wallet settlement assertion")
    mock.method(StepTools, "pollUntil", async (label, predicate) => {
      Assert.ok(await predicate(), "destination remains incomplete")
    })
    mock.method(SyndicationScenario, "readBalance", async () => balance)

    ctx.outputs.set(Constants.Before, { holder: baseline })
    mock.method(
      SyndicationScenario,
      "readSyndicationReleased",
      async () => Constants.ProbeAmount
    )

    const run = () => step.runner(ctx, step.input, new AbortController().signal)
    if (complete) await run()
    else await Assert.rejects(run, /destination remains incomplete/)
  })

/** The challenged envelope's syndication item, still holding what the burst left. */
const Retained = { kind: "SYNDICATION", remaining: String(Constants.Amount - Constants.Burst) }

// A relay's 1-lamport yield released by the same crank adds to `released` but is not the syndication's tranche.
for (const [label, yieldReleased, error] of [
  ["no yield", 0n, 0n],
  ["a released 1-lamport yield", 1n, 0n],
  ["a tranche one unit short", 0n, -1n],
  ["a tranche one unit short beside a released yield", 1n, -1n]
])
  test(`partial release counts only the syndication's tranche: ${label}`, async () => {
    const ctx = {
        outputs: new OutputStore(),
        config: { dataPath: "/tmp/unused-unit-wallet" },
        wire: {
          getSysioContract: () => ({
            tables: { bondconfig: { query: async () => ({ rows: [{ hold_bps: 0 }], more: false }) } }
          })
        }
      },
      build = ClusterBuild.forContext(ctx),
      holder = 123456n
    new SyndicationChallengeScenario().plan(build)
    const step = steps(build).find(value => value.name === "partial-release" && value.input == null)
    Assert.ok(step, "flow must verify its partial release")
    ctx.outputs.set(Constants.Before, { holder }).set(Constants.Epoch, 4).set(Constants.Request, 9)
    mock.method(SyndicationScenario, "readEnvelope", async () => ({
      released: String(Constants.Burst + error + yieldReleased),
      yield_total: String(yieldReleased)
    }))
    mock.method(WireSyndicationTool, "readItems", async () => [Retained])
    mock.method(WireSyndicationTool, "readRequest", async () => ({
      bounty: String(Constants.Bounty),
      covered: String(Constants.Amount)
    }))
    mock.method(
      SyndicationScenario,
      "readBalance",
      async () => holder + Constants.Burst - SyndicationScenario.feeOf(Constants.Burst, Constants.FeeBps)
    )
    const run = () => step.runner(ctx, step.input, new AbortController().signal)
    if (error === 0n) await run()
    else await Assert.rejects(run, { actual: Constants.Burst + error, expected: Constants.Burst })
  })
