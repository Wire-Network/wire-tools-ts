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

/** Run `burst-drained` over `transactions`, one per block after the refill block, with `bucket` read last. */
async function runDrained(transactions, bucket, traced = () => true) {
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
  mock.method(SyndicationScenario, "readEnvelope", async () => ({ released: String(Constants.Intake) }))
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
    () => runDrained([releasing(202, [Remaining])], bucketAt(Capped, 202), number => number !== RefillBlock + 2),
    /no trace of block 102/
  )
})

// The first burst emptied the bucket at this second.
const FirstTick = 5

/** The envelope's cumulative release and both balances, in arrival order, after `released` of refill. */
function refillState(released) {
  const toA = released < Constants.Overflow ? released : Constants.Overflow
  return { released: Constants.Burst + released, balanceA: Constants.Burst + toA, balanceB: released - toA }
}

/**
 * Plan `refill-exact` after the first burst: the n-th bucket read returns `bucketAtRead(n)`, every envelope and
 * balance read reports `state`, and each head read is one block past the previous.
 */
function planRefill(bucketAtRead, state) {
  let head = RefillBlock,
    read = 0
  const ctx = {
      outputs: new OutputStore(),
      config: { dataPath: "/tmp/unused-unit-wallet" },
      wire: { getInfo: async () => ({ head_block_num: head++ }) }
    },
    build = ClusterBuild.forContext(ctx)
  new SyndicationRateLimitScenario().plan(build)
  const step = steps(build).find(value => value.name === "refill-exact")
  Assert.ok(step)
  ctx.outputs.set(Constants.FirstBucket, bucketAt(0, FirstTick))
  ctx.outputs.set(Constants.Epoch, 1)
  mock.method(SyndicationScenario, "readBalance", async (_ctx, account) =>
    account === Constants.UserA.account ? state.balanceA : state.balanceB)
  mock.method(SyndicationScenario, "readEnvelope", async () => ({ released: String(state.released) }))
  return {
    ctx,
    bucketReads: mock.method(WireSyndicationTool, "readBucket", async () => bucketAtRead(read++)),
    run: () => step.runner(ctx, step.input, new AbortController().signal)
  }
}

/** Settle `run` on a mocked clock, advancing it one poll interval each time the step waits. */
async function onMockClock(t, run) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const pending = run()
  let settled = false
  pending.then(
    () => (settled = true),
    () => (settled = true)
  )
  while (!settled) {
    await new Promise(setImmediate)
    t.mock.timers.tick(SyndicationScenario.PollMs)
  }
  return pending
}

// 40 s refills past A's overflow, so B receives the rest; 150 s saturates at one burst and still
// leaves work behind.
for (const elapsed of [0, 1, 40, 150])
  test(`partial refill releases exactly R per elapsed second, capped at a burst, in arrival order: ${elapsed}s`, async () => {
    const available = Constants.Refill * BigInt(elapsed),
      released = available < Constants.Burst ? available : Constants.Burst,
      { ctx, run, bucketReads } = planRefill(() => bucketAt(0, FirstTick + elapsed), refillState(released))
    // A crank in the first bucket tick's second refills nothing, which the step refuses as no refill at all.
    if (elapsed === 0) await Assert.rejects(run)
    else {
      await run()
      Assert.equal(ctx.outputs.assert(Constants.RefillReleased), Constants.Burst + released)
      Assert.ok(ctx.outputs.assert(Constants.RefillReleased) < Constants.Intake)
      Assert.equal(ctx.outputs.assert(Constants.RefillBlock), RefillBlock)
    }
    // An unchanged bucket takes the first snapshot.
    Assert.equal(bucketReads.mock.callCount(), 2)
  })

// The bucket is read at a 10 s refill; a closeenv's inline crank then releases one more second before the
// envelope and balances are read, which report the 11 s.
test("refill-exact reads again when a release lands between its bucket and envelope reads", async t => {
  const { ctx, run, bucketReads } = planRefill(
    read => bucketAt(0, FirstTick + (read === 0 ? 10 : 11)),
    refillState(11n * R)
  )
  await onMockClock(t, run)
  Assert.equal(bucketReads.mock.callCount(), 4)
  Assert.equal(ctx.outputs.assert(Constants.RefillReleased), Constants.Burst + 11n * R)
  Assert.deepEqual(ctx.outputs.assert(Constants.RefillBucket), bucketAt(0, FirstTick + 11))
  // The head read before the taken snapshot's bucket read, where the final check's trace scan starts.
  Assert.equal(ctx.outputs.assert(Constants.RefillBlock), RefillBlock + 1)
})

test("refill-exact refuses a release beyond the refill its unchanged bucket shows", async () => {
  const { run, bucketReads } = planRefill(() => bucketAt(0, FirstTick + 10), refillState(11n * R))
  await Assert.rejects(run, { actual: Constants.Burst + 11n * R, expected: Constants.Burst + 10n * R })
  Assert.equal(bucketReads.mock.callCount(), 2)
})

test("refill-exact gives up when the bucket never holds still across its reads", async t => {
  const { run, bucketReads } = planRefill(read => bucketAt(0, FirstTick + 10 + read), refillState(10n * R))
  await Assert.rejects(
    onMockClock(t, run),
    /Timed out waiting for: the syndication bucket to hold still across one read of it, the envelope and both balances/
  )
  Assert.ok(bucketReads.mock.callCount() > 2)
})
