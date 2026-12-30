const Assert = require("node:assert/strict")
const { test } = require("node:test")

const { SysioContracts } = require("@wireio/sdk-core")
const { ClusterBuild, NodeOwnerTier, OutputStore } = require("@wireio/cluster-tool")

const { AccountCreationFreezeScenario } = require("../lib/AccountCreationFreezeScenario.js")
const {
  AccountCreationFreezeScenarioConstants: Constants
} = require("../lib/AccountCreationFreezeScenarioConstants.js")

const { SysioContractName } = SysioContracts

const createKind = "AccountSteps.CreateKeyedInput",
  forceregKind = "RoaContractSteps.ForceregInput",
  setacctrateKind = "RoaContractSteps.SetacctrateInput",
  newuserKind = "RoaContractSteps.NewuserInput",
  newnameduserKind = "RoaContractSteps.NewnameduserInput",
  pullacctKind = "AndonContractSteps.PullacctInput",
  clearacctKind = "AndonContractSteps.ClearacctInput",
  frozenMessage =
    "assertion failure with message: the account-creation andon cord is pulled: account creation is frozen"

function planPhases() {
  const build = ClusterBuild.forContext({ outputs: new OutputStore() })
  new AccountCreationFreezeScenario().plan(build)
  return build.children
}

function stepsOf(phases) {
  return phases.flatMap(phase => phase.steps)
}

function kindsOf(phase) {
  return phase.steps.map(step => step.input?.kind ?? null)
}

function sponsor(nonce, username) {
  return { nonce, username }
}

function rateWindow(count, clearsSeen = 0) {
  return {
    bucket_sec: Constants.WindowSec / 60,
    head_bucket: 0,
    clears_seen: clearsSeen,
    counts: [count]
  }
}

/**
 * A context whose WIRE client answers every read the scenario makes from
 * `state`; `invokeTransaction` records each payload and throws
 * `state.refuseWith` when set.
 */
function createContext(state = {}) {
  const singleton = row => (row ? [row] : []),
    rows = {
      acctcord: singleton(state.acctcord),
      cord: singleton(state.cord),
      acctratecfg: singleton(state.acctratecfg),
      acctrate: singleton(state.acctrate),
      roastate: [{ network_gen: 1 }]
    },
    sponsors = state.sponsors ?? {},
    nodeowners = state.nodeowners ?? [],
    accounts = new Set(state.accounts ?? []),
    invoked = [],
    query = table => ({ query: async () => ({ rows: rows[table] }) }),
    contracts = {
      [SysioContractName.andon]: {
        tables: { acctcord: query("acctcord"), cord: query("cord") }
      },
      [SysioContractName.roa]: {
        actions: { newuser: { prepare: (data, options) => ({ data, options }) } },
        tables: {
          acctratecfg: query("acctratecfg"),
          acctrate: query("acctrate"),
          roastate: query("roastate"),
          sponsors: { queryAll: async ({ scope }) => sponsors[scope] ?? [] },
          nodeowners: { queryAll: async () => nodeowners }
        }
      }
    },
    outputs = new OutputStore()
  if (state.baselineClears != null) outputs.set(Constants.BaselineClearsKey, state.baselineClears)
  return {
    invoked,
    outputs,
    wire: {
      getSysioContract: name => contracts[name],
      invokeTransaction: async payload => {
        invoked.push(payload)
        if (state.refuseWith) throw new Error(state.refuseWith)
      },
      api: {
        v1: {
          chain: {
            get_account: async account => {
              if (!accounts.has(account)) throw new Error(`unknown key: ${account}`)
              return { account_name: account }
            }
          }
        }
      }
    }
  }
}

const tripSponsors = {
    [Constants.OwnerA]: [
      sponsor(Constants.FirstNonce, `${Constants.OwnerA}.first`),
      sponsor(Constants.TripNonce, `${Constants.OwnerA}.trip`)
    ],
    [Constants.OwnerB]: [sponsor(Constants.SecondNonce, `${Constants.OwnerB}.second`)]
  },
  tripAccounts = [
    `${Constants.OwnerA}.first`,
    `${Constants.OwnerA}.trip`,
    `${Constants.OwnerB}.second`
  ]

// ── plan shape ──────────────────────────────────────────────────────────

test("plan builds the two owners, then the scenario phases in order", () => {
  Assert.deepEqual(
    planPhases().map(phase => phase.name),
    [
      `Owner-${Constants.OwnerA}`,
      `Owner-${Constants.OwnerB}`,
      "AccountRate",
      "AutomaticTrip",
      "Refusal",
      "ExemptPath",
      "PanicClear",
      "WindowRestart",
      "ManualPull"
    ]
  )
})

