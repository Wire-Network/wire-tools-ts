const Assert = require("node:assert/strict")
const { test, afterEach, mock } = require("node:test")
const {
  EthereumRoundTripScenario,
  EthereumSyndicationTool,
  SolanaOutpostProgramTool
} = require("@wireio/cluster-tool")
const { PrivateKey, KeyType } = require("@wireio/sdk-core")
const {
  BatchRosterReplacementScenario: Scenario
} = require("../lib/BatchRosterReplacementScenario.js")
const { SolanaDeliveryHistory } = require("../lib/SolanaDeliveryHistory.js")
afterEach(() => mock.restoreAll())
for (const deliveredEpoch of [6, 5])
  test(`the Solana poll checks newest completed epochs first and stops at ${deliveredEpoch}`, async () => {
    const { Keypair } = require("@solana/web3.js"),
      signer = Keypair.generate().publicKey,
      envelopes = [4, 9, 6, 3, 5].map(epochIndex => ({ epochIndex })),
      originalOrder = [...envelopes],
      checked = [],
      phases = [],
      ctx = { outputs: { assert: () => 4 } }
    mock.method(EthereumRoundTripScenario.prototype, "plan", () => {})
    mock.method(Scenario, "solanaConfig", async () => ({ nextEpochIndex: 7 }))
    mock.method(Scenario, "solanaInbound", async () => ({ envelopes }))
    mock.method(Scenario, "solanaAddress", () => signer)
    mock.method(Scenario, "hasAcceptedSolanaDelivery", async (...args) => {
      Assert.equal(args[0], ctx)
      Assert.equal(args[2], signer)
      checked.push(args[1].epochIndex)
      return args[1].epochIndex === deliveredEpoch
    })
    new Scenario().plan({ context: ctx, push: phase => phases.push(phase) })
    const step = phases
      .flatMap(phase => phase.steps)
      .find(step => step.name === "replacement-relayed-solana")
    Assert.ok(step)
    await step.runner(ctx, step.input, new AbortController().signal)
    Assert.deepEqual(checked, deliveredEpoch === 6 ? [6] : [6, 5])
    Assert.deepEqual(envelopes, originalOrder)
  })

for (const exists of [true, false])
  test(`replacement delivery uses live votes before history: ${exists}`, async () => {
    const { Keypair } = require("@solana/web3.js"),
      signer = Keypair.generate().publicKey,
      accepted = { epochIndex: 4, checksum: Array(32).fill(7) },
      votes = {
        epochIndex: 4,
        consensusReached: true,
        consensusHash: accepted.checksum,
        deliveries: [{ operator: signer, envelopeHash: accepted.checksum }]
      },
      program = {
        programId: Keypair.generate().publicKey,
        coder: { accounts: { decode: () => votes } }
      },
      connection = {
        getAccountInfo: async () =>
          exists
            ? { owner: program.programId, data: Buffer.from([1]) }
            : null
      },
      ctx = {
        solana: { connection },
        config: { solanaPath: "/tmp/deployed-idl" }
      },
      fallback = mock.method(SolanaDeliveryHistory, "read", async (...args) => {
        Assert.deepEqual(args, [connection, program, accepted, signer])
        return false
      })
    mock.method(SolanaOutpostProgramTool, "loadReadOnlyProgram", () => program)
    Assert.equal(
      await Scenario.hasAcceptedSolanaDelivery(ctx, accepted, signer),
      exists
    )
    Assert.equal(fallback.mock.callCount(), exists ? 0 : 1)
    votes.deliveries = []
    Assert.equal(
      await Scenario.hasAcceptedSolanaDelivery(ctx, accepted, signer),
      false
    )
  })

