const Assert = require("node:assert/strict")
const { test, afterEach, mock } = require("node:test")
const { SlugName, SysioContracts } = require("@wireio/sdk-core")
const { ClusterBuild, OutputStore, Steps, SyndicationScenario, WireSyndicationTool } = require("@wireio/cluster-tool")
const StepTools = require("@wireio/cluster-tool/lib/cjs/orchestration/StepTools.js")
const { SyndicationRateLimitScenario, waitDecidedAndIdle } = require("../lib/SyndicationRateLimitScenario.js")
const { SyndicationRateLimitScenarioConstants: Constants } = require("../lib/SyndicationRateLimitScenarioConstants.js")

const { SysioSyndItemKind } = SysioContracts

afterEach(() => mock.restoreAll())

/** A zero `time_point`: no traffic. */
const NoTraffic = "1970-01-01T00:00:00.000"

/** A context whose syndication chain runs 60 s minimum epochs. */
const context = { config: { outpostEpochDurationSec: { [SyndicationScenario.Chain]: 60 } } }

/** The syndication chain's `epochstate` at `index`, idle unless `dueAt` is set. */
function epochStates(index, dueAt = NoTraffic) {
  return {
    [SyndicationScenario.Chain]: {
      chain_code: SlugName.from(SyndicationScenario.Chain),
      current_epoch_index: index,
      due_at: dueAt,
      is_paused: false
    }
  }
}

/** The syndication chain's `outpcons` row, decided through `epochIndex`. */
function consensus(epochIndex) {
  return { [SyndicationScenario.Chain]: { epoch_index: epochIndex } }
}

/** Serve one (epochstate, outpcons) pair per read, the last repeating. */
function serveReads(...reads) {
  const next = () => (reads.length > 1 ? reads.shift() : reads[0])
  let current = null
  const states = mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => {
    current = next()
    return current.states
  })
  mock.method(Steps.contracts.sysio.msgch, "readOutpostConsensus", async () => current.consensus)
  return states
}

test("waits through a fresh, undecided epoch and a chain with traffic until it is decided and idle, adding no traffic", async () => {
  const reads = serveReads(
    // Just advanced: the outpost has not answered the new envelope yet.
    { states: epochStates(8), consensus: consensus(7) },
    // Decided, but traffic is pending: another advance is coming.
    { states: epochStates(8, "2026-11-25T00:01:00.000"), consensus: consensus(8) },
    { states: epochStates(9), consensus: consensus(9) }
  )
  const push = mock.method(Steps.contracts.sysio.epoch, "runNotetraffic", async () => undefined)
  mock.method(StepTools, "pollUntil", async (_label, predicate) => {
    while (!(await predicate()));
  })
  await waitDecidedAndIdle(context, new AbortController().signal)
  Assert.equal(reads.mock.callCount(), 3)
  Assert.equal(push.mock.callCount(), 0)
})

test("times out naming the wait when the chain never settles decided and idle", async () => {
  serveReads({ states: epochStates(8), consensus: consensus(7) })
  mock.method(StepTools, "pollUntil", async (label, predicate) => {
    Assert.ok(await predicate(), `Timed out waiting for: ${label}`)
  })
  await Assert.rejects(
    waitDecidedAndIdle(context, new AbortController().signal),
    new RegExp(`Timed out waiting for: the ${SyndicationScenario.Chain} epoch is decided and the chain idle`)
  )
})

test("an aborted wait reads nothing", async () => {
  const reads = serveReads({ states: epochStates(9), consensus: consensus(9) })
  await Assert.rejects(waitDecidedAndIdle(context, AbortSignal.abort()))
  Assert.equal(reads.mock.callCount(), 0)
})

/** Every Step of a planned build, depth first. */
function steps(node) {
  return node.steps ? [...node.steps] : node.children.flatMap(steps)
}

/** One `sysio.synd::items` row of the shared envelope. */
function item(id, kind, pubkey, amount) {
  return { id: String(id), kind, pubkey, amount: String(amount), remaining: String(amount) }
}

/** The head block `shared-envelope` reads before the unreleased envelope. */
const IntakeBlock = 100

/** A's and B's syndications in arrival order, as the chain may spell the kind (number or name). */
const SyndicationA = item(3, SysioSyndItemKind.SYNDICATION, "key-a", Constants.AmountA),
  SyndicationB = item(5, "SYNDICATION", "key-b", Constants.AmountB),
  // The 1-lamport LIQ_YIELD the relay's paced crank can put into the still-open envelope.
  Yield = item(4, "YIELD", "key-pool", 1n)

/** Run the `shared-envelope` verify against `items` in an unreleased envelope syndicating `syndicated`. */
async function runSharedEnvelope(items, syndicated = Constants.Intake) {
  const ctx = {
      outputs: new OutputStore(),
      config: { dataPath: "/tmp/unused-unit-wallet" },
      wire: { getInfo: async () => ({ head_block_num: IntakeBlock }) }
    },
    build = ClusterBuild.forContext(ctx)
  new SyndicationRateLimitScenario().plan(build)
  const step = steps(build).find(value => value.name === "shared-envelope")
  Assert.ok(step)
  ctx.outputs.set(Constants.Epoch, 7)
  ctx.outputs.set(Constants.SecondEpoch, 7)
  ctx.outputs.set(Constants.Request, 11)
  ctx.outputs.set(Constants.SecondRequest, 11)
  // Nothing releases before the envelope is bonded, so a held yield leaves `released` at zero too.
  mock.method(SyndicationScenario, "readEnvelope", async () => ({
    synd_total: String(syndicated),
    yield_total: String(items.filter(row => row === Yield).length),
    released: "0"
  }))
  mock.method(WireSyndicationTool, "readItems", async () => items)
  mock.method(SyndicationScenario, "publicKey", (_ctx, user) =>
    user.account === Constants.UserA.account ? "key-a" : "key-b")
  await step.runner(ctx, step.input, new AbortController().signal)
  return ctx
}

test("the shared envelope holds A's and B's syndications in arrival order", async () => {
  await runSharedEnvelope([SyndicationA, SyndicationB])
})

for (const [label, items] of [
  ["before both", [Yield, SyndicationA, SyndicationB]],
  ["between them", [SyndicationA, Yield, SyndicationB]],
  ["after both", [SyndicationA, SyndicationB, Yield]]
])
  test(`a 1-lamport yield item ${label} is not counted among the syndications`, async () => {
    const ctx = await runSharedEnvelope(items)
    // The first burst's trace scan still starts after the block the unreleased envelope was read at.
    Assert.equal(ctx.outputs.assert(Constants.IntakeBlock), IntakeBlock)
  })

test("refuses a third syndication item, even beside a yield item", async () => {
  await Assert.rejects(
    runSharedEnvelope([SyndicationA, Yield, SyndicationB, item(6, SysioSyndItemKind.SYNDICATION, "key-c", 1n)]),
    /3 !== 2/
  )
})

test("refuses a yield item in place of a syndication", async () => {
  await Assert.rejects(runSharedEnvelope([SyndicationA, Yield]), /1 !== 2/)
})

test("refuses syndications out of arrival order", async () => {
  await Assert.rejects(runSharedEnvelope([SyndicationB, Yield, SyndicationA]), /'key-b' !== 'key-a'/)
})

test("refuses an envelope whose syndicated total is not the intake", async () => {
  await Assert.rejects(
    runSharedEnvelope([SyndicationA, Yield, SyndicationB], Constants.Intake + 1n),
    { actual: Constants.Intake + 1n, expected: Constants.Intake }
  )
})
