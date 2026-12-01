const Assert = require("node:assert/strict")
const { test, afterEach, mock } = require("node:test")
const { ClusterBuild, OutputStore, SyndicationScenario, WireSyndicationTool } = require("@wireio/cluster-tool")
const { SyndicationRateLimitScenario } = require("../lib/SyndicationRateLimitScenario.js")
const { SyndicationRateLimitScenarioConstants: Constants } = require("../lib/SyndicationRateLimitScenarioConstants.js")

afterEach(() => mock.restoreAll())

function steps(node) {
  return node.steps ? [...node.steps] : node.children.flatMap(steps)
}

/** A bucket tick `seconds` past a fixed origin, as the contract's `time_point_sec`. */
function tickAt(seconds) {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString().slice(0, 19)
}

/** The scenario pair's syndication bucket at `level`, ticked at `seconds`. */
function bucketAt(level, seconds) {
  return {
    chain_code: SyndicationScenario.Chain,
    token_code: SyndicationScenario.Token,
    level: String(level),
    last_refill: tickAt(seconds)
  }
}

/** B's item, unreleased: what a syndication still holds is never yield. */
const PendingSyndication = {
  id: "5",
  kind: "SYNDICATION",
  amount: String(Constants.AmountB),
  remaining: String(Constants.AmountB)
}

/**
 * The 1-lamport LIQ_YIELD a relay's paced crank can put into the envelope: absent, released (whole into
 * `released`, its item erased) or still held (its item left, nothing in `released`).
 */
const Yields = {
  "no yield": { total: 0n, released: 0n, items: [] },
  "a released 1-lamport yield": { total: 1n, released: 1n, items: [] },
  "a held 1-lamport yield": {
    total: 1n,
    released: 0n,
    items: [{ id: "4", kind: "YIELD", amount: "1", remaining: "1" }]
  }
}

/** A genuine release error: the syndications released one base unit fewer or more than the check expects. */
const ReleaseErrors = [-1n, 1n]

/** Serve the scenario envelope, whose syndications released `syndicated`, beside `yieldState`, and its items. */
function serveEnvelope(syndicated, yieldState = Yields["no yield"]) {
  mock.method(SyndicationScenario, "readEnvelope", async () => ({
    released: String(syndicated + yieldState.released),
    yield_total: String(yieldState.total)
  }))
  mock.method(WireSyndicationTool, "readItems", async () => [PendingSyndication, ...yieldState.items])
}

/** Run `first-burst-exact` after a first crank whose syndications released `syndicated` beside `yieldState`. */
async function runFirstBurst(syndicated, yieldState) {
  const ctx = { outputs: new OutputStore(), config: { dataPath: "/tmp/unused-unit-wallet" } },
    build = ClusterBuild.forContext(ctx)
  new SyndicationRateLimitScenario().plan(build)
  const step = steps(build).find(value => value.name === "first-burst-exact")
  Assert.ok(step)
  ctx.outputs.set(Constants.Epoch, 1)
  mock.method(WireSyndicationTool, "readBucket", async () => bucketAt(0, 5))
  mock.method(SyndicationScenario, "readBalance", async (_ctx, account) =>
    account === Constants.UserA.account ? Constants.Burst : 0n)
  serveEnvelope(syndicated, yieldState)
  await step.runner(ctx, step.input, new AbortController().signal)
  Assert.deepEqual(ctx.outputs.assert(Constants.FirstBucket), bucketAt(0, 5))
}

for (const [name, yieldState] of Object.entries(Yields)) {
  test(`first-burst-exact counts only the syndications' release: ${name}`, async () => {
    await runFirstBurst(Constants.Burst, yieldState)
  })
  for (const error of ReleaseErrors)
    test(`first-burst-exact refuses a release off by ${error}: ${name}`, async () => {
      await Assert.rejects(runFirstBurst(Constants.Burst + error, yieldState), {
        actual: Constants.Burst + error,
        expected: Constants.Burst
      })
    })
}

const Synd = "sysio.synd"

/** A traced crank half a second past `seconds`, logging one release of `token` per gross. */
function releasing(seconds, grosses, token = SyndicationScenario.Token) {
  return {
    id: `crank-${seconds}`,
    block_time: `${tickAt(seconds)}.500`,
    actions: [
      { receiver: Synd, account: Synd, name: "crank", data: "", params: { limit: SyndicationScenario.CrankLimit } },
      ...grosses.map(gross => ({
        receiver: Synd,
        account: Synd,
        name: Constants.ReleaseAction,
        data: "",
        params: {
          receipt: { chain_code: SyndicationScenario.Chain, token_code: token, epoch_index: 1, gross: String(gross) }
        }
      }))
    ]
  }
}