for (const delivered of [true, false])
  test(`a funded empty tally uses durable delivery proof: ${delivered}`, async () => {
    const { Keypair, SystemProgram } = require("@solana/web3.js"),
      signer = Keypair.generate().publicKey,
      accepted = { epochIndex: 4, checksum: Array(32).fill(7) },
      decoder = mock.fn(() => {
        throw new Error("empty system account must not be decoded")
      }),
      program = {
        programId: Keypair.generate().publicKey,
        coder: { accounts: { decode: decoder } }
      },
      connection = {
        getAccountInfo: async () => ({
          owner: SystemProgram.programId,
          data: Buffer.alloc(0),
          lamports: 1
        })
      },
      ctx = {
        solana: { connection },
        config: { solanaPath: "/tmp/deployed-idl" }
      },
      fallback = mock.method(SolanaDeliveryHistory, "read", async (...args) => {
        Assert.deepEqual(args, [connection, program, accepted, signer])
        return delivered
      })
    mock.method(SolanaOutpostProgramTool, "loadReadOnlyProgram", () => program)
    Assert.equal(
      await Scenario.hasAcceptedSolanaDelivery(ctx, accepted, signer),
      delivered
    )
    Assert.equal(decoder.mock.callCount(), 0)
    Assert.equal(fallback.mock.callCount(), 1)
  })

test("malformed tally accounts retain decode errors instead of using history", async () => {
  const { Keypair, SystemProgram } = require("@solana/web3.js"),
    signer = Keypair.generate().publicKey,
    accepted = { epochIndex: 4, checksum: Array(32).fill(7) },
    error = new Error("malformed account"),
    program = {
      programId: Keypair.generate().publicKey,
      coder: {
        accounts: {
          decode: () => {
            throw error
          }
        }
      }
    },
    fallback = mock.method(SolanaDeliveryHistory, "read", async () => true)
  mock.method(SolanaOutpostProgramTool, "loadReadOnlyProgram", () => program)
  for (const account of [
    { owner: program.programId, data: Buffer.alloc(0) },
    { owner: program.programId, data: Buffer.from([1]) },
    { owner: SystemProgram.programId, data: Buffer.from([1]) },
    { owner: Keypair.generate().publicKey, data: Buffer.alloc(0) }
  ]) {
    const ctx = {
      solana: { connection: { getAccountInfo: async () => account } },
      config: { solanaPath: "/tmp/deployed-idl" }
    }
    await Assert.rejects(
      Scenario.hasAcceptedSolanaDelivery(ctx, accepted, signer),
      candidate => candidate === error
    )
  }
  const ctx = {
    solana: {
      connection: {
        getAccountInfo: async () => ({
          owner: SystemProgram.programId,
          data: Buffer.alloc(0)
        })
      }
    },
    config: { solanaPath: "/tmp/deployed-idl" }
  }
  await Assert.rejects(Scenario.solanaConfig(ctx), candidate => candidate === error)
  Assert.equal(fallback.mock.callCount(), 0)
})

test("a failed tally RPC read remains visible instead of using history", async () => {
  const { Keypair } = require("@solana/web3.js"),
    error = new Error("RPC unavailable"),
    program = { programId: Keypair.generate().publicKey },
    ctx = {
      solana: {
        connection: {
          getAccountInfo: async () => {
            throw error
          }
        }
      },
      config: { solanaPath: "/tmp/deployed-idl" }
    },
    fallback = mock.method(SolanaDeliveryHistory, "read", async () => true)
  mock.method(SolanaOutpostProgramTool, "loadReadOnlyProgram", () => program)
  await Assert.rejects(
    Scenario.hasAcceptedSolanaDelivery(
      ctx,
      { epochIndex: 4 },
      Keypair.generate().publicKey
    ),
    candidate => candidate === error
  )
  Assert.equal(fallback.mock.callCount(), 0)
})