test("each phase is one write per step, with verify steps carrying the assertions", () => {
  const byName = new Map(planPhases().map(phase => [phase.name, phase]))
  for (const owner of [Constants.OwnerA, Constants.OwnerB])
    Assert.deepEqual(kindsOf(byName.get(`Owner-${owner}`)), [createKind, forceregKind, null])
  Assert.deepEqual(kindsOf(byName.get("AccountRate")), [null, setacctrateKind, null])
  Assert.deepEqual(kindsOf(byName.get("AutomaticTrip")), [
    newuserKind,
    newuserKind,
    null,
    newuserKind,
    null,
    null
  ])
  Assert.deepEqual(kindsOf(byName.get("Refusal")), [null])
  Assert.deepEqual(kindsOf(byName.get("ExemptPath")), [newnameduserKind, null])
  Assert.deepEqual(kindsOf(byName.get("PanicClear")), [clearacctKind, null])
  Assert.deepEqual(kindsOf(byName.get("WindowRestart")), [newuserKind, null])
  Assert.deepEqual(kindsOf(byName.get("ManualPull")), [
    pullacctKind,
    null,
    null,
    clearacctKind,
    null
  ])
})

test("step names are unique across the scenario", () => {
  const names = stepsOf(planPhases()).map(step => step.name)
  Assert.equal(new Set(names).size, names.length)
})

test("owners are created under the dev key and force-registered at tier 1", () => {
  const phases = planPhases()
  for (const owner of [Constants.OwnerA, Constants.OwnerB]) {
    const [create, forcereg] = phases.find(phase => phase.name === `Owner-${owner}`).steps
    Assert.equal(create.input.account, owner)
    Assert.equal(create.input.publicKey, Constants.DEV_K1_PUBLIC_KEY)
    Assert.deepEqual(forcereg.input.data, { owner, tier: NodeOwnerTier.T1 })
  }
})

test("governance sets the trip rate to the threshold and a whole-minute window", () => {
  const step = stepsOf(planPhases()).find(step => step.input?.kind === setacctrateKind)
  Assert.deepEqual(step.input.data, { threshold: 3, window_sec: 7_200 })
  Assert.equal(Constants.WindowSec % 60, 0)
  Assert.equal(Constants.BelowThreshold, Constants.Threshold - 1)
})

test("the trip spends exactly the threshold's newuser calls, every nonce unique per creator", () => {
  const phases = planPhases(),
    tripCalls = phases
      .find(phase => phase.name === "AutomaticTrip")
      .steps.filter(step => step.input?.kind === newuserKind)
  Assert.equal(tripCalls.length, Constants.Threshold)
  Assert.deepEqual(
    tripCalls.map(step => step.input.data.creator),
    [Constants.OwnerA, Constants.OwnerB, Constants.OwnerA]
  )
  const spent = [
    ...stepsOf(phases)
      .filter(step => step.input?.kind === newuserKind)
      .map(step => step.input.data),
    AccountCreationFreezeScenario.newuserData(Constants.OwnerB, Constants.RefusedAfterTripNonce),
    AccountCreationFreezeScenario.newuserData(Constants.OwnerA, Constants.RefusedAfterPullNonce)
  ].map(({ creator, nonce }) => `${creator}/${nonce}`)
  Assert.equal(new Set(spent).size, spent.length)
})

test("governance newnameduser names the exempt account at tier 2 under the dev key", () => {
  const step = stepsOf(planPhases()).find(step => step.input?.kind === newnameduserKind)
  Assert.deepEqual(step.input.data, {
    account: Constants.ExemptAccount,
    pubkey: Constants.DEV_K1_PUBLIC_KEY,
    tier: NodeOwnerTier.T2
  })
})

test("a delegate of sysio.andon@clear clears twice and pulls once, with the scenario's notes", () => {
  const steps = stepsOf(planPhases())
  Assert.deepEqual(
    steps.filter(step => step.input?.kind === clearacctKind).map(step => step.input.data),
    [{ note: Constants.FirstClearNote }, { note: Constants.SecondClearNote }]
  )
  Assert.deepEqual(
    steps.filter(step => step.input?.kind === pullacctKind).map(step => step.input.data),
    [{ reason: Constants.ManualPullReason }]
  )
})

test("defaults declare the cluster shape and opt into no mock data", () => {
  Assert.deepEqual(new AccountCreationFreezeScenario().defaults, {
    epochDurationSec: Constants.EpochDurationSec,
    producerCount: Constants.ProducerCount,
    batchOperatorCount: Constants.BatchOperatorCount,
    underwriterCount: Constants.UnderwriterCount
  })
})

