const Assert = require("node:assert/strict")
const { test, afterEach, mock } = require("node:test")
const {
  ClusterBuild,
  OutputStore,
  ProtocolTiming,
  SyndicationScenario,
  WireSyndicationTool
} = require("@wireio/cluster-tool")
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
  mock.method(WireSyndicationTool, "readEnvelope", async () => ({
    released: String(syndicated + yieldState.released),
    yield_total: String(yieldState.total)
  }))
  mock.method(WireSyndicationTool, "readItems", async () => [PendingSyndication, ...yieldState.items])
}

const Synd = "sysio.synd",
  R = Constants.Refill,
  // The shared envelope showed nothing released at this block; each traced transaction lands in its own later block.
  IntakeBlock = 100,
  // The first burst emptied the bucket at this second.
  FirstTick = 5,
  // A chain head far past every tick, so no step waits for the head to pass one.
  HeadTick = 1_000

/** One `logrelease` receipt of `gross` to `recipient` from the scenario pair, or from `token`'s. */
function receipt(gross, recipient = Constants.UserA.account, token = SyndicationScenario.Token) {
  return {
    chain_code: SyndicationScenario.Chain,
    token_code: token,
    epoch_index: 1,
    gross: String(gross),
    net: String(gross),
    recipient
  }
}

/** A traced crank half a second past `seconds`, logging `receipts`. */
function releasing(seconds, receipts) {
  return {
    id: `crank-${seconds}`,
    block_time: `${tickAt(seconds)}.500`,
    actions: [
      { receiver: Synd, account: Synd, name: "crank", data: "", params: { limit: SyndicationScenario.CrankLimit } },
      ...receipts.map(value => ({
        receiver: Synd,
        account: Synd,
        name: Constants.ReleaseAction,
        data: "",
        params: { receipt: value }
      }))
    ]
  }
}

/** A traced crank half a second past `seconds`, releasing each gross to A. */
function releases(seconds, grosses) {
  return releasing(
    seconds,
    grosses.map(gross => receipt(gross))
  )
}

/** The first burst: one full burst to A at {@link FirstTick}. */
const Burst = releases(FirstTick, [Constants.Burst])

/**
 * A context whose irreversible chain holds `transactions`, each in its own block after {@link IntakeBlock}, with
 * {@link Burst} first. `traced` decides which blocks the node holds a trace of.
 */
function chainContext(transactions, traced = () => true) {
  const head = IntakeBlock + transactions.length + 2,
    blockOf = number =>
      [transactions[number - IntakeBlock - 1]].filter(Boolean).map(transaction => ({ ...transaction, block_num: number }))
  return {
    outputs: new OutputStore(),
    config: { dataPath: "/tmp/unused-unit-wallet" },
    wire: {
      getInfo: async () => ({
        head_block_num: head,
        last_irreversible_block_num: head,
        head_block_time: tickAt(HeadTick)
      }),
      getBlockTrace: async number =>
        traced(number) ? { number, status: "irreversible", transactions: blockOf(number) } : null
    }
  }
}

/** Run the scenario's step `name` in `ctx`. */
function runStep(ctx, name) {
  const build = ClusterBuild.forContext(ctx)
  new SyndicationRateLimitScenario().plan(build)
  const step = steps(build).find(value => value.name === name)
  Assert.ok(step)
  return step.runner(ctx, step.input, new AbortController().signal)
}

/** The envelope's cumulative release and both balances, in arrival order, once `released` has gone out. */
function stateOf(released) {
  const balanceA = released < Constants.AmountA ? released : Constants.AmountA
  return { released, balanceA, balanceB: released - balanceA }
}

/**
 * Serve the n-th bucket read `bucketAtRead(n)`, and `state` for every envelope and balance read: the envelope's
 * syndications released `state.released`, beside `yieldState`.
 */