test("Ethereum signer normalization preserves the replacement identity", () => {
  for (const address of [
    "1234567890123456789012345678901234567890",
    "0x1234567890123456789012345678901234567890"
  ])
    Assert.equal(
      Scenario.ethereumAddress({
        keyStore: { assertOperator: () => ({ ethereum: { address } }) }
      }),
      "0x1234567890123456789012345678901234567890"
    )
})
test("Solana signing address derives from the same persisted replacement public key", () => {
  const key = PrivateKey.generate(KeyType.ED),
    ctx = {
      keyStore: {
        assertOperator: () => ({
          solana: { publicKey: key.toPublic().toString() }
        })
      }
    }
  Assert.deepEqual(
    Buffer.from(Scenario.solanaAddress(ctx).toBytes()),
    Buffer.from(key.toPublic().data.array)
  )
})
test("missing registry cannot pass consumer verification", async () => {
  const id = Scenario.solanaAddress({
    keyStore: {
      assertOperator: () => ({
        solana: {
          publicKey: PrivateKey.generate(KeyType.ED).toPublic().toString()
        }
      })
    }
  })
  mock.method(SolanaOutpostProgramTool, "loadReadOnlyProgram", () => ({
    programId: id
  }))
  const ctx = {
    config: { solanaPath: "/tmp/no-artifact" },
    solana: { connection: { getAccountInfo: async () => null } }
  }
  await Assert.rejects(Scenario.solanaRegistry(ctx), /registry missing/)
})

test("only the canonical accepted Ethereum digest proves replacement delivery", () => {
  const digest = "0x" + "ab".repeat(32),
    other = "0x" + "cd".repeat(32),
    zero = "0x" + "00".repeat(32)
  Assert.equal(
    Scenario.isAcceptedEthereumDelivery(4, digest, {
      epochIndex: 4n,
      checksum: digest
    }),
    true
  )
  Assert.equal(
    Scenario.isAcceptedEthereumDelivery(4, other, {
      epochIndex: 4n,
      checksum: digest
    }),
    false
  )
  Assert.equal(
    Scenario.isAcceptedEthereumDelivery(4, digest, {
      epochIndex: 3n,
      checksum: digest
    }),
    false
  )
  Assert.equal(
    Scenario.isAcceptedEthereumDelivery(4, zero, {
      epochIndex: 4n,
      checksum: zero
    }),
    false
  )
})
test("stale entries, missing groups and inactive replacement cannot pass the SOL consumer check", () => {
  const {
    OperatorType,
    OperatorStatus
  } = require("@wireio/opp-typescript-models")
  const address = Scenario.solanaAddress({
    keyStore: {
      assertOperator: () => ({
        solana: {
          publicKey: PrivateKey.generate(KeyType.ED).toPublic().toString()
        }
      })
    }
  })
  const entry = {
      solAddress: address,
      role: OperatorType.BATCH,
      status: OperatorStatus.ACTIVE
    },
    group = { memberCount: 1, members: [address] }
  const registry = {
    operatorCount: 1,
    groupCount: 1,
    operators: [entry],
    groups: [group]
  }
  Assert.equal(Scenario.isInstalledSolanaReplacement(registry, address), true)
  Assert.equal(
    Scenario.isInstalledSolanaReplacement(
      { ...registry, operatorCount: 0 },
      address
    ),
    false
  )
  Assert.equal(
    Scenario.isInstalledSolanaReplacement(
      { ...registry, groupCount: 0 },
      address
    ),
    false
  )
  Assert.equal(
    Scenario.isInstalledSolanaReplacement(
      {
        ...registry,
        operators: [{ ...entry, status: OperatorStatus.UNKNOWN }]
      },
      address
    ),
    false
  )
})
for (const exists of [true, false])
  test(`SOL destination cursor read uses deployed program decoder: ${exists}`, async () => {
    const key = PrivateKey.generate(KeyType.ED),
      id = Scenario.solanaAddress({
        keyStore: {
          assertOperator: () => ({
            solana: { publicKey: key.toPublic().toString() }
          })
        }
      })
    mock.method(SolanaOutpostProgramTool, "loadReadOnlyProgram", () => ({
      programId: id,
      coder: {
        accounts: {
          decode: (name, data) => {
            Assert.equal(name, "outpostConfig")
            Assert.deepEqual(data, Buffer.from([9]))
            return { nextEpochIndex: 7 }
          }
        }
      }
    }))
    const ctx = {
      config: { solanaPath: "/tmp/deployed-idl" },
      solana: {
        connection: {
          getAccountInfo: async () =>
            exists ? { data: Buffer.from([9]) } : null
        }
      }
    }
    if (exists)
      Assert.equal((await Scenario.solanaConfig(ctx)).nextEpochIndex, 7)
    else await Assert.rejects(Scenario.solanaConfig(ctx), /config missing/)
  })

