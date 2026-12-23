const Assert = require("node:assert/strict")
const { test, afterEach, mock } = require("node:test")
const { SysioContracts } = require("@wireio/sdk-core")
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

// A relay's 1-lamport yield released by the same crank adds to `released` but is not the syndication's tranche;
// one still held stays in its own item, outside the syndication's remainder.
for (const [label, yieldReleased, yieldHeld, error] of [
  ["no yield", 0n, 0n, 0n],
  ["a released 1-lamport yield", 1n, 0n, 0n],
  ["a held 1-lamport yield", 0n, 1n, 0n],
  ["a tranche one unit short", 0n, 0n, -1n],
  ["a tranche one unit short beside a released yield", 1n, 0n, -1n],
  ["a tranche one unit short beside a held yield", 0n, 1n, -1n]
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
      yield_total: String(yieldReleased + yieldHeld)
    }))
    mock.method(WireSyndicationTool, "readItems", async () =>
      yieldHeld > 0n ? [Retained, { kind: "YIELD", remaining: String(yieldHeld) }] : [Retained]
    )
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

/** Pre-intake balances shared by the INVALID accounting tests. */
const Before = {
  outstanding: 7_000_000_000n,
  holder: 123456n,
  bonder: 9_000_000_000n,
  fees: 400_000_000n,
  challenger: 500_000_000n
}

/** The hold bond the challenged request charged. */
const Hold = 200_000_000n

/** What `sysio.synd` records on the INVALID envelope when a yield of `yieldReleased` was released beside the tranche. */
function invalidEnvelope(yieldReleased) {
  const released = Constants.Burst + yieldReleased
  return {
    state: SysioContracts.SysioSyndEnvelopeState.INVALID,
    synd_total: String(Constants.Amount),
    yield_total: String(yieldReleased),
    released: String(released),
    burned: String(Constants.Amount - Constants.Burst + released),
    forfeit: String(SyndicationScenario.coveredOf(Constants.Amount + yieldReleased)),
    challenge_extra: "0"
  }
}

/** What the challenger holds once the crank returned its extra: the hold bond waits for its claim. */
const Refunded = Before.challenger - Hold
/** What the challenger holds once it claimed its hold bond and the bounty. */
const Claimed = Before.challenger + Constants.Bounty

/** The step named `name` of a freshly planned scenario, with `Before` recorded and the shadow reads mocked. */
function invalidStep(name, envelope, bonderLoss, challenger) {
  const ctx = { outputs: new OutputStore(), config: { dataPath: "/tmp/unused-unit-wallet" } },
    build = ClusterBuild.forContext(ctx),
    released = BigInt(envelope.released),
    forfeit = SyndicationScenario.coveredOf(BigInt(envelope.synd_total) + BigInt(envelope.yield_total)),
    fee = SyndicationScenario.feeOf(Constants.Burst, Constants.FeeBps),
    balances = {
      [Constants.User.account]: Before.holder + Constants.Burst - fee,
      [SyndicationScenario.Bonder]: Before.bonder - bonderLoss,
      [Constants.Challenger.account]: challenger
    }
  new SyndicationChallengeScenario().plan(build)
  const step = steps(build).find(value => value.name === name)
  Assert.ok(step, `flow must contain ${name}`)
  ctx.outputs
    .set(Constants.Before, Before)
    .set(Constants.Hold, Hold)
    .set(Constants.Epoch, 4)
    .set(Constants.Request, 9)
    .set(Constants.ClaimError, "")
  mock.method(SyndicationScenario, "readEnvelope", async () => envelope)
  mock.method(WireSyndicationTool, "readRequest", async () => ({ forfeit_pending: "0" }))
  mock.method(WireSyndicationTool, "readItems", async () => [])
  mock.method(WireSyndicationTool, "readOutstanding", async () => Before.outstanding)
  mock.method(SyndicationScenario, "readBalance", async (_ctx, account) => balances[account])
  mock.method(
    SyndicationScenario,
    "readFees",
    async () => Before.fees - Constants.Bounty + fee + forfeit - released
  )
  return () => step.runner(ctx, step.input, new AbortController().signal)
}

// sysio.synd burns the unreleased syndication plus all of `released` and forfeits the bond, which covers the
// syndication and yield rounded up to the bond increment: a released 1-lamport yield raises both past Amount.
for (const [label, yieldReleased, field, error] of [
  ["no yield", 0n, "burned", 0n],
  ["a released 1-lamport yield", 1n, "burned", 0n],
  ["a burn one unit short", 0n, "burned", -1n],
  ["a burn without the released yield", 1n, "burned", -1n],
  ["a forfeit one unit over", 0n, "forfeit", 1n],
  ["a forfeit of the syndication alone beside a released yield", 1n, "forfeit", -SyndicationScenario.Increment]
])
  test(`INVALID accounting burns and forfeits what the contract does: ${label}`, async () => {
    const envelope = invalidEnvelope(yieldReleased),
      expected = BigInt(envelope[field]),
      run = invalidStep(
        "invalid-accounting",
        { ...envelope, [field]: String(expected + error) },
        BigInt(envelope.forfeit),
        Refunded
      )
    if (error === 0n) await run()
    else await Assert.rejects(run, { actual: expected + error, expected })
  })

// The forfeited bonder lost its whole bond, the envelope's forfeit, not the syndicated Amount alone.
for (const [label, yieldReleased, bonderLoss] of [
  ["no yield", 0n, Constants.Amount],
  ["a released 1-lamport yield", 1n, Constants.Amount + SyndicationScenario.Increment],
  ["a released 1-lamport yield charged as Amount", 1n, Constants.Amount]
])
  test(`settled claims leave the bonder short its forfeit: ${label}`, async () => {
    const envelope = invalidEnvelope(yieldReleased),
      forfeit = BigInt(envelope.forfeit),
      run = invalidStep("claims-settled", envelope, bonderLoss, Claimed)
    if (bonderLoss === forfeit) await run()
    else await Assert.rejects(run, { actual: Before.bonder - bonderLoss, expected: Before.bonder - forfeit })
  })

// An upheld challenge costs nothing: the crank returns the extra, the claim the hold bond and the bounty.
for (const [name, expected] of [
  ["invalid-accounting", Refunded],
  ["claims-settled", Claimed]
])
  for (const kept of [0n, Constants.Extra])
    test(`${name} requires the challenger's extra back: ${kept} kept`, async () => {
      const envelope = invalidEnvelope(0n),
        run = invalidStep(name, envelope, BigInt(envelope.forfeit), expected - kept)
      if (kept === 0n) await run()
      else await Assert.rejects(run, { actual: expected - kept, expected })
    })