function mockState(bucketAtRead, state, yieldState = Yields["no yield"]) {
  let read = 0
  mock.method(SyndicationScenario, "readBalance", async (_ctx, account) =>
    account === Constants.UserA.account ? state.balanceA : state.balanceB)
  serveEnvelope(state.released, yieldState)
  return mock.method(WireSyndicationTool, "readBucket", async () => bucketAtRead(read++))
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

test("the intake leaves every refill crank work it cannot release in one burst", () => {
  const afterFirstBurst = Constants.Intake - Constants.Burst
  // The refill crank releases at most one burst, so work always remains for the final crank.
  Assert.ok(afterFirstBurst > Constants.Burst)
  // It releases at least one second of refill, so a full bucket later drains the rest.
  Assert.ok(afterFirstBurst - Constants.Refill <= Constants.Burst)
})

test("both replay checks run under a ceiling above their budget, a single-hop read and two irreversibility waits", () => {
  const build = ClusterBuild.forContext(chainContext([]))
  new SyndicationRateLimitScenario().plan(build)
  ;["refill-exact", "burst-drained"].forEach(name =>
    Assert.equal(steps(build).find(value => value.name === name).options, Constants.ReplayVerifyOptions)
  )
  Assert.ok(
    Constants.ReplayBudgetMs >= ProtocolTiming.SingleHopBudgetMs + 2 * ProtocolTiming.IrreversibilityBaseMs
  )
  // The snapshot's own timeout fires first, so a snapshot no finalized release ever matches fails with its message.
  Assert.ok(Constants.ReplayVerifyOptions.timeoutMs > Constants.ReplayBudgetMs)
})

// --- shared-envelope: the block the first burst's trace scan starts after ---

/** Run `shared-envelope` over an envelope that has released `released`, at head block `head`. */
function runSharedEnvelope(released, head) {
  const ctx = {
    outputs: new OutputStore(),
    config: { dataPath: "/tmp/unused-unit-wallet" },
    wire: { getInfo: async () => ({ head_block_num: head }) }
  }
  ;[
    [Constants.Epoch, 1],
    [Constants.SecondEpoch, 1],
    [Constants.Request, 7],
    [Constants.SecondRequest, 7]
  ].forEach(([key, value]) => ctx.outputs.set(key, value))
  mock.method(SyndicationScenario, "readEnvelope", async () => ({
    synd_total: String(Constants.Intake),
    released: String(released)
  }))
  mock.method(WireSyndicationTool, "readItems", async () => [
    { pubkey: Constants.UserA.account, id: 1, kind: "SYNDICATION" },
    { pubkey: Constants.UserB.account, id: 2, kind: "SYNDICATION" }
  ])
  mock.method(SyndicationScenario, "publicKey", (_ctx, user) => user.account)
  return { ctx, run: () => runStep(ctx, "shared-envelope") }
}

test("shared-envelope records the head block read before the unreleased envelope", async () => {
  const { ctx, run } = runSharedEnvelope(0n, IntakeBlock)
  await run()
  Assert.equal(ctx.outputs.assert(Constants.IntakeBlock), IntakeBlock)
})

test("shared-envelope refuses an envelope that has already released", async () => {
  const { ctx, run } = runSharedEnvelope(1n, IntakeBlock)
  await Assert.rejects(run, { actual: 1n, expected: 0n })
  Assert.equal(ctx.outputs.get(Constants.IntakeBlock), null)
})

// --- first-burst-exact: the first release transaction alone ---

/** Run `first-burst-exact` over `transactions`. */
async function runFirstBurst(transactions, traced) {
  const ctx = chainContext(transactions, traced)
  ctx.outputs.set(Constants.IntakeBlock, IntakeBlock)
  await runStep(ctx, "first-burst-exact")
  return ctx.outputs.assert(Constants.FirstBurst)
}

const FirstBursts = {
  "the first crank alone": [Burst],
  // Hung: a closeenv releases one more second's refill right after the burst, before the step's reads.
  "a closeenv a second later": [Burst, releases(FirstTick + 1, [R])],
  // Another pair's release ticks another bucket, so it is not this pair's first release.
  "another pair's earlier release": [releasing(FirstTick - 1, [receipt(R, Constants.UserA.account, "LIQETH")]), Burst]
}

for (const [name, transactions] of Object.entries(FirstBursts))
  test(`first-burst-exact takes the first release transaction: ${name}`, async () => {
    const first = await runFirstBurst(transactions)
    Assert.equal(first.block, IntakeBlock + 1 + transactions.indexOf(Burst))
    Assert.equal(first.lastRefill, tickAt(FirstTick))
    Assert.deepEqual(first.receipts, [receipt(Constants.Burst)])
  })

const WrongFirstBursts = {
  "no release": [[], /the first crank must release/],
  "a short burst": [[releases(FirstTick, [Constants.Burst - 1n])], { actual: Constants.Burst - 1n, expected: Constants.Burst }],
  "a short burst topped up a second later": [
    [releases(FirstTick, [Constants.Burst - R]), releases(FirstTick + 1, [R])],
    { actual: Constants.Burst - R, expected: Constants.Burst }
  ],
  "a burst to B": [[releasing(FirstTick, [receipt(Constants.Burst, Constants.UserB.account)])], /credit A alone/],
  "a burst split across A and B": [
    [releasing(FirstTick, [receipt(Constants.Burst - R), receipt(R, Constants.UserB.account)])],
    /credit A alone/
  ]
}

for (const [name, [transactions, error]] of Object.entries(WrongFirstBursts))
  test(`first-burst-exact refuses ${name}`, async () => {
    await Assert.rejects(() => runFirstBurst(transactions), error)
  })

test("first-burst-exact refuses a block the node has not traced", async () => {
  await Assert.rejects(() => runFirstBurst([Burst], number => number !== IntakeBlock + 2), /no trace of block 102/)
})

// --- refill-exact: the replay from the first burst through the snapshot's tick ---

/**
 * Plan `refill-exact` over `transactions`, the n-th bucket read returning `bucketAtRead(n)` and the rest `state`
 * beside `yieldState`.
 */
function planRefill(transactions, bucketAtRead, state, yieldState) {
  const ctx = chainContext(transactions)
  ctx.outputs.set(Constants.Epoch, 1)
  ctx.outputs.set(Constants.FirstBurst, {
    block: IntakeBlock + 1,
    lastRefill: tickAt(FirstTick),
    receipts: [receipt(Constants.Burst)]
  })
  return { ctx, bucketReads: mockState(bucketAtRead, state, yieldState), run: () => runStep(ctx, "refill-exact") }
}

// 40 s refills past A's overflow, so B receives the rest; 150 s saturates at one burst.
for (const elapsed of [1, 40, 150])
  test(`one refill crank releases exactly R per elapsed second, capped at a burst, in arrival order: ${elapsed}s`, async () => {
    const available = R * BigInt(elapsed),
      released = available < Constants.Burst ? available : Constants.Burst,
      bucket = bucketAt(0, FirstTick + elapsed),
      { ctx, run, bucketReads } = planRefill(
        [Burst, releases(FirstTick + elapsed, [released])],
        () => bucket,
        stateOf(Constants.Burst + released)
      )
    await run()
    Assert.deepEqual(ctx.outputs.assert(Constants.RefillBucket), bucket)
    // An unchanged bucket takes the first snapshot.
    Assert.equal(bucketReads.mock.callCount(), 2)
  })

const Refills = {
  // Hung: a closeenv a second after the burst releases R; the refill crank then refills from that tick.
  "a closeenv a second after the burst": [
    [Burst, releases(FirstTick + 1, [R]), releases(FirstTick + 10, [9n * R])],
    bucketAt(0, FirstTick + 10),
    Constants.Burst + 10n * R
  ],
  // Hung: 55 s then 46 s more; each tick is capped on its own, so together they release 1.01 bursts.
  "two refills over a burst together": [
    [Burst, releases(FirstTick + 55, [55n * R]), releases(FirstTick + 101, [46n * R])],
    bucketAt(0, FirstTick + 101),
    Constants.Intake
  ],
  // A release after the snapshot's tick is not in the snapshot, so it is not replayed.
  "a release after the snapshot": [
    [Burst, releases(FirstTick + 10, [10n * R]), releases(FirstTick + 15, [5n * R])],
    bucketAt(0, FirstTick + 10),
    Constants.Burst + 10n * R
  ]
}

for (const [name, [transactions, bucket, released]] of Object.entries(Refills))
  test(`refill-exact replays every release since the first burst: ${name}`, async () => {
    const { run, bucketReads } = planRefill(transactions, () => bucket, stateOf(released))
    await run()
    // A finalized release made the snapshot's tick, so the first snapshot is the one checked.
    Assert.equal(bucketReads.mock.callCount(), 2)
  })

const WrongRefills = {
  // A crank in the first burst's second refills nothing.
  "no refill since the first burst": [[Burst], bucketAt(0, FirstTick), stateOf(Constants.Burst), /past the first burst/],
  "a release beyond the refill": [
    [Burst, releases(FirstTick + 10, [11n * R])],
    bucketAt(0, FirstTick + 10),
    stateOf(Constants.Burst + 11n * R),
    /refilled capacity 100000000$/m
  ],
  "a bucket level the replay did not leave": [
    [Burst, releases(FirstTick + 10, [10n * R])],
    bucketAt(1, FirstTick + 10),
    stateOf(Constants.Burst + 10n * R),
    { actual: 1n, expected: 0n }
  ],
  "an envelope release the replay did not make": [
    [Burst, releases(FirstTick + 10, [10n * R])],
    bucketAt(0, FirstTick + 10),
    { ...stateOf(Constants.Burst + 10n * R), released: Constants.Burst + 11n * R },
    { actual: Constants.Burst + 11n * R, expected: Constants.Burst + 10n * R }
  ],
  "a refill credited out of arrival order": [
    [Burst, releases(FirstTick + 10, [10n * R])],
    bucketAt(0, FirstTick + 10),
    { released: Constants.Burst + 10n * R, balanceA: Constants.Burst, balanceB: 10n * R },
    { actual: Constants.Burst, expected: Constants.Burst + 10n * R }
  ]
}

for (const [name, [transactions, bucket, state, error]] of Object.entries(WrongRefills))
  test(`refill-exact refuses ${name}`, async () => {
    const { run } = planRefill(transactions, () => bucket, state)
    await Assert.rejects(run, error)
  })

// The bucket is read at a 10 s refill; a closeenv's inline crank then releases one more second before the
// envelope and balances are read, which report the 11 s.
test("refill-exact reads again when a release lands between its bucket and envelope reads", async t => {
  const { ctx, run, bucketReads } = planRefill(
    [Burst, releases(FirstTick + 10, [10n * R]), releases(FirstTick + 11, [R])],
    read => bucketAt(0, FirstTick + (read === 0 ? 10 : 11)),
    stateOf(Constants.Burst + 11n * R)
  )
  await onMockClock(t, run)
  Assert.equal(bucketReads.mock.callCount(), 4)
  Assert.deepEqual(ctx.outputs.assert(Constants.RefillBucket), bucketAt(0, FirstTick + 11))
})

// The snapshot reflects the refill while the head still reads the first burst's block. On the mocked clock the
// chain head reaches a second past the refill's tick one poll in, and finality reaches that head one poll later;
// until then the node holds no trace past the first burst.
test("refill-exact reads the trace once every block of the snapshot's second is irreversible", async t => {
  const { ctx, run } = planRefill(
      [Burst, releases(FirstTick + 10, [10n * R])],
      () => bucketAt(0, FirstTick + 10),
      stateOf(Constants.Burst + 10n * R)
    ),
    { getInfo, getBlockTrace } = ctx.wire,
    lib = async () =>
      Date.now() < 2 * SyndicationScenario.PollMs ? IntakeBlock + 1 : (await getInfo()).last_irreversible_block_num
  ctx.wire.getInfo = async () => {
    const info = await getInfo(),
      headPast = Date.now() >= SyndicationScenario.PollMs
    return {
      head_block_num: headPast ? info.head_block_num : IntakeBlock + 1,
      head_block_time: tickAt(headPast ? HeadTick : FirstTick + 10),
      last_irreversible_block_num: await lib()
    }
  }
  ctx.wire.getBlockTrace = async number => (number > (await lib()) ? null : getBlockTrace(number))
  await onMockClock(t, run)
  Assert.deepEqual(ctx.outputs.assert(Constants.RefillBucket), bucketAt(0, FirstTick + 10))
})

test("refill-exact gives up when the bucket never holds still across its reads", async t => {
  const { run, bucketReads } = planRefill(
    [Burst],
    read => bucketAt(0, FirstTick + 10 + read),
    stateOf(Constants.Burst + 10n * R)
  )
  await Assert.rejects(
    onMockClock(t, run),
    /Timed out waiting for: the syndication bucket to hold still across one read of it, the envelope and both balances/
  )
  Assert.ok(bucketReads.mock.callCount() > 2)
})

// --- burst-drained: the replay from the first burst to the end of the intake ---

// The partial refill 25 s after the burst released A's overflow, leaving 76 s of refill queued.
const Refill = releases(FirstTick + 25, [Constants.Overflow]),
  Remaining = Constants.Intake - Constants.Burst - Constants.Overflow,
  // A closeenv's inline crank 40 s into the full-refill wait releases that refill.
  MidWait = releases(FirstTick + 65, [40n * R]),
  AfterMidWait = Remaining - 40n * R,
  // The final crank alone, a full refill later: the refill caps at one burst.
  Capped = Constants.Burst - Remaining

/**
/**
 * Plan `burst-drained` over `transactions` after the partial refill, the n-th bucket read returning
 * `bucketAtRead(n)`, blocks the node has `traced`, and the intake complete: an envelope whose syndications
 * released it off by `error`, beside `yieldState`.
 */
function planDrained(
  transactions,
  bucketAtRead,
  { traced = () => true, yieldState = Yields["no yield"], error = 0n } = {}
) {
  const ctx = chainContext([Burst, Refill, ...transactions], traced)
  ctx.outputs.set(Constants.Epoch, 1)
  ctx.outputs.set(Constants.FirstBurst, {
    block: IntakeBlock + 1,
    lastRefill: tickAt(FirstTick),
    receipts: [receipt(Constants.Burst)]
  })
  return {
    bucketReads: mockState(
      bucketAtRead,
      { ...stateOf(Constants.Intake), released: Constants.Intake + error },
      yieldState
    ),
    run: () => runStep(ctx, "burst-drained")
  }
}

/** Run `burst-drained` over `transactions` after the partial refill, with `bucket` read and `planDrained`'s options. */
function runDrained(transactions, bucket, options) {
  return planDrained(transactions, () => bucket, options).run()
}

const Drained = {
  "the final crank alone": [[releases(225, [Remaining])], bucketAt(Capped, 225)],
  // One crank's two item releases sum; another pair's release is not replayed.
  "two items and another pair's release": [
    [releasing(150, [receipt(R, Constants.UserA.account, "LIQETH")]), releases(225, [Remaining - R, R])],
    bucketAt(Capped, 225)
  ],
  // The final crank 61 s after a mid-wait closeenv refills from that tick, not the partial refill's.
  "a closeenv mid-wait": [[MidWait, releases(131, [AfterMidWait])], bucketAt(61n * R - AfterMidWait, 131)],
  // Hung: closeenvs drain the queue during the wait; the final crank's transaction releases nothing.
  "drained during the wait": [
    [MidWait, releases(131, [AfterMidWait]), releases(132, [])],
    bucketAt(61n * R - AfterMidWait, 131)
  ],
  // Hung: a closeenv drains the queue right before the final crank, which releases nothing.
  "drained right before the final crank": [
    [MidWait, releases(130, [AfterMidWait]), releases(131, [])],
    bucketAt(60n * R - AfterMidWait, 130)
  ]
}

for (const [name, [transactions, bucket]] of Object.entries(Drained))
  test(`each release since the first burst matches its own transaction's tick: ${name}`, async () => {
    const { run, bucketReads } = planDrained(transactions, () => bucket)
    await run()
    // A finalized release made the snapshot's tick, so the first snapshot is the one checked.
    Assert.equal(bucketReads.mock.callCount(), 2)
  })

const Refused = {
  // The mid-wait closeenv's release is consistent, but nothing released the rest of the intake.
  "a drain stopped short": [[MidWait], bucketAt(0, 70), /the traced releases must complete the intake/],
  // A refill error: the release exceeds the capacity refilled since the previous tick.
  "a release beyond the refill": [[releases(80, [Remaining])], bucketAt(0, 80), /refilled capacity 500000000$/m],
  "a short release": [[releases(225, [Remaining - 1n])], bucketAt(Capped + 1n, 225), /refilled capacity/],
  "a short refill": [[releases(225, [Remaining])], bucketAt(Capped - 1n, 225), { actual: Capped - 1n, expected: Capped }],
  "an over-capacity level": [[releases(225, [Remaining])], bucketAt(Capped + 1n, 225), { actual: Capped + 1n, expected: Capped }]
}

for (const [name, [transactions, bucket, error]] of Object.entries(Refused))
  test(`burst-drained refuses ${name}`, async () => {
    await Assert.rejects(() => runDrained(transactions, bucket), error)
  })

test("burst-drained refuses a block the node has not traced", async () => {
  await Assert.rejects(
    () => runDrained([releases(225, [Remaining])], bucketAt(Capped, 225), { traced: number => number !== IntakeBlock + 3 }),
    /no trace of block 103/
  )
})

// --- a yield beside the syndications: it releases with no `logrelease` and no bucket tick ---

// The replay sees only the traced syndication releases, so the snapshot compares the syndications' release.
for (const [name, yieldState] of Object.entries(Yields)) {
  test(`refill-exact compares only the syndications' release: ${name}`, async () => {
    const { run } = planRefill(
      [Burst, releases(FirstTick + 10, [10n * R])],
      () => bucketAt(0, FirstTick + 10),
      stateOf(Constants.Burst + 10n * R),
      yieldState
    )
    await run()
  })
  for (const error of ReleaseErrors)
    test(`refill-exact refuses a release off by ${error}: ${name}`, async () => {
      const released = Constants.Burst + 10n * R,
        { run } = planRefill(
          [Burst, releases(FirstTick + 10, [10n * R])],
          () => bucketAt(0, FirstTick + 10),
          { ...stateOf(released), released: released + error },
          yieldState
        )
      await Assert.rejects(run, { actual: released + error, expected: released })
    })
  test(`burst-drained compares only the syndications' release: ${name}`, async () => {
    await runDrained([releases(225, [Remaining])], bucketAt(Capped, 225), { yieldState })
  })
  for (const error of ReleaseErrors)
    test(`burst-drained refuses a release off by ${error}: ${name}`, async () => {
      await Assert.rejects(
        () => runDrained([releases(225, [Remaining])], bucketAt(Capped, 225), { yieldState, error }),
        { actual: Constants.Intake + error, expected: Constants.Intake }
      )
    })
}

// --- both replay checks: a snapshot of a pending block ---

// Hung: the manual refill finalized a second after the burst; both bucket reads showed a pending inline refill
// at the second after, which finalized at the third.
test("refill-exact reads the snapshot again when its pending release finalizes a second later", async t => {
  const { ctx, run, bucketReads } = planRefill(
    [Burst, releases(FirstTick + 1, [R]), releases(FirstTick + 3, [2n * R])],
    read => bucketAt(0, FirstTick + (read < 2 ? 2 : 3)),
    stateOf(Constants.Burst + 3n * R)
  )
  await onMockClock(t, run)
  Assert.equal(bucketReads.mock.callCount(), 4)
  Assert.deepEqual(ctx.outputs.assert(Constants.RefillBucket), bucketAt(0, FirstTick + 3))
})

// The same in the final crank's second: a release read pending at 130 finalized at 131.
test("burst-drained reads the snapshot again when its pending release finalizes a second later", async t => {
  const { run, bucketReads } = planDrained([MidWait, releases(131, [AfterMidWait])], read =>
    read < 2 ? bucketAt(60n * R - AfterMidWait, 130) : bucketAt(61n * R - AfterMidWait, 131)
  )
  await onMockClock(t, run)
  Assert.equal(bucketReads.mock.callCount(), 4)
})

/** Snapshots whose tick no finalized release made, on every read. */
const Unfinalized = {
  "refill-exact at a tick after the last release": () =>
    planRefill(
      [Burst, releases(FirstTick + 10, [10n * R])],
      () => bucketAt(0, FirstTick + 11),
      stateOf(Constants.Burst + 11n * R)
    ),
  // Hung: the queue is drained, but no traced transaction made the release; the final crank released nothing.
  "burst-drained after a drain no transaction made": () =>
    planDrained([MidWait, releases(131, [])], () => bucketAt(60n * R - AfterMidWait, 130)),
  "burst-drained at a tick after the last release": () =>
    planDrained([releases(225, [Remaining])], () => bucketAt(Capped, 226)),
  "burst-drained at a tick before the last release": () =>
    planDrained([releases(225, [Remaining])], () => bucketAt(Capped, 224))
}

for (const [name, plan] of Object.entries(Unfinalized))
  test(`${name} times out reading the snapshot again`, async t => {
    const { run, bucketReads } = plan()
    await Assert.rejects(
      onMockClock(t, run),
      /Timed out waiting for: a syndication bucket snapshot whose tick a finalized release made/
    )
    Assert.ok(bucketReads.mock.callCount() > 2)
  })