test("replacement topology resolves and reuses its registered daemon port pair", async () => {
  const { BindConfigProvider } = require("@wireio/cluster-tool")
  const scenario = new Scenario(),
    bind = await BindConfigProvider.resolve({}, scenario.defaults)
  const pair = BindConfigProvider.claimAdHocPorts(bind, Scenario.Label)
  Assert.deepEqual(pair, bind.nodeop.ports.adHoc[0])
  Assert.ok(BindConfigProvider.allPorts(bind).includes(pair.http))
  Assert.ok(BindConfigProvider.allPorts(bind).includes(pair.p2p))
  Assert.deepEqual(
    BindConfigProvider.claimAdHocPorts(bind, Scenario.Label),
    pair
  )
  Assert.throws(
    () => BindConfigProvider.claimAdHocPorts(bind, "unexpected-second-node"),
    /ad-hoc port pool exhausted/
  )
})

test("replacement provisioning funds its real Solana signer and preserves roster lookahead", () => {
  const {
    BatchOperatorSchedule,
    ClusterBuild,
    OutputStore,
    MinimumOperatorsPerEpoch,
    WireOperatorProvisioningTool
  } = require("@wireio/cluster-tool")
  const scenario = new Scenario(),
    build = ClusterBuild.forContext({
      outputs: new OutputStore(),
      config: {
        batchOperatorCount: scenario.defaults.batchOperatorCount,
        underwriterCount: 0,
        producerCount: 1
      }
    })
  scenario.plan(build)
  const flatten = node =>
      node.steps ? [...node.steps] : node.children.flatMap(flatten),
    steps = flatten(build)
  const funding = steps.find(
    step =>
      step.input?.kind === "WireOperatorProvisioningTool.AirdropSolanaInput"
  )
  Assert.ok(funding, "replacement must get actual SOL fee and rent funding")
  Assert.equal(funding.input.label, Scenario.Label)
  Assert.equal(
    funding.input.lamports,
    WireOperatorProvisioningTool.DefaultSolanaAirdropLamports
  )
  // One group of one bootstrapped relay: the replacement's draw is announced one advance ahead,
  // so the relay still on duty ships its roster to both outposts before it serves.
  Assert.equal(scenario.defaults.batchOperatorCount, MinimumOperatorsPerEpoch)
  Assert.deepEqual(BatchOperatorSchedule.resolve(scenario.defaults), {
    operatorsPerEpoch: MinimumOperatorsPerEpoch
  })
})

/** The planned scenario's step named `name`. */
function plannedStep(name) {
  const { ClusterBuild, OutputStore } = require("@wireio/cluster-tool"),
    scenario = new Scenario(),
    build = ClusterBuild.forContext({
      outputs: new OutputStore(),
      config: { batchOperatorCount: scenario.defaults.batchOperatorCount, underwriterCount: 0, producerCount: 1 }
    })
  scenario.plan(build)
  const flatten = node => (node.steps ? [...node.steps] : node.children.flatMap(flatten))
  return flatten(build).find(step => step.name === name)
}