test("a planned verify step runs its assertion against the context", async () => {
  const step = stepsOf(planPhases()).find(step => step.name === "account-rate-configured"),
    signal = new AbortController().signal
  await step.runner(createContext({ acctratecfg: { threshold: 3, window_sec: 7200 } }), step.input, signal)
  await Assert.rejects(step.runner(createContext(), step.input, signal), /must be set/)
})

// ── pure helpers ────────────────────────────────────────────────────────

test("newuserData carries the creator, the nonce and the dev key", () => {
  Assert.deepEqual(AccountCreationFreezeScenario.newuserData("acfa", "n1"), {
    creator: "acfa",
    nonce: "n1",
    pubkey: Constants.DEV_K1_PUBLIC_KEY
  })
})

test("tripReason spells the contract's pull reason", () => {
  Assert.equal(
    AccountCreationFreezeScenario.tripReason(3, 7200, 3),
    "account creation rate reached 3 newuser accounts in 7200 s (threshold 3)"
  )
})

test("clearsOf reads the clear count and treats an absent row as never cleared", () => {
  Assert.equal(AccountCreationFreezeScenario.clearsOf(undefined), 0)
  Assert.equal(AccountCreationFreezeScenario.clearsOf({ clears: "4" }), 4)
  Assert.equal(AccountCreationFreezeScenario.clearsOf({ clears: 2 }), 2)
})

test("createdInWindow sums the buckets and treats an absent row as empty", () => {
  Assert.equal(AccountCreationFreezeScenario.createdInWindow(undefined), 0)
  Assert.equal(AccountCreationFreezeScenario.createdInWindow({ counts: [1, "2", 0] }), 3)
})

// ── reads ───────────────────────────────────────────────────────────────

test("singleton reads return the first row, or nothing when the table is empty", async () => {
  const cord = { pulled: true, reason: "r", clears: 1 },
    config = { threshold: 3, window_sec: 7200 },
    ctx = createContext({ acctcord: cord, acctratecfg: config, acctrate: rateWindow(2) }),
    empty = createContext()
  Assert.equal(await AccountCreationFreezeScenario.readAccountCord(ctx), cord)
  Assert.deepEqual(await AccountCreationFreezeScenario.readAccountRateConfig(ctx), config)
  Assert.deepEqual(await AccountCreationFreezeScenario.readAccountRateWindow(ctx), rateWindow(2))
  Assert.equal(await AccountCreationFreezeScenario.readAccountCord(empty), undefined)
  Assert.equal(await AccountCreationFreezeScenario.readAccountRateConfig(empty), undefined)
  Assert.equal(await AccountCreationFreezeScenario.readAccountRateWindow(empty), undefined)
})

test("readSponsor finds the creator's row by nonce", async () => {
  const ctx = createContext({ sponsors: tripSponsors })
  Assert.deepEqual(
    await AccountCreationFreezeScenario.readSponsor(ctx, Constants.OwnerA, Constants.TripNonce),
    sponsor(Constants.TripNonce, `${Constants.OwnerA}.trip`)
  )
  Assert.equal(
    await AccountCreationFreezeScenario.readSponsor(ctx, Constants.OwnerB, Constants.TripNonce),
    undefined
  )
})

// ── assertions and verify steps ─────────────────────────────────────────

test("assertAccountExists passes for an existing account and fails otherwise", async () => {
  const ctx = createContext({ accounts: ["acfa.x"] })
  await AccountCreationFreezeScenario.assertAccountExists(ctx, "acfa.x")
  await Assert.rejects(AccountCreationFreezeScenario.assertAccountExists(ctx, "acfb.x"), /unknown key/)
})

test("assertTierOneOwner requires a tier-1 nodeowners row", async () => {
  const ctx = createContext({
    nodeowners: [
      { owner: Constants.OwnerA, tier: NodeOwnerTier.T1 },
      { owner: Constants.OwnerB, tier: NodeOwnerTier.T2 }
    ]
  })
  await AccountCreationFreezeScenario.assertTierOneOwner(ctx, Constants.OwnerA)
  await Assert.rejects(AccountCreationFreezeScenario.assertTierOneOwner(ctx, Constants.OwnerB), /tier 1/)
  await Assert.rejects(
    AccountCreationFreezeScenario.assertTierOneOwner(ctx, "acfc"),
    /missing nodeowners row/
  )
})