test("the intake leaves every refill crank work it cannot release in one burst", () => {
  const afterFirstBurst = Constants.Intake - Constants.Burst
  // The refill crank releases at most one burst, so work always remains for the final crank.
  Assert.ok(afterFirstBurst > Constants.Burst)
  // It releases at least one second of refill, so a full bucket later drains the rest.
  Assert.ok(afterFirstBurst - Constants.Refill <= Constants.Burst)
})

// The partial refill ticked at 2 s and released A's overflow (25 s of refill), leaving 76 s of refill queued.
const R = Constants.Refill,
  RefillReleased = Constants.Burst + Constants.Overflow,
  Remaining = Constants.Intake - RefillReleased,
  RefillBlock = 100,
  // A closeenv's inline crank 40 s into the full-refill wait releases that refill.
  MidWait = releasing(42, [40n * R]),
  AfterMidWait = Remaining - 40n * R,
  // The final crank alone, a full refill later: the refill caps at one burst.
  Capped = Constants.Burst - Remaining

/**
 * Run `burst-drained` over `transactions`, one per block after the refill block, with `bucket` read last,
 * blocks the node has `traced`, and an envelope whose syndications released `syndicated` beside `yieldState`.
 */
async function runDrained(
  transactions,
  bucket,
  { traced = () => true, syndicated = Constants.Intake, yieldState = Yields["no yield"] } = {}
) {
  const ctx = {
      outputs: new OutputStore(),
      config: { dataPath: "/tmp/unused-unit-wallet" },
      wire: {
        getInfo: async () => ({ last_irreversible_block_num: RefillBlock + transactions.length + 2 }),
        getBlockTrace: async number =>
          traced(number)
            ? {
                number,
                status: "irreversible",
                transactions: [transactions[number - RefillBlock - 1]].filter(Boolean)
              }
            : null
      }
    },
    build = ClusterBuild.forContext(ctx)
  new SyndicationRateLimitScenario().plan(build)
  const step = steps(build).find(value => value.name === "burst-drained")
  Assert.ok(step)
  ctx.outputs.set(Constants.RefillBucket, bucketAt(0, 2))
  ctx.outputs.set(Constants.RefillReleased, RefillReleased)
  ctx.outputs.set(Constants.RefillBlock, RefillBlock)
  ctx.outputs.set(Constants.Epoch, 1)
  mock.method(WireSyndicationTool, "readBucket", async () => bucket)
  serveEnvelope(syndicated, yieldState)
  mock.method(SyndicationScenario, "readBalance", async (_ctx, account) =>
    account === Constants.UserA.account ? Constants.AmountA : Constants.AmountB)
  return step.runner(ctx, step.input, new AbortController().signal)
}

const Drained = {
  "the final crank alone": [[releasing(202, [Remaining])], bucketAt(Capped, 202)],
  // One crank's two item releases sum; the partial refill's own tick and another pair's release are not replayed.
  "earlier and other-pair releases": [
    [releasing(2, [Constants.Overflow]), releasing(150, [R], "LIQETH"), releasing(202, [Remaining - R, R])],
    bucketAt(Capped, 202)
  ],
  // The final crank 61 s after a mid-wait closeenv refills from that tick, not the partial refill's.
  "a closeenv mid-wait": [[MidWait, releasing(103, [AfterMidWait])], bucketAt(61n * R - AfterMidWait, 103)],
  // Hung: closeenvs drain the queue during the wait; the final crank's transaction releases nothing.
  "drained during the wait": [
    [MidWait, releasing(103, [AfterMidWait]), releasing(104, [])],
    bucketAt(61n * R - AfterMidWait, 103)
  ],
  // Hung: a closeenv drains the queue right before the final crank, which releases nothing.
  "drained right before the final crank": [
    [MidWait, releasing(102, [AfterMidWait]), releasing(103, [])],
    bucketAt(60n * R - AfterMidWait, 102)
  ]
}

for (const [name, [transactions, bucket]] of Object.entries(Drained))
  test(`each release since the partial refill matches its own transaction's tick: ${name}`, async () => {
    await runDrained(transactions, bucket)
  })