/** Every chain idle, so the keep-due pump gives traffic to each chain a wait names. */
function idleChains() {
  const { Steps, Constants } = require("@wireio/cluster-tool"),
    idle = { current_epoch_index: 4, due_at: "1970-01-01T00:00:00.000", is_paused: false }
  mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => ({
    [Constants.ETHEREUM_CHAIN_CODENAME]: idle,
    [Constants.SOLANA_CHAIN_CODENAME]: idle
  }))
  return mock.method(Steps.contracts.sysio.epoch, "runNotetraffic", async () => undefined)
}

test("the Ethereum delivery check keeps Ethereum due until an epoch carries the replacement's accepted delivery", async () => {
  const { OutputStore, Constants } = require("@wireio/cluster-tool"),
    StepTools = require("@wireio/cluster-tool/lib/cjs/orchestration/StepTools.js"),
    step = plannedStep("replacement-relayed-ethereum"),
    ctx = {
      outputs: new OutputStore().set(Scenario.EthereumEpochBefore, 7),
      keyStore: { assertOperator: () => ({ ethereum: { address: "0x1234567890123456789012345678901234567890" } }) }
    },
    push = idleChains()
  // Ethereum has not advanced past the recorded epoch: no epoch to inspect yet.
  mock.method(Scenario, "inbound", () => ({ nextEpochIndex: async () => 7n }))
  mock.method(StepTools, "pollUntil", async (label, predicate) => {
    Assert.ok(await predicate(), `Timed out waiting for: ${label}`)
  })
  await Assert.rejects(step.runner(ctx, step.input, new AbortController().signal), /replacement accepted on Ethereum/)
  Assert.deepEqual(push.mock.calls.map(call => call.arguments[1].data.chain_code), [Constants.ETHEREUM_CHAIN_CODENAME])
})

test("the Solana delivery check keeps Solana alone due while no post-roster epoch carries the replacement's vote", async () => {
  const { OutputStore, Constants } = require("@wireio/cluster-tool"),
    StepTools = require("@wireio/cluster-tool/lib/cjs/orchestration/StepTools.js"),
    step = plannedStep("replacement-relayed-solana"),
    ctx = { outputs: new OutputStore().set(Scenario.SolanaEpochBefore, 3) },
    push = idleChains()
  mock.method(Scenario, "solanaConfig", async () => ({ nextEpochIndex: 3 }))
  mock.method(Scenario, "solanaInbound", async () => ({ envelopes: [] }))
  mock.method(StepTools, "pollUntil", async (label, predicate) => {
    Assert.ok(await predicate(), `Timed out waiting for: ${label}`)
  })
  await Assert.rejects(step.runner(ctx, step.input, new AbortController().signal), /replacement accepted on Solana/)
  Assert.deepEqual(push.mock.calls.map(call => call.arguments[1].data.chain_code), [Constants.SOLANA_CHAIN_CODENAME])
})

for (const [delivered, passes] of [
  [[5], true],
  // Epoch 2 precedes the roster, epoch 6 is not yet fully dispatched, epoch 4 left no audit record.
  [[2, 4, 6], false]
])
  test(`the Solana delivery check needs the replacement's delivery of a settled post-roster accepted epoch: ${delivered}`, async () => {
    const { OutputStore } = require("@wireio/cluster-tool"),
      StepTools = require("@wireio/cluster-tool/lib/cjs/orchestration/StepTools.js"),
      step = plannedStep("replacement-relayed-solana"),
      ctx = { outputs: new OutputStore().set(Scenario.SolanaEpochBefore, 3) }
    idleChains()
    mock.method(Scenario, "solanaConfig", async () => ({ nextEpochIndex: 6 }))
    mock.method(Scenario, "solanaInbound", async () => ({
      envelopes: [2, 3, 5, 6].map(epochIndex => ({ epochIndex, checksum: [] }))
    }))
    mock.method(Scenario, "solanaAddress", () => undefined)
    mock.method(Scenario, "hasAcceptedSolanaDelivery", async (_ctx, record) => delivered.includes(record.epochIndex))
    mock.method(StepTools, "pollUntil", async (label, predicate) => {
      Assert.ok(await predicate(), `Timed out waiting for: ${label}`)
    })
    const run = step.runner(ctx, step.input, new AbortController().signal)
    if (passes) await run
    else await Assert.rejects(run, /replacement accepted on Solana/)
  })