test("assertSponsoredAccount requires the row, the creator prefix and the account", async () => {
  const ctx = createContext({
    sponsors: {
      [Constants.OwnerA]: [sponsor("good", `${Constants.OwnerA}.x`), sponsor("bad", "other.x")]
    },
    accounts: [`${Constants.OwnerA}.x`, "other.x"]
  })
  await AccountCreationFreezeScenario.assertSponsoredAccount(ctx, Constants.OwnerA, "good")
  await Assert.rejects(
    AccountCreationFreezeScenario.assertSponsoredAccount(ctx, Constants.OwnerA, "bad"),
    /must be named under/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.assertSponsoredAccount(ctx, Constants.OwnerA, "none"),
    /missing sponsors row/
  )
})

test("recordBaselineClears stores the clear count, and refuses a pulled cord", async () => {
  const ctx = createContext({ acctcord: { pulled: false, reason: "", clears: 5 } }),
    absent = createContext()
  await AccountCreationFreezeScenario.recordBaselineClears(ctx)
  Assert.equal(ctx.outputs.assert(Constants.BaselineClearsKey), 5)
  await AccountCreationFreezeScenario.recordBaselineClears(absent)
  Assert.equal(absent.outputs.assert(Constants.BaselineClearsKey), 0)
  await Assert.rejects(
    AccountCreationFreezeScenario.recordBaselineClears(
      createContext({ acctcord: { pulled: true, reason: "x", clears: 0 } })
    ),
    /must be clear before the scenario/
  )
})

test("verifyRateConfigured checks the threshold and the window", async () => {
  await AccountCreationFreezeScenario.verifyRateConfigured(
    createContext({ acctratecfg: { threshold: 3, window_sec: 7200 } })
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyRateConfigured(
      createContext({ acctratecfg: { threshold: 3, window_sec: 3600 } })
    ),
    /window_sec/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyRateConfigured(
      createContext({ acctratecfg: { threshold: 4, window_sec: 7200 } })
    ),
    /threshold/
  )
  await Assert.rejects(AccountCreationFreezeScenario.verifyRateConfigured(createContext()), /must be set/)
})

test("verifyBelowThreshold requires two counted accounts and a clear cord", async () => {
  await AccountCreationFreezeScenario.verifyBelowThreshold(createContext({ acctrate: rateWindow(2) }))
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyBelowThreshold(createContext({ acctrate: rateWindow(1) })),
    /count 2 accounts/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyBelowThreshold(
      createContext({ acctrate: rateWindow(2), acctcord: { pulled: true, reason: "", clears: 0 } })
    ),
    /stay clear/
  )
})

test("verifyTripAccountsCreated requires all three sponsorships", async () => {
  await AccountCreationFreezeScenario.verifyTripAccountsCreated(
    createContext({ sponsors: tripSponsors, accounts: tripAccounts })
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyTripAccountsCreated(
      createContext({ sponsors: { ...tripSponsors, [Constants.OwnerB]: [] }, accounts: tripAccounts })
    ),
    /missing sponsors row for acfb/
  )
})

test("assertCustodyCordClear fails when the custody cord is pulled", async () => {
  await AccountCreationFreezeScenario.assertCustodyCordClear(createContext())
  await Assert.rejects(
    AccountCreationFreezeScenario.assertCustodyCordClear(createContext({ cord: { pulled: true } })),
    /custody cord/
  )
})

test("verifyAutomaticTrip checks the pull, the reason, the unchanged clears and the custody cord", async () => {
  const pulled = {
    pulled: true,
    reason: AccountCreationFreezeScenario.tripReason(3, 7200, 3),
    clears: 1
  }
  await AccountCreationFreezeScenario.verifyAutomaticTrip(
    createContext({ acctcord: pulled, baselineClears: 1 })
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyAutomaticTrip(
      createContext({ acctcord: { ...pulled, reason: "other" }, baselineClears: 1 })
    ),
    /pull reason/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyAutomaticTrip(createContext({ acctcord: pulled, baselineClears: 0 })),
    /must not change the clear count/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyAutomaticTrip(
      createContext({ acctcord: pulled, baselineClears: 1, cord: { pulled: true } })
    ),
    /custody cord/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyAutomaticTrip(createContext({ baselineClears: 0 })),
    /must be pulled/
  )
})

test("assertNewuserRefused sends newuser under the creator's payer and active permissions", async () => {
  const ctx = createContext({ refuseWith: frozenMessage })
  await AccountCreationFreezeScenario.assertNewuserRefused(ctx, Constants.OwnerB, "frozen1")
  Assert.equal(ctx.invoked.length, 1)
  const [{ data, options }] = ctx.invoked
  Assert.deepEqual(data, AccountCreationFreezeScenario.newuserData(Constants.OwnerB, "frozen1"))
  Assert.deepEqual(options.authorization, [
    { actor: Constants.OwnerB, permission: "sysio.payer" },
    { actor: Constants.OwnerB, permission: "active" }
  ])
})

