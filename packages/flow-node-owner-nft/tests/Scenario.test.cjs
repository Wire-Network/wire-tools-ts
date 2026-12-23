const Assert = require("node:assert/strict")
const { afterEach, mock, test } = require("node:test")

const { SysioContracts } = require("@wireio/sdk-core")
const { SysioRoaRejectReason } = SysioContracts
const {
  ClusterBuild,
  NodeOwnerRegStatus,
  NodeOwnerTier,
  OutputStore,
  Steps
} = require("@wireio/cluster-tool")

const { NodeOwnerNftScenario } = require("../lib/NodeOwnerNftScenario.js")
const {
  NodeOwnerNftScenarioConstants: Constants
} = require("../lib/NodeOwnerNftScenarioConstants.js")
const { registration: RegistrationSteps } = Steps.nodeOwner

afterEach(() => mock.restoreAll())

function planPhases() {
  const build = ClusterBuild.forContext({ outputs: new OutputStore() })
  new NodeOwnerNftScenario().plan(build)
  return build.children
}

const createKind = "NodeOwnerRegistrationSteps.CreateNamedUserInput",
  walletKind = "EthereumFundingTool.CreateWalletInput",
  linkKind = "SyndicationUserSteps.LinkEthereumKeyInput",
  registerKind = "NodeOwnerRegistrationSteps.RegisterNodeOwnerInput"

test("only the rejection fixtures create accounts before registration", () => {
  const phases = planPhases(),
    fixtures = phases.filter(phase =>
      phase.steps.some(step => step.input?.kind === createKind)
    )
  Assert.deepEqual(
    fixtures.map(phase => phase.name),
    ["WrongKey", "ExistingAccount"]
  )
  for (const phase of fixtures) {
    const [create, linkedWallet, link, claimWallet, register] = phase.steps
    Assert.deepEqual(
      [create, linkedWallet, link, claimWallet, register].map(
        step => step.input.kind
      ),
      [createKind, walletKind, linkKind, walletKind, registerKind]
    )
    Assert.equal(link.input.account, create.input.account)
    Assert.equal(register.input.ownerAccount, create.input.account)
    Assert.equal(linkedWallet.input.walletName, link.input.walletName)
    Assert.equal(claimWallet.input.walletName, register.input.walletName)
    Assert.notEqual(link.input.walletName, register.input.walletName)
  }
})

test("every claim's depositor wallet is persisted in its phase before the claim, under its own handle", () => {
  const phases = planPhases(),
    walletNames = phases.flatMap(phase =>
      phase.steps
        .filter(step => step.input?.kind === walletKind)
        .map(step => step.input.walletName)
    ),
    claims = phases.flatMap(phase =>
      phase.steps
        .map((step, index) => ({ phase, step, earlier: phase.steps.slice(0, index) }))
        .filter(({ step }) => step.input?.kind === registerKind)
    )
  Assert.ok(claims.length > 0)
  Assert.equal(new Set(walletNames).size, walletNames.length)
  for (const { phase, step, earlier } of claims) {
    Assert.ok(
      earlier.some(
        previous =>
          previous.input?.kind === walletKind &&
          previous.input.walletName === step.input.walletName
      ),
      `${phase.name}: ${step.input.ownerAccount} claims with a wallet no earlier step persisted`
    )
  }
})

test("the shared depositor mints one unit per commitment and refunds only a refused claim, leaving tracking to the bootstrap", () => {
  const { steps } = planPhases().find(phase => phase.name === "CommitNodePath"),
    inputs = kind =>
      steps.map(step => step.input).filter(input => input?.kind === kind),
    commits = inputs("NodeOwnerCommitSteps.CommitNodeInput"),
    mints = inputs("NodeOwnerMintSteps.MintInput")
  for (const tier of [NodeOwnerTier.T1, NodeOwnerTier.T2, NodeOwnerTier.T3]) {
    Assert.equal(
      mints.filter(mint => mint.tier === tier).reduce((sum, mint) => sum + mint.amount, 0),
      commits.filter(commit => commit.tier === tier).length,
      `tier ${tier}`
    )
  }
  Assert.equal(new Set(commits.map(commit => commit.wireAccountName)).size, commits.length)
  Assert.deepEqual(inputs("NodeOwnerCommitSteps.RefundTrackedCommitInput"), [
    {
      kind: "NodeOwnerCommitSteps.RefundTrackedCommitInput",
      wireAccountName: Constants.RefundedCommitAccount
    }
  ])
  Assert.ok(!steps.some(step => step.name.startsWith("enable-tracked")))
})

// Two valid points with the same X coordinate and opposite Y parity.
const keyX = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
  originalKey = {
    compressed: `PUB_EM_02${keyX}`,
    uncompressed: `PUB_EM_04${keyX}483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8`
  },
  rejectedKey = {
    compressed: `PUB_EM_03${keyX}`,
    uncompressed: `PUB_EM_04${keyX}b7c52588d95c3b9aa25b0403f1eef75702e84bb7597aabe663b82f6f04ef2777`
  }