test("the inherited Ethereum intake wait pushes no traffic until the held envelope appears: the intake's backlog report drives Ethereum", async () => {
  const { OutputStore, Constants, EthereumRoundTripScenario, EthereumFundingTool, WireSyndicationTool } = require("@wireio/cluster-tool"),
    StepTools = require("@wireio/cluster-tool/lib/cjs/orchestration/StepTools.js"),
    step = plannedStep("ethereum-intake-held"),
    push = idleChains()
  Assert.equal(EthereumRoundTripScenario.Chain, Constants.ETHEREUM_CHAIN_CODENAME)
  mock.method(EthereumFundingTool, "compressedPubkey", () => "0x02" + "11".repeat(32))
  mock.method(WireSyndicationTool, "readHeldEnvelope", async () => undefined)
  mock.method(StepTools, "pollUntil", async (label, predicate) => {
    Assert.ok(await predicate(), `Timed out waiting for: ${label}`)
  })
  await Assert.rejects(
    step.runner({ outputs: new OutputStore() }, step.input, new AbortController().signal),
    /Ethereum syndication intake/
  )
  Assert.equal(push.mock.callCount(), 0)
})

test("the inherited post-settlement wait keeps Ethereum due for one more accepted inbound epoch", async () => {
  const { OutputStore, Constants, EthereumRoundTripScenario } = require("@wireio/cluster-tool"),
    StepTools = require("@wireio/cluster-tool/lib/cjs/orchestration/StepTools.js"),
    step = plannedStep("settlement-stays-exact"),
    push = idleChains()
  mock.method(EthereumRoundTripScenario, "readInboundEpoch", async () => 12)
  mock.method(StepTools, "pollUntil", async (label, predicate) => {
    Assert.ok(await predicate(), `Timed out waiting for: ${label}`)
  })
  await Assert.rejects(
    step.runner(
      { outputs: new OutputStore().set(EthereumRoundTripScenario.SettledEpoch, 12) },
      step.input,
      new AbortController().signal
    ),
    /post-settlement Ethereum inbound progress/
  )
  Assert.deepEqual(push.mock.calls.map(call => call.arguments[1].data.chain_code), [Constants.ETHEREUM_CHAIN_CODENAME])
})

/** A `rostersent` row of each chain named in `hashes` (a chain left out has none). */
function rostersSent(hashes) {
  const { Constants } = require("@wireio/cluster-tool")
  return Object.fromEntries(
    [Constants.ETHEREUM_CHAIN_CODENAME, Constants.SOLANA_CHAIN_CODENAME].map(chain => [
      chain,
      hashes[chain] == null ? undefined : { chain_code: 0, roster_hash: hashes[chain] }
    ])
  )
}

test("the roster checks run over both real outposts, Ethereum first", () => {
  const { Constants } = require("@wireio/cluster-tool")
  Assert.deepEqual(Scenario.OutpostChains, [Constants.ETHEREUM_CHAIN_CODENAME, Constants.SOLANA_CHAIN_CODENAME])
})

test("rosterHashes reads each chain's last-queued roster hash, absent without a row", () => {
  Assert.deepEqual(Scenario.rosterHashes(rostersSent({ ETHEREUM: "aa", SOLANA: "bb" })), { ETHEREUM: "aa", SOLANA: "bb" })
  Assert.deepEqual(Scenario.rosterHashes(rostersSent({ ETHEREUM: "aa" })), { ETHEREUM: "aa", SOLANA: undefined })
})