test("assertNewuserRefused fails when newuser succeeds, fails for another reason, or wrote a row", async () => {
  await Assert.rejects(
    AccountCreationFreezeScenario.assertNewuserRefused(createContext(), Constants.OwnerB, "frozen1")
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.assertNewuserRefused(
      createContext({ refuseWith: "creator is not a tier-1 node owner" }),
      Constants.OwnerB,
      "frozen1"
    ),
    /not a tier-1/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.assertNewuserRefused(
      createContext({
        refuseWith: frozenMessage,
        sponsors: { [Constants.OwnerB]: [sponsor("frozen1", `${Constants.OwnerB}.x`)] }
      }),
      Constants.OwnerB,
      "frozen1"
    ),
    /must write no sponsors row/
  )
})

test("verifyExemptAccount requires the account, the pulled cord and an unchanged count", async () => {
  const pulled = { pulled: true, reason: "r", clears: 0 },
    accounts = [Constants.ExemptAccount]
  await AccountCreationFreezeScenario.verifyExemptAccount(
    createContext({ acctcord: pulled, acctrate: rateWindow(3), accounts })
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyExemptAccount(
      createContext({ acctcord: pulled, acctrate: rateWindow(4), accounts })
    ),
    /must not count/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyExemptAccount(createContext({ acctrate: rateWindow(3), accounts })),
    /must not clear the cord/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyExemptAccount(
      createContext({ acctcord: pulled, acctrate: rateWindow(3) })
    ),
    /unknown key/
  )
})

test("verifyCleared checks the clear, the count above the baseline and the note", async () => {
  const cleared = { pulled: false, reason: Constants.FirstClearNote, clears: 3 },
    ctx = () => createContext({ acctcord: cleared, baselineClears: 2 })
  await AccountCreationFreezeScenario.verifyCleared(ctx(), 1, Constants.FirstClearNote)
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyCleared(ctx(), 2, Constants.FirstClearNote),
    /clear count/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyCleared(ctx(), 1, Constants.SecondClearNote),
    /clear note/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyCleared(
      createContext({ acctcord: { ...cleared, pulled: true }, baselineClears: 2 }),
      1,
      Constants.FirstClearNote
    ),
    /must be clear/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyCleared(
      createContext({ baselineClears: 2 }),
      1,
      Constants.FirstClearNote
    ),
    /must be clear/
  )
})

test("verifyWindowRestarted requires the sponsorship, a window started at the clear, and one account", async () => {
  const restart = {
    sponsors: { [Constants.OwnerB]: [sponsor(Constants.RestartNonce, `${Constants.OwnerB}.restart`)] },
    accounts: [`${Constants.OwnerB}.restart`],
    acctcord: { pulled: false, reason: Constants.FirstClearNote, clears: 1 },
    baselineClears: 0
  }
  await AccountCreationFreezeScenario.verifyWindowRestarted(
    createContext({ ...restart, acctrate: rateWindow(1, 1) })
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyWindowRestarted(
      createContext({ ...restart, acctrate: rateWindow(1, 0) })
    ),
    /start at the clear/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyWindowRestarted(
      createContext({ ...restart, acctrate: rateWindow(4, 1) })
    ),
    /count 1 account/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyWindowRestarted(
      createContext({
        ...restart,
        acctrate: rateWindow(1, 1),
        acctcord: { ...restart.acctcord, pulled: true }
      })
    ),
    /must not pull the cord/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyWindowRestarted(
      createContext({ ...restart, sponsors: {}, acctrate: rateWindow(1, 1) })
    ),
    /missing sponsors row/
  )
})

test("verifyManualPull checks the drill reason and the custody cord", async () => {
  const pulled = { pulled: true, reason: Constants.ManualPullReason, clears: 1 }
  await AccountCreationFreezeScenario.verifyManualPull(createContext({ acctcord: pulled }))
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyManualPull(createContext({ acctcord: { ...pulled, reason: "x" } })),
    /pull reason/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyManualPull(
      createContext({ acctcord: pulled, cord: { pulled: true } })
    ),
    /custody cord/
  )
  await Assert.rejects(
    AccountCreationFreezeScenario.verifyManualPull(createContext({ acctcord: { ...pulled, pulled: false } })),
    /must be pulled/
  )
})