const Refused = {
  // Hung: the queue is drained, but no traced transaction made the release; the final crank released nothing.
  "no transaction made the drain": [
    [MidWait, releasing(103, [])],
    bucketAt(60n * R - AfterMidWait, 102),
    /the traced releases must complete the intake/
  ],
  // A refill error: the release exceeds the capacity refilled since the previous tick.
  "a release beyond the refill": [[releasing(52, [Remaining])], bucketAt(0, 52), /refilled capacity 500000000$/m],
  "a short release": [[releasing(202, [Remaining - 1n])], bucketAt(Capped + 1n, 202), /refilled capacity/],
  "a short refill": [[releasing(202, [Remaining])], bucketAt(Capped - 1n, 202), { actual: Capped - 1n, expected: Capped }],
  "an over-capacity level": [[releasing(202, [Remaining])], bucketAt(Capped + 1n, 202), { actual: Capped + 1n, expected: Capped }],
  "a later untraced tick": [[releasing(202, [Remaining])], bucketAt(Capped, 203), /last traced release's tick/],
  "a regressed tick": [[releasing(202, [Remaining])], bucketAt(Capped, 201), /last traced release's tick/]
}

for (const [name, [transactions, bucket, error]] of Object.entries(Refused))
  test(`burst-drained refuses ${name}`, async () => {
    await Assert.rejects(() => runDrained(transactions, bucket), error)
  })

test("burst-drained refuses a block the node has not traced", async () => {
  await Assert.rejects(
    () =>
      runDrained([releasing(202, [Remaining])], bucketAt(Capped, 202), {
        traced: number => number !== RefillBlock + 2
      }),
    /no trace of block 102/
  )
})

// The yield logs no `logrelease`, so the replay, seeded with the syndications' release, never sees it.
for (const [name, yieldState] of Object.entries(Yields)) {
  test(`burst-drained counts only the syndications' release: ${name}`, async () => {
    await runDrained([releasing(202, [Remaining])], bucketAt(Capped, 202), { yieldState })
  })
  for (const error of ReleaseErrors)
    test(`burst-drained refuses a release off by ${error}: ${name}`, async () => {
      await Assert.rejects(
        () =>
          runDrained([releasing(202, [Remaining])], bucketAt(Capped, 202), {
            syndicated: Constants.Intake + error,
            yieldState
          }),
        { actual: Constants.Intake + error, expected: Constants.Intake }
      )
    })
}

/** The partial refill's release `elapsed` seconds past the first tick: R per second, capped at a burst. */
function refillRelease(elapsed) {
  const available = Constants.Refill * BigInt(elapsed)
  return available < Constants.Burst ? available : Constants.Burst
}

/**
 * Run `refill-exact` `elapsed` seconds past the first tick, balances in arrival order, with an envelope
 * whose syndications released the burst and the refill off by `error`, beside `yieldState`.
 */
async function runRefill(elapsed, yieldState = Yields["no yield"], error = 0n) {
  const ctx = {
      outputs: new OutputStore(),
      config: { dataPath: "/tmp/unused-unit-wallet" },
      wire: { getInfo: async () => ({ head_block_num: RefillBlock }) }
    },
    build = ClusterBuild.forContext(ctx)
  new SyndicationRateLimitScenario().plan(build)
  const step = steps(build).find(value => value.name === "refill-exact")
  Assert.ok(step)
  const released = refillRelease(elapsed),
    toA = released < Constants.Overflow ? released : Constants.Overflow
  ctx.outputs.set(Constants.FirstBucket, { level: "0", last_refill: tickAt(5) })
  ctx.outputs.set(Constants.Epoch, 1)
  mock.method(SyndicationScenario, "readBalance", async (_ctx, account) =>
    account === Constants.UserA.account ? Constants.Burst + toA : released - toA)
  serveEnvelope(Constants.Burst + released + error, yieldState)
  mock.method(WireSyndicationTool, "readBucket", async () => ({ level: "0", last_refill: tickAt(5 + elapsed) }))
  await step.runner(ctx, step.input, new AbortController().signal)
  return ctx
}

// 40 s refills past A's overflow, so B receives the rest; 150 s saturates at one burst and still
// leaves work behind.
for (const elapsed of [0, 1, 40, 150])
  test(`partial refill releases exactly R per elapsed second, capped at a burst, in arrival order: ${elapsed}s`, async () => {
    // A crank in the first bucket tick's second refills nothing, which the step refuses as no refill at all.
    if (elapsed === 0) await Assert.rejects(runRefill(elapsed))
    else {
      const ctx = await runRefill(elapsed)
      Assert.equal(ctx.outputs.assert(Constants.RefillReleased), Constants.Burst + refillRelease(elapsed))
      Assert.ok(ctx.outputs.assert(Constants.RefillReleased) < Constants.Intake)
      Assert.equal(ctx.outputs.assert(Constants.RefillBlock), RefillBlock)
    }
  })

// The replay seeds from the recorded release, so it records the syndications' release alone.
const RefillElapsed = 40,
  RefillExpected = Constants.Burst + refillRelease(RefillElapsed)
for (const [name, yieldState] of Object.entries(Yields)) {
  test(`refill-exact counts and records only the syndications' release: ${name}`, async () => {
    const ctx = await runRefill(RefillElapsed, yieldState)
    Assert.equal(ctx.outputs.assert(Constants.RefillReleased), RefillExpected)
  })
  for (const error of ReleaseErrors)
    test(`refill-exact refuses a release off by ${error}: ${name}`, async () => {
      await Assert.rejects(runRefill(RefillElapsed, yieldState, error), {
        actual: RefillExpected + error,
        expected: RefillExpected
      })
    })
}