test("a rostersent row erased mid-wait fails: a resent roster would mask the depot's own diff", () => {
  Scenario.assertRosterSentKept(rostersSent({ ETHEREUM: "aa", SOLANA: "bb" }))
  Assert.throws(
    () => Scenario.assertRosterSentKept(rostersSent({ ETHEREUM: "aa" })),
    /rostersent lost its SOLANA row: the roster was resent rather than queued by its diff/
  )
})

test("the depot re-queued the roster by itself only when every chain's hash changed and no row is missing", () => {
  const before = { ETHEREUM: "aa", SOLANA: "bb" }
  Scenario.assertRostersRequeued(before, rostersSent({ ETHEREUM: "a2", SOLANA: "b2" }))
  Assert.throws(
    () => Scenario.assertRostersRequeued(before, rostersSent({ ETHEREUM: "a2", SOLANA: "bb" })),
    /never queued a changed roster to the SOLANA outpost: rostersent still holds bb/
  )
  Assert.throws(() => Scenario.assertRostersRequeued(before, rostersSent({ SOLANA: "b2" })), /lost its ETHEREUM row/)
  // A chain no roster had been queued to before counts as changed once one is.
  Scenario.assertRostersRequeued({ ETHEREUM: "aa" }, rostersSent({ ETHEREUM: "a2", SOLANA: "b1" }))
})

test("the admission first records each outpost's last-queued roster hash", async () => {
  const { OutputStore, Steps } = require("@wireio/cluster-tool"),
    step = plannedStep("record-roster-sent"),
    ctx = { outputs: new OutputStore() }
  mock.method(Steps.contracts.sysio.epoch, "readRostersSent", async () => rostersSent({ ETHEREUM: "aa", SOLANA: "bb" }))
  await step.runner(ctx, step.input, new AbortController().signal)
  Assert.deepEqual(ctx.outputs.assert(Scenario.RosterHashesBefore), { ETHEREUM: "aa", SOLANA: "bb" })
})

test("the consumption wait fails at once when a rostersent row disappears, before reading either outpost", async () => {
  const { OutputStore, Steps } = require("@wireio/cluster-tool"),
    StepTools = require("@wireio/cluster-tool/lib/cjs/orchestration/StepTools.js"),
    step = plannedStep("both-outposts-consumed-replacement"),
    ctx = { outputs: new OutputStore().set(Scenario.RosterHashesBefore, { ETHEREUM: "aa", SOLANA: "bb" }) },
    push = idleChains(),
    inbound = mock.method(Scenario, "inbound", () => Assert.fail("the outposts must not be read"))
  mock.method(Steps.contracts.sysio.epoch, "readRostersSent", async () => rostersSent({ SOLANA: "bb" }))
  mock.method(StepTools, "pollUntil", async (_label, predicate) => {
    await predicate()
  })
  await Assert.rejects(step.runner(ctx, step.input, new AbortController().signal), /lost its ETHEREUM row/)
  Assert.equal(inbound.mock.callCount(), 0)
  Assert.equal(push.mock.callCount(), 0)
})

test("the consumption check fails when the outposts consumed the replacement but the depot never re-queued a roster", async () => {
  const { OutputStore, Steps } = require("@wireio/cluster-tool"),
    StepTools = require("@wireio/cluster-tool/lib/cjs/orchestration/StepTools.js"),
    step = plannedStep("both-outposts-consumed-replacement"),
    ctx = { outputs: new OutputStore().set(Scenario.RosterHashesBefore, { ETHEREUM: "aa", SOLANA: "bb" }) }
  idleChains()
  mock.method(Steps.contracts.sysio.epoch, "readRostersSent", async () => rostersSent({ ETHEREUM: "aa", SOLANA: "b2" }))
  // The wait itself is satisfied; only the roster diff decides.
  mock.method(StepTools, "pollUntil", async () => undefined)
  await Assert.rejects(
    step.runner(ctx, step.input, new AbortController().signal),
    /never queued a changed roster to the ETHEREUM outpost/
  )
})