async function checkRejectionState(readbackEncoding) {
  const linkedWalletNames = new Set([
    Constants.WrongKeyLinkedWalletName,
    Constants.ExistingLinkedWalletName,
    Constants.DuplicateWalletName
  ])
  mock.method(
    RegistrationSteps,
    "loadDepositorPublicKey",
    (_ctx, walletName) =>
      (linkedWalletNames.has(walletName) ? originalKey : rejectedKey).compressed
  )
  const phases = planPhases()
  for (const name of ["WrongKey", "ExistingAccount", "Duplicate"]) {
    const { steps } = phases.find(phase => phase.name === name),
      register = steps.find(step => step.input?.kind === registerKind),
      duplicate = name === "Duplicate",
      account = register.input.ownerAccount,
      verify = steps.at(-1),
      linked = {
        username: account,
        chain_kind: SysioContracts.SysioAuthexChainkind.CHAIN_KIND_EVM,
        pub_key: originalKey[readbackEncoding]
      },
      rejectedLink = rejectedKey[readbackEncoding],
      members = duplicate ? [{ owner: account, tier: NodeOwnerTier.T1 }] : [],
      audit = {
        owner: account,
        status: NodeOwnerRegStatus.Rejected,
        reason: duplicate
          ? SysioRoaRejectReason[SysioRoaRejectReason.NODE_OWNER_REJECT_REASON_DUPLICATE]
          : SysioRoaRejectReason[SysioRoaRejectReason.NODE_OWNER_REJECT_REASON_ACCOUNT_EXISTS]
      }
    const verifyState = (links, owners = members) => {
      const contracts = {
        [SysioContracts.SysioContractName.roa]: {
          tables: {
            roastate: { query: async () => ({ rows: [{ network_gen: 0 }] }) },
            nodeowners: { queryAll: async () => owners },
            nodeownerreg: { queryAll: async () => [audit] }
          }
        },
        [SysioContracts.SysioContractName.authex]: {
          tables: { links: { queryAll: async () => links } }
        }
      }
      const ctx = { wire: { getSysioContract: name => contracts[name] } }
      return verify.runner(ctx, verify.input, new AbortController().signal)
    }
    await verifyState([linked])
    await Assert.rejects(
      verifyState([{ ...linked, pub_key: rejectedLink }]),
      /original Ethereum link/
    )
    await Assert.rejects(
      verifyState([
        linked,
        { ...linked, username: "other", pub_key: rejectedLink }
      ]),
      /rejected depositor key/
    )
    if (duplicate) {
      await Assert.rejects(
        verifyState([linked], [{ owner: account, tier: NodeOwnerTier.T2 }]),
        /original Tier-1 membership/
      )
    } else {
      await Assert.rejects(
        verifyState([linked], [{ owner: account, tier: NodeOwnerTier.T1 }]),
        /nodeowners row must be absent/
      )
    }
  }
}

test("rejection checks fail if an Ethereum link or original tier changes", () =>
  checkRejectionState("compressed"))

test("uncompressed AuthEx rows match compressed fixture keys and expose rejected links", () =>
  checkRejectionState("uncompressed"))

test("a refused commitment needs its own tier-3 ACCOUNT_EXISTS audit, not the direct claim's tier-1 row", async () => {
  const { WireNodeOwnerTool } = require("@wireio/cluster-tool"),
    { assertRejectedCommitAudit } = require("../lib/NodeOwnerNftScenario.js"),
    rejected = {
      owner: Constants.RefundedCommitAccount,
      status: NodeOwnerRegStatus.Rejected,
      tier: NodeOwnerTier.T3,
      reason: SysioRoaRejectReason[SysioRoaRejectReason.NODE_OWNER_REJECT_REASON_ACCOUNT_EXISTS]
    },
    verify = audit => {
      mock.method(WireNodeOwnerTool, "readNodeOwnerReg", async () => audit)
      return assertRejectedCommitAudit({ wire: {} }, Constants.RefundedCommitAccount)
    }
  await verify(rejected)
  await Assert.rejects(verify({ ...rejected, tier: NodeOwnerTier.T1 }), /commitment's tier 3/)
  await Assert.rejects(
    verify({
      ...rejected,
      reason: SysioRoaRejectReason[SysioRoaRejectReason.NODE_OWNER_REJECT_REASON_DUPLICATE]
    }),
    /audit reason must be/
  )
})

test("the commit-path verify waits on the OPP-registered row without pushing traffic: the claim's backlog report drives Ethereum", async () => {
  const { Steps: HarnessSteps, WireNodeOwnerTool } = require("@wireio/cluster-tool"),
    StepTools = require("@wireio/cluster-tool/lib/cjs/orchestration/StepTools.js"),
    { verifyCommitPathConfirmed } = require("../lib/NodeOwnerNftScenario.js"),
    states = mock.method(HarnessSteps.contracts.sysio.epoch, "readEpochStates", async () => ({})),
    push = mock.method(HarnessSteps.contracts.sysio.epoch, "runNotetraffic", async () => undefined)
  mock.method(WireNodeOwnerTool, "readNodeOwner", async () => undefined)
  mock.method(StepTools, "pollUntil", async (label, predicate) => {
    Assert.ok(await predicate(), `Timed out waiting for: ${label}`)
  })
  await Assert.rejects(verifyCommitPathConfirmed({ wire: {} }), /nodeowners row for .* via OPP/)
  Assert.equal(push.mock.callCount(), 0)
  Assert.equal(states.mock.callCount(), 0)
})
