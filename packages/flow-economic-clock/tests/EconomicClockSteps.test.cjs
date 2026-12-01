const Assert = require("node:assert/strict")
const { test, describe, afterEach, mock } = require("node:test")

const { SysioContracts } = require("@wireio/sdk-core")
const {
  Constants: ClusterConstants,
  OutputStore,
  Steps,
  WireCollateralTool,
  WireEconomicClockTool,
  formatWireAsset
} = require("@wireio/cluster-tool")
const {
  createUniformOutpostEpochDurations,
  mapOutpostChains,
  OutpostChainCodenames
} = require("@wireio/cluster-tool-shared")

const { EconomicClockSteps } = require("../lib/steps/EconomicClockSteps.js")
const {
  EconomicClockScenarioConstants: Constants
} = require("../lib/EconomicClockScenarioConstants.js")

const { WithdrawalWait } = EconomicClockSteps,
  { SysioEpochEmissionsblockreason: BlockReason, SysioMsgchChainkind: ChainKind } = SysioContracts,
  signal = new AbortController().signal

afterEach(() => mock.restoreAll())

/** The fixture grid: 120 s economic epochs, 60 s consensus epochs on every chain. */
const GridStartMs = Date.UTC(2026, 10, 23, 0, 0, 0),
  EconomicMs = 120_000,
  ConsensusSec = 60,
  ConsensusDurations = createUniformOutpostEpochDurations(ConsensusSec),
  LagMs = 5_000,
  Chains = OutpostChainCodenames,
  { PausedChain } = Constants,
  RunningChain = Chains.find(chain => chain !== PausedChain)

/**
 * A reading of economic epoch `index`, `LagMs` after it opened, with every chain at consensus
 * epoch `consensus` unless `chainIndices` names another; `paused` pauses the scenario's paused chain,
 * and a chain is decided only when `chainDecided` says so. Every chain opened its epoch at the
 * reading's head and is idle (no traffic, no `due_at`).
 */
function reading(
  index,
  consensus,
  paused = false,
  headMs = GridStartMs + (index - 1) * EconomicMs + LagMs,
  chainIndices = {},
  chainDecided = {}
) {
  return {
    economicEpochIndex: index,
    economicEpochStartMs: GridStartMs + (index - 1) * EconomicMs,
    economicNextEpochStartMs: GridStartMs + index * EconomicMs,
    consensus: mapOutpostChains(chain => ({
      epochIndex: chainIndices[chain] ?? consensus,
      epochStartMs: headMs,
      trafficSinceMs: 0,
      dueAtMs: 0,
      paused: paused && chain === PausedChain,
      decided: chainDecided[chain] ?? false
    })),
    headBlockTimeMs: headMs
  }
}

/** An epochlog payment row; it spent `compute` as its compute share. */
function payment(index, count, total = 1_000n, compute = total / 2n) {
  return {
    economic_epoch_index: index,
    epoch_count: String(count),
    total_emission: String(total),
    compute_amount: String(compute)
  }
}

/** A queued withdrawal requested at economic epoch `economic`, every chain at consensus epoch `consensus`. */
function request(economic, consensus, amount = Constants.WithdrawAmount, id = 7) {
  return {
    request_id: String(id),
    account: "withdrawer",
    chain_code: "WIRE",
    token_code: "WIRE",
    amount: amount.toString(),
    requested_at_economic_epoch: economic,
    eligible_at_economic_epoch: economic + Constants.WithdrawWaitEconomicEpochs,
    consensus_waits: Chains.map(chain => ({
      chain_code: chain,
      eligible_at_epoch: consensus + WireCollateralTool.WithdrawWaitConsensusEpochs
    }))
  }
}

/** A blocklog episode first blocked at `first`, last at `last`. */
function blockRow(first, last, attempted, reason = BlockReason.EMISSIONS_BLOCK_REASON_BALANCE_INSUFFICIENT) {
  return {
    epoch_index: first,
    last_epoch_index: last,
    reason,
    attempted_emission: String(attempted),
    treasury_remaining: "1",
    sysio_balance: "0",
    first_blocked_at: 0,
    last_blocked_at: 0,
    blocked_epochs: last - first + 1
  }
}

/** A t5state row. */
function t5(last, pending, periodStart, lastShare = 100n, unsettled = 0n) {
  return {
    last_epoch_index: last,
    pending_emission_amount: String(pending),
    period_start_epoch: periodStart,
    last_epoch_emission: String(lastShare),
    unsettled_batch_emission: String(unsettled),
    epoch_count: "1"
  }
}

/** An envlog row routed start → end at `epoch`. */
function envelope(id, start, end, epoch) {
  return { id: String(id), endpoints: { start: { kind: start, id: 0 }, end: { kind: end, id: 0 } }, epoch_index: epoch }
}

describe("clock configuration", () => {
  const config = {
      economicEpochDurationSec: EconomicMs / 1_000,
      outpostEpochDurationSec: ConsensusDurations
    },
    startTime = new Date(GridStartMs).toISOString().slice(0, 19)

  /** Serve the four rows the verify reads, each overridable. */
  function rows({
    economy = { epoch_duration_sec: EconomicMs / 1_000, start_time: startTime },
    epochConfigs = mapOutpostChains(() => ({ epoch_duration_sec: ConsensusSec })),
    emission = { pay_cadence_epochs: Constants.PayCadenceEpochs },
    t5 = { start_time: startTime }
  } = {}) {
    mock.method(Steps.contracts.sysio.epoch, "readEconomyConfig", async () => economy)
    mock.method(Steps.contracts.sysio.epoch, "readEpochConfigs", async () => epochConfigs)
    mock.method(Steps.contracts.sysio.system, "readEmissionConfig", async () => emission)
    mock.method(Steps.contracts.sysio.system, "readT5State", async () => t5)
  }

  /** Run the verify against the fixture config. */
  function verify() {
    return EconomicClockSteps.runVerifyClockConfiguration({ config }, null, signal)
  }

  test("every chain's epochcfg at its configured duration, shorter than the economic epoch, passes", async () => {
    rows()
    await verify()
  })

  test("a missing economycfg row fails", async () => {
    rows({ economy: null })
    await Assert.rejects(verify(), /economycfg has no row/)
  })

  test("a chain without an epochcfg row fails", async () => {
    rows({ epochConfigs: { [PausedChain]: { epoch_duration_sec: ConsensusSec } } })
    await Assert.rejects(verify(), new RegExp(`epochcfg has no ${RunningChain} row`))
  })

  test("a chain's epochcfg at another duration fails", async () => {
    rows({
      epochConfigs: mapOutpostChains(chain => ({ epoch_duration_sec: chain === RunningChain ? ConsensusSec + 1 : ConsensusSec }))
    })
    await Assert.rejects(
      verify(),
      new RegExp(`the ${RunningChain} epochcfg.epoch_duration_sec is not the cluster's ${RunningChain} consensus epoch duration`)
    )
  })

  test("a chain whose consensus epoch is not shorter than the economic epoch fails", async () => {
    const economicSec = EconomicMs / 1_000
    rows({ epochConfigs: mapOutpostChains(() => ({ epoch_duration_sec: economicSec })) })
    await Assert.rejects(
      EconomicClockSteps.runVerifyClockConfiguration(
        { config: { ...config, outpostEpochDurationSec: createUniformOutpostEpochDurations(economicSec) } },
        null,
        signal
      ),
      /must be longer than the [A-Z]+ consensus epoch/
    )
  })

  test("an economic epoch that is not a pay epoch fails", async () => {
    rows({ emission: { pay_cadence_epochs: Constants.PayCadenceEpochs + 1 } })
    await Assert.rejects(verify(), /every economic epoch must be a pay epoch/)
  })

  test("a treasury that starts off the economic grid fails", async () => {
    rows({ t5: { start_time: new Date(GridStartMs + EconomicMs).toISOString().slice(0, 19) } })
    await Assert.rejects(verify(), /t5state starts somewhere other than the economic clock's grid/)
  })
})

describe("emissions per economic epoch", () => {
  const observation = { start: reading(3, 4), ticks: [reading(4, 6), reading(5, 8)] }

  test("one spending payment per economic epoch, in consecutive payment order", () => {
    const paid = EconomicClockSteps.assertEmissionsPaidPerEconomicEpoch(observation, [
      payment(3, 10),
      payment(4, 11),
      payment(5, 12)
    ])
    Assert.deepEqual(paid.map(row => row.economic_epoch_index), [4, 5])
  })

  test("an economic epoch that paid nothing fails", () => {
    Assert.throws(
      () => EconomicClockSteps.assertEmissionsPaidPerEconomicEpoch(observation, [payment(4, 11)]),
      /economic epoch 5 paid no period/
    )
  })

  test("a payout that spent nothing fails though its period total is positive", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertEmissionsPaidPerEconomicEpoch(observation, [
          payment(4, 11),
          payment(5, 12, 1_000n, 0n)
        ]),
      /economic epoch 5 spent nothing/
    )
  })

  test("an empty period fails", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertEmissionsPaidPerEconomicEpoch(observation, [
          payment(4, 11),
          payment(5, 12, 0n)
        ]),
      /economic epoch 5 spent nothing/
    )
  })

  test("payments that are not one per economic epoch fail", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertEmissionsPaidPerEconomicEpoch(observation, [
          payment(4, 11),
          payment(5, 13)
        ]),
      /is not the payment after economic epoch 4/
    )
  })
})

describe("consensus cadence", () => {
  test("consensus advancing twice per economic epoch passes", () => {
    const ticks = [1, 2, 3, 4, 5].map(index => reading(index, 2 * index))
    Assert.deepEqual(
      EconomicClockSteps.assertConsensusCadence({ start: reading(1, 2), ticks }, ConsensusDurations),
      mapOutpostChains(() => 8)
    )
  })

  test("one chain no faster than the economic clock fails, naming it", () => {
    const ticks = [1, 2, 3].map(index => reading(index, 2 * index, false, undefined, { [RunningChain]: index }))
    Assert.throws(
      () => EconomicClockSteps.assertConsensusCadence({ start: ticks[0], ticks }, ConsensusDurations),
      new RegExp(`the ${RunningChain} consensus advanced 2 epoch\\(s\\) while the economic clock opened 2`)
    )
  })

  test("consensus no faster than the economic clock fails", () => {
    const ticks = [1, 2, 3].map(index => reading(index, index))
    Assert.throws(
      () => EconomicClockSteps.assertConsensusCadence({ start: reading(1, 1), ticks }, ConsensusDurations),
      /consensus advanced 2 epoch\(s\) while the economic clock opened 2/
    )
  })

  test("consensus faster than its minimum allows fails", () => {
    const ticks = [reading(1, 1), reading(5, 11)]
    Assert.throws(
      () => EconomicClockSteps.assertConsensusCadence({ start: reading(1, 1), ticks }, ConsensusDurations),
      /allows at most 9/
    )
  })

  test("consensus behind its envelope fails", () => {
    const ticks = [reading(1, 1), reading(5, 4)]
    Assert.throws(
      () => EconomicClockSteps.assertConsensusCadence({ start: reading(1, 1), ticks }, ConsensusDurations),
      /so at least 5/
    )
  })

  test("one economic epoch is too few to time consensus against", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertConsensusCadence({ start: reading(1, 1), ticks: [reading(2, 3)] }, ConsensusDurations),
      /too few economic epochs/
    )
  })
})

describe("pay claims", () => {
  const before = { balance: 1_000n, payClaim: 250n, economicEpochIndex: 9 }

  test("with no economic epoch between, the claim pays exactly and the row is gone", () => {
    EconomicClockSteps.assertPayClaimPaid(before, { balance: 1_250n, payClaim: 0n, economicEpochIndex: 9 })
  })

  test("with no economic epoch between, a different payout fails", () => {
    Assert.throws(
      () => EconomicClockSteps.assertPayClaimPaid(before, { balance: 1_300n, payClaim: 0n, economicEpochIndex: 9 }),
      /other than the recorded claim/
    )
  })

  test("with no economic epoch between, a claim left in payclaims fails", () => {
    Assert.throws(
      () => EconomicClockSteps.assertPayClaimPaid(before, { balance: 1_250n, payClaim: 5n, economicEpochIndex: 9 }),
      /left part of the claim/
    )
  })

  test("an economic epoch between may credit more, which the claim also pays", () => {
    EconomicClockSteps.assertPayClaimPaid(before, { balance: 1_400n, payClaim: 30n, economicEpochIndex: 10 })
  })

  test("a payout below the recorded claim fails even across an economic epoch", () => {
    Assert.throws(
      () => EconomicClockSteps.assertPayClaimPaid(before, { balance: 1_100n, payClaim: 0n, economicEpochIndex: 10 }),
      /less than the recorded claim/
    )
  })

  test("recording refuses an account payepoch credited nothing", async () => {
    const ctx = {
      outputs: new OutputStore(),
      wire: { getWireBalance: async () => 5n, getPayClaimable: async () => 0n }
    }
    mock.method(Steps.contracts.sysio.epoch, "readEconomyState", async () => ({ current_epoch_index: 3 }))
    await Assert.rejects(
      EconomicClockSteps.runRecordPayClaim(
        ctx,
        { kind: "EconomicClockSteps.PayClaimInput", account: "defproducera", snapshotName: "x" },
        signal
      ),
      /credited defproducera no epoch pay/
    )
  })

  test("record then verify compares the account before and after its claim", async () => {
    const balances = [1_000n, 1_250n],
      claims = [250n, 0n],
      ctx = {
        outputs: new OutputStore(),
        wire: {
          getWireBalance: async () => balances.shift(),
          getPayClaimable: async () => claims.shift()
        }
      },
      input = { kind: "EconomicClockSteps.PayClaimInput", account: "defproducera", snapshotName: "clock" }
    mock.method(Steps.contracts.sysio.epoch, "readEconomyState", async () => ({ current_epoch_index: 9 }))
    await EconomicClockSteps.runRecordPayClaim(ctx, input, signal)
    Assert.deepEqual(ctx.outputs.assert(EconomicClockSteps.payClaimKey("clock")), before)
    await EconomicClockSteps.runVerifyPayClaimPaid(ctx, input, signal)
  })
})

describe("withdrawal eligibility", () => {
  const row = request(4, 10)

  test("every wait follows from the clocks bracketing the request", () => {
    EconomicClockSteps.assertWithdrawalEligibility(row, Constants.WithdrawAmount, Chains, reading(4, 10), reading(4, 10))
    EconomicClockSteps.assertWithdrawalEligibility(row, Constants.WithdrawAmount, Chains, reading(4, 9), reading(4, 11))
  })

  test("each chain's guard counts from that chain's own consensus epoch", () => {
    const perChain = {
      ...row,
      consensus_waits: [
        { chain_code: PausedChain, eligible_at_epoch: 10 + WireCollateralTool.WithdrawWaitConsensusEpochs },
        { chain_code: RunningChain, eligible_at_epoch: 3 + WireCollateralTool.WithdrawWaitConsensusEpochs }
      ]
    }
    EconomicClockSteps.assertWithdrawalEligibility(
      perChain,
      Constants.WithdrawAmount,
      Chains,
      reading(4, 10, false, undefined, { [RunningChain]: 3 }),
      reading(4, 10, false, undefined, { [RunningChain]: 3 })
    )
  })

  test("a request in the epoch past an unticked boundary is in range", () => {
    EconomicClockSteps.assertWithdrawalEligibility(request(5, 10), Constants.WithdrawAmount, Chains, reading(4, 10), reading(4, 10))
  })

  test("another amount fails", () => {
    Assert.throws(
      () => EconomicClockSteps.assertWithdrawalEligibility(row, 1n, Chains, reading(4, 10), reading(4, 10)),
      /another amount/
    )
  })

  test("a request waiting on other chains than the operator serves fails", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertWithdrawalEligibility(
          { ...row, consensus_waits: row.consensus_waits.slice(0, 1) },
          Constants.WithdrawAmount,
          Chains,
          reading(4, 10),
          reading(4, 10)
        ),
      /waits on [A-Z]+, not on ETHEREUM, SOLANA/
    )
  })

  test("an economic wait other than two economic epochs fails", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertWithdrawalEligibility(
          { ...row, eligible_at_economic_epoch: 7 },
          Constants.WithdrawAmount,
          Chains,
          reading(4, 10),
          reading(4, 10)
        ),
      /eligible_at_economic_epoch/
    )
  })

  test("a request dated outside the bracketing readings fails", () => {
    Assert.throws(
      () => EconomicClockSteps.assertWithdrawalEligibility(request(3, 10), Constants.WithdrawAmount, Chains, reading(4, 10), reading(4, 10)),
      /outside 4..5/
    )
  })

  test("a consensus guard from outside the bracketing readings fails", () => {
    Assert.throws(
      () => EconomicClockSteps.assertWithdrawalEligibility(request(4, 12), Constants.WithdrawAmount, Chains, reading(4, 10), reading(4, 11)),
      /waits for [A-Z]+ epoch 14, not 2 past a [A-Z]+ consensus epoch in 10\.\.11/
    )
  })

  test("the eligibility verify stores the single queued row", async () => {
    const ctx = {
      outputs: new OutputStore().set(WireEconomicClockTool.observationKey("before"), {
        start: reading(3, 9),
        ticks: [reading(4, 10)]
      }),
      keyStore: { assertOperator: () => ({ account: "withdrawer" }) }
    }
    mock.method(WireCollateralTool, "readWithdrawRequests", async () => [row])
    mock.method(WireEconomicClockTool, "readReading", async () => reading(4, 10))
    const input = {
      kind: "EconomicClockSteps.WithdrawalEligibilityInput",
      label: "withdrawer",
      amount: Constants.WithdrawAmount,
      observationName: "before",
      withdrawalName: "first",
      chains: Chains
    }
    await EconomicClockSteps.runVerifyWithdrawalEligibility(ctx, input, signal)
    Assert.equal(ctx.outputs.assert(EconomicClockSteps.withdrawalKey("first")), row)
    mock.method(WireCollateralTool, "readWithdrawRequests", async () => [row, request(4, 10, 1n, 8)])
    await Assert.rejects(
      EconomicClockSteps.runVerifyWithdrawalEligibility(ctx, input, signal),
      /exactly one queued withdrawal/
    )
  })
})

describe("consensus epoch indices", () => {
  test("each chain's index is taken from its own consensus reading", () => {
    Assert.deepEqual(
      EconomicClockSteps.consensusEpochIndices(reading(4, 10, false, undefined, { [RunningChain]: 3 })),
      { [PausedChain]: 10, [RunningChain]: 3 }
    )
  })

  test("a reading missing a chain's consensus fails", () => {
    Assert.throws(() =>
      EconomicClockSteps.consensusEpochIndices({ ...reading(4, 10), consensus: { [PausedChain]: { epochIndex: 10 } } })
    )
  })
})

describe("withdrawal waits", () => {
  const row = request(4, 10)

  test("waitPassed reads each clock against its own eligibility", () => {
    Assert.equal(EconomicClockSteps.waitPassed(row, reading(5, 12), WithdrawalWait.consensus), true)
    Assert.equal(EconomicClockSteps.waitPassed(row, reading(5, 11), WithdrawalWait.consensus), false)
    Assert.equal(EconomicClockSteps.waitPassed(row, reading(6, 10), WithdrawalWait.economic), true)
    Assert.equal(EconomicClockSteps.waitPassed(row, reading(5, 20), WithdrawalWait.economic), false)
  })

  test("a decided chain short of its index passes the consensus wait, an undecided one holds it", () => {
    const decidedOnly = reading(5, 11, true, undefined, {}, { [PausedChain]: true })
    Assert.equal(EconomicClockSteps.waitPassed(row, decidedOnly, WithdrawalWait.consensus), false)
    Assert.equal(
      EconomicClockSteps.waitPassed(
        row,
        reading(5, 11, true, undefined, {}, { [PausedChain]: true, [RunningChain]: true }),
        WithdrawalWait.consensus
      ),
      true
    )
    Assert.equal(
      EconomicClockSteps.waitPassed(
        row,
        reading(5, 12, true, undefined, { [PausedChain]: 10 }, { [PausedChain]: true }),
        WithdrawalWait.consensus
      ),
      true
    )
  })

  test("consensusDecisions reads each chain's decision from its own consensus reading", () => {
    Assert.deepEqual(
      EconomicClockSteps.consensusDecisions(reading(4, 10, false, undefined, {}, { [RunningChain]: true })),
      { [PausedChain]: false, [RunningChain]: true }
    )
  })

  test("the consensus wait holds until every waited-on chain has passed its guard", () => {
    Assert.equal(
      EconomicClockSteps.waitPassed(row, reading(5, 12, true, undefined, { [PausedChain]: 11 }), WithdrawalWait.consensus),
      false
    )
    Assert.equal(
      EconomicClockSteps.waitPassed(row, reading(5, 12, false, undefined, { [PausedChain]: 12 }), WithdrawalWait.consensus),
      true
    )
  })

  test("held by its economic wait after the consensus guard passed", () => {
    EconomicClockSteps.assertWithdrawalHeld(
      row,
      { reading: reading(5, 12), queued: true, remitClaim: 0n },
      WithdrawalWait.consensus,
      0n
    )
  })

  test("held by its consensus guard after the economic wait passed", () => {
    EconomicClockSteps.assertWithdrawalHeld(
      row,
      { reading: reading(6, 10, true), queued: true, remitClaim: 5n },
      WithdrawalWait.economic,
      5n
    )
  })

  test("a withdrawal that matured on one wait alone fails", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertWithdrawalHeld(
          row,
          { reading: reading(6, 10, true), queued: false, remitClaim: 5n },
          WithdrawalWait.economic,
          5n
        ),
      /matured on its economic wait alone/
    )
  })

  test("a snapshot where both waits had passed shows nothing held", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertWithdrawalHeld(
          row,
          { reading: reading(6, 12), queued: true, remitClaim: 0n },
          WithdrawalWait.consensus,
          0n
        ),
      /economic wait had also passed/
    )
  })

  test("a snapshot taken before its wait passed fails", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertWithdrawalHeld(
          row,
          { reading: reading(5, 11), queued: true, remitClaim: 0n },
          WithdrawalWait.consensus,
          0n
        ),
      /before the consensus wait passed/
    )
  })

  test("a remit claim that moved while held fails", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertWithdrawalHeld(
          row,
          { reading: reading(5, 12), queued: true, remitClaim: 1n },
          WithdrawalWait.consensus,
          0n
        ),
      /remit claim moved/
    )
  })

  describe("a flush held by the economic wait", () => {
    // Eligible at economic epoch 6 and consensus epoch 12 of every chain; the guards passed during economic epoch 4.
    const flushed = { start: reading(4, 12), ticks: [reading(5, 13)] },
      queuedAfter = { reading: reading(5, 13), queued: true, remitClaim: 0n }

    test("the tick after the consensus guard, before the economic wait, left the request queued", () => {
      EconomicClockSteps.assertFlushHeldByEconomicWait(row, flushed, queuedAfter, 0n)
    })

    test("a tick with every chain decided short of its index ran with the consensus guards passed", () => {
      const decided = mapOutpostChains(() => true),
        tick = reading(5, 11, false, undefined, {}, decided)
      EconomicClockSteps.assertFlushHeldByEconomicWait(
        row,
        { start: reading(4, 11, false, undefined, {}, decided), ticks: [tick] },
        { reading: tick, queued: true, remitClaim: 0n },
        0n
      )
    })

    test("a tick at the economic wait missed the window and fails", () => {
      Assert.throws(
        () =>
          EconomicClockSteps.assertFlushHeldByEconomicWait(
            row,
            { start: reading(5, 12), ticks: [reading(6, 14)] },
            { reading: reading(6, 14), queued: true, remitClaim: 0n },
            0n
          ),
        /economic epoch 6, the first seen to open after the consensus guard passed, is at or past eligible_at_economic_epoch 6: no observed tick flushed the queue/
      )
    })

    test("a tick before the consensus guard passed fails", () => {
      Assert.throws(
        () =>
          EconomicClockSteps.assertFlushHeldByEconomicWait(
            row,
            { start: reading(4, 10), ticks: [reading(5, 11)] },
            { reading: reading(5, 11), queued: true, remitClaim: 0n },
            0n
          ),
        /economic epoch 5 opened at consensus .*11.*, before every consensus guard in consensus_waits passed/
      )
    })

    test("a tick with one chain short of its consensus guard fails", () => {
      Assert.throws(
        () =>
          EconomicClockSteps.assertFlushHeldByEconomicWait(
            row,
            { start: reading(4, 12, false, undefined, { [PausedChain]: 11 }), ticks: [reading(5, 13, false, undefined, { [PausedChain]: 11 })] },
            { reading: reading(5, 13, false, undefined, { [PausedChain]: 11 }), queued: true, remitClaim: 0n },
            0n
          ),
        new RegExp(`opened at consensus .*${PausedChain} 11.*before every consensus guard in consensus_waits passed`)
      )
    })

    test("no economic epoch opening fails", () => {
      Assert.throws(
        () => EconomicClockSteps.assertFlushHeldByEconomicWait(row, { start: reading(4, 12), ticks: [] }, queuedAfter, 0n),
        /no economic epoch opened after the consensus guard passed/
      )
    })

    test("a later economic epoch opening before the queue read fails", () => {
      Assert.throws(
        () =>
          EconomicClockSteps.assertFlushHeldByEconomicWait(
            row,
            flushed,
            { reading: reading(6, 14), queued: false, remitClaim: Constants.WithdrawAmount },
            0n
          ),
        /economic epoch 6 opened before the queue was read/
      )
    })

    test("a request the flush matured fails", () => {
      Assert.throws(
        () =>
          EconomicClockSteps.assertFlushHeldByEconomicWait(row, flushed, { ...queuedAfter, queued: false }, 0n),
        /matured on its consensus wait alone/
      )
    })

    test("a remit claim the flush credited fails", () => {
      Assert.throws(
        () =>
          EconomicClockSteps.assertFlushHeldByEconomicWait(
            row,
            flushed,
            { ...queuedAfter, remitClaim: Constants.WithdrawAmount },
            0n
          ),
        /remit claim moved/
      )
    })

    test("the verify reads the queue after the tick and asserts it against the observation", async () => {
      const step = EconomicClockSteps.planVerifyFlushHeldByEconomicWait(
          "Sysio",
          "held-by-economic-wait",
          "held",
          {},
          "withdrawer",
          "first",
          "flush",
          0n
        ),
        ctx = {
          config: { economicEpochDurationSec: 120, outpostEpochDurationSec: ConsensusDurations },
          outputs: new OutputStore()
            .set(EconomicClockSteps.withdrawalKey("first"), row)
            .set(WireEconomicClockTool.observationKey("flush"), flushed),
          keyStore: { assertOperator: () => ({ account: "withdrawer" }) }
        },
        queue = [row]
      Assert.equal(step.runner, EconomicClockSteps.runVerifyFlushHeldByEconomicWait)
      Assert.deepEqual(step.input, {
        kind: "EconomicClockSteps.FlushHeldByEconomicWaitInput",
        label: "withdrawer",
        withdrawalName: "first",
        observationName: "flush",
        remitClaim: 0n
      })
      mock.method(WireEconomicClockTool, "readReading", async () => reading(5, 13))
      mock.method(WireCollateralTool, "readWithdrawRequests", async () => queue)
      mock.method(WireCollateralTool, "readRemitClaim", async () => 0n)
      await step.runner(ctx, step.input, signal)
      queue.pop()
      await Assert.rejects(step.runner(ctx, step.input, signal), /matured on its consensus wait alone/)
    })
  })

  /** The snapshot as the economic wait passed: `value` read, the request `queued` or not. */
  const flushSnapshot = (value, queued = false) => ({ reading: value, queued, remitClaim: Constants.WithdrawAmount })

  test("matured only when the flush snapshot shows it out of the queue with both waits passed", () => {
    EconomicClockSteps.assertWithdrawalMatured(row, flushSnapshot(reading(6, 12)))
    Assert.throws(
      () => EconomicClockSteps.assertWithdrawalMatured(row, flushSnapshot(reading(6, 12), true)),
      /still queued when its economic wait passed/
    )
    Assert.throws(
      () => EconomicClockSteps.assertWithdrawalMatured(row, flushSnapshot(reading(6, 11))),
      /before its consensus wait passed/
    )
    Assert.throws(
      () => EconomicClockSteps.assertWithdrawalMatured(row, flushSnapshot(reading(5, 12))),
      /before its economic wait passed/
    )
  })

  test("a chain short of its index passes at the flush snapshot when its epoch was decided there", () => {
    const decided = { [PausedChain]: true, [RunningChain]: true }
    EconomicClockSteps.assertWithdrawalMatured(row, flushSnapshot(reading(6, 11, false, undefined, {}, decided)))
  })

  test("the matured verify asserts the stored economic-wait snapshot, not a later reading", async () => {
    const step = EconomicClockSteps.planVerifyWithdrawalMatured("Sysio", "flushed", "probe", {}, "first"),
      outputs = new OutputStore()
        .set(EconomicClockSteps.withdrawalKey("first"), row)
        .set(EconomicClockSteps.withdrawalSnapshotKey("first", WithdrawalWait.economic), flushSnapshot(reading(6, 12))),
      read = mock.method(WireEconomicClockTool, "readReading", async () => reading(6, 11))
    Assert.equal(step.runner, EconomicClockSteps.runVerifyWithdrawalMatured)
    Assert.deepEqual(step.input, { kind: "EconomicClockSteps.WithdrawalMaturedInput", withdrawalName: "first" })
    await EconomicClockSteps.runVerifyWithdrawalMatured({ outputs }, step.input, signal)
    Assert.equal(read.mock.calls.length, 0)
    outputs.set(
      EconomicClockSteps.withdrawalSnapshotKey("first", WithdrawalWait.economic),
      flushSnapshot(reading(6, 12), true)
    )
    await Assert.rejects(
      EconomicClockSteps.runVerifyWithdrawalMatured({ outputs }, step.input, signal),
      /still queued/
    )
  })

  test("deadlines cover the wait's epochs plus the epoch of the request", () => {
    const config = { economicEpochDurationSec: 120, outpostEpochDurationSec: ConsensusDurations }
    Assert.equal(EconomicClockSteps.withdrawalWaitDeadlineMs(config, WithdrawalWait.economic), 3 * 150_000)
    Assert.equal(EconomicClockSteps.withdrawalWaitDeadlineMs(config, WithdrawalWait.consensus), 3 * 90_000)
    Assert.equal(
      EconomicClockSteps.withdrawalWaitDeadlineMs(
        { ...config, outpostEpochDurationSec: { ...ConsensusDurations, [RunningChain]: 120 } },
        WithdrawalWait.consensus
      ),
      3 * 150_000
    )
    Assert.equal(
      EconomicClockSteps.withdrawalWaitStepTimeoutMs(config, WithdrawalWait.consensus),
      3 * 90_000 + 30_000
    )
  })

  test("the await stores the first consistent snapshot at which the wait passed", async () => {
    const readings = [reading(5, 11), reading(5, 11), reading(5, 12), reading(5, 12)],
      ctx = {
        config: { economicEpochDurationSec: 120, outpostEpochDurationSec: ConsensusDurations },
        outputs: new OutputStore().set(EconomicClockSteps.withdrawalKey("first"), row),
        keyStore: { assertOperator: () => ({ account: "withdrawer" }) }
      }
    mock.method(WireEconomicClockTool, "readReading", async () => readings.shift())
    mock.method(WireCollateralTool, "readWithdrawRequests", async () => [row])
    mock.method(WireCollateralTool, "readRemitClaim", async () => 0n)
    await EconomicClockSteps.runAwaitWithdrawalWaitPassed(
      ctx,
      {
        kind: "EconomicClockSteps.AwaitWithdrawalWaitInput",
        label: "withdrawer",
        withdrawalName: "first",
        wait: WithdrawalWait.consensus
      },
      signal
    )
    Assert.deepEqual(
      ctx.outputs.assert(EconomicClockSteps.withdrawalSnapshotKey("first", WithdrawalWait.consensus)),
      { reading: reading(5, 12), queued: true, remitClaim: 0n }
    )
  })

  test("the await skips a snapshot whose decisions changed between its two readings", async () => {
    const undecided = reading(5, 11),
      decided = reading(5, 11, false, undefined, {}, { [PausedChain]: true, [RunningChain]: true }),
      readings = [decided, undecided, decided, decided],
      ctx = {
        config: { economicEpochDurationSec: 120, outpostEpochDurationSec: ConsensusDurations },
        outputs: new OutputStore().set(EconomicClockSteps.withdrawalKey("first"), row),
        keyStore: { assertOperator: () => ({ account: "withdrawer" }) }
      }
    mock.method(WireEconomicClockTool, "readReading", async () => readings.shift())
    mock.method(WireCollateralTool, "readWithdrawRequests", async () => [row])
    mock.method(WireCollateralTool, "readRemitClaim", async () => 0n)
    await EconomicClockSteps.runAwaitWithdrawalWaitPassed(
      ctx,
      {
        kind: "EconomicClockSteps.AwaitWithdrawalWaitInput",
        label: "withdrawer",
        withdrawalName: "first",
        wait: WithdrawalWait.consensus
      },
      signal
    )
    Assert.equal(readings.length, 0)
    Assert.deepEqual(
      ctx.outputs.assert(EconomicClockSteps.withdrawalSnapshotKey("first", WithdrawalWait.consensus)),
      { reading: decided, queued: true, remitClaim: 0n }
    )
  })
})

describe("a paused chain's decided epoch", () => {
  const row = request(4, 10),
    headMs = GridStartMs + 3 * EconomicMs + LagMs,
    config = { economicEpochDurationSec: 120, outpostEpochDurationSec: ConsensusDurations }

  /** A reading at `headMs` whose paused chain is decided (when `decided`) and idle unless it has traffic. */
  function trafficReading(hasTraffic, decided = true) {
    const value = reading(4, 10, true, headMs, {}, { [PausedChain]: decided })
    return hasTraffic
      ? {
          ...value,
          consensus: {
            ...value.consensus,
            [PausedChain]: {
              ...value.consensus[PausedChain],
              trafficSinceMs: headMs,
              dueAtMs: headMs + ConsensusSec * 1_000
            }
          }
        }
      : value
  }

  test("decidedAndIdle holds only for a decided epoch on a chain with no traffic", () => {
    Assert.equal(EconomicClockSteps.decidedAndIdle(trafficReading(false), PausedChain), true)
    Assert.equal(EconomicClockSteps.decidedAndIdle(trafficReading(true), PausedChain), false)
    Assert.equal(EconomicClockSteps.decidedAndIdle(trafficReading(false, false), PausedChain), false)
  })

  test("the decided-epoch await spans its epochs of the awaited chain", () => {
    Assert.equal(EconomicClockSteps.epochDecidedDeadlineMs(config, PausedChain), Constants.DecidedEpochAwaitEpochs * 90_000)
    Assert.equal(
      EconomicClockSteps.epochDecidedDeadlineMs(
        { ...config, outpostEpochDurationSec: { ...ConsensusDurations, [PausedChain]: 120 } },
        PausedChain
      ),
      Constants.DecidedEpochAwaitEpochs * 150_000
    )
    Assert.equal(
      EconomicClockSteps.epochDecidedStepTimeoutMs(config, PausedChain),
      Constants.DecidedEpochAwaitEpochs * 90_000 + 30_000
    )
  })

  test("the decided-epoch await polls until the chain's epoch is decided and the chain idle", async () => {
    const readings = [trafficReading(false, false), trafficReading(true), trafficReading(false)],
      step = EconomicClockSteps.planAwaitEpochDecided("Sysio", "await-decided", "probe", {}, PausedChain)
    Assert.equal(step.runner, EconomicClockSteps.runAwaitEpochDecided)
    Assert.deepEqual(step.input, { kind: "EconomicClockSteps.AwaitEpochDecidedInput", chain: PausedChain })
    mock.method(WireEconomicClockTool, "readReading", async () => readings.shift())
    await EconomicClockSteps.runAwaitEpochDecided({ config }, step.input, signal)
    Assert.equal(readings.length, 0)
  })

  test("an aborted decided-epoch await reads nothing", async () => {
    const read = mock.method(WireEconomicClockTool, "readReading", async () => trafficReading(false))
    await Assert.rejects(
      EconomicClockSteps.runAwaitEpochDecided(
        { config },
        { kind: "EconomicClockSteps.AwaitEpochDecidedInput", chain: PausedChain },
        AbortSignal.abort()
      )
    )
    Assert.equal(read.mock.calls.length, 0)
  })

  /** The snapshot as the economic wait passed: the paused chain held at `index`, `decided`, `paused`. */
  function releasedSnapshot({ index = 10, decided = true, paused = true, queued = false, remitClaim = 2n } = {}) {
    const value = reading(6, 13, true, undefined, { [PausedChain]: index }, { [PausedChain]: decided })
    return {
      reading: {
        ...value,
        consensus: { ...value.consensus, [PausedChain]: { ...value.consensus[PausedChain], paused } }
      },
      queued,
      remitClaim
    }
  }

  const before = reading(4, 10, true)

  test("released on its economic wait while the paused chain stood on its decided epoch", () => {
    EconomicClockSteps.assertReleasedOnDecidedEpoch(row, before, releasedSnapshot(), PausedChain, 2n)
  })

  test("a request still queued, or a claim without it, fails", () => {
    Assert.throws(
      () => EconomicClockSteps.assertReleasedOnDecidedEpoch(row, before, releasedSnapshot({ queued: true }), PausedChain, 2n),
      /still queued when its economic wait passed/
    )
    Assert.throws(
      () => EconomicClockSteps.assertReleasedOnDecidedEpoch(row, before, releasedSnapshot({ remitClaim: 1n }), PausedChain, 2n),
      /does not hold the matured withdrawal/
    )
  })

  test("a chain that resumed, was undecided or moved fails", () => {
    Assert.throws(
      () => EconomicClockSteps.assertReleasedOnDecidedEpoch(row, before, releasedSnapshot({ paused: false }), PausedChain, 2n),
      /no longer paused/
    )
    Assert.throws(
      () => EconomicClockSteps.assertReleasedOnDecidedEpoch(row, before, releasedSnapshot({ decided: false }), PausedChain, 2n),
      /was not decided/
    )
    Assert.throws(
      () => EconomicClockSteps.assertReleasedOnDecidedEpoch(row, reading(4, 9, true), releasedSnapshot(), PausedChain, 2n),
      /moved from epoch 9/
    )
  })

  test("a chain that reached the request's epoch for it shows no decision releasing it", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertReleasedOnDecidedEpoch(
          row,
          reading(4, 12, true),
          releasedSnapshot({ index: 12 }),
          PausedChain,
          2n
        ),
      /not short of the request's epoch 12/
    )
  })

  test("a snapshot taken before the economic wait passed fails", () => {
    const early = releasedSnapshot()
    Assert.throws(
      () =>
        EconomicClockSteps.assertReleasedOnDecidedEpoch(
          row,
          before,
          { ...early, reading: { ...early.reading, economicEpochIndex: 5 } },
          PausedChain,
          2n
        ),
      /before the economic wait passed/
    )
  })

  test("the release verify asserts the stored request, reading and economic-wait snapshot", async () => {
    const step = EconomicClockSteps.planVerifyReleasedOnDecidedEpoch(
        "Sysio",
        "released",
        "probe",
        {},
        "second",
        PausedChain,
        "before-second",
        2n
      ),
      outputs = new OutputStore()
        .set(EconomicClockSteps.withdrawalKey("second"), row)
        .set(WireEconomicClockTool.observationKey("before-second"), { start: before, ticks: [] })
        .set(EconomicClockSteps.withdrawalSnapshotKey("second", WithdrawalWait.economic), releasedSnapshot())
    Assert.equal(step.runner, EconomicClockSteps.runVerifyReleasedOnDecidedEpoch)
    await EconomicClockSteps.runVerifyReleasedOnDecidedEpoch({ outputs }, step.input, signal)
    outputs.set(
      EconomicClockSteps.withdrawalSnapshotKey("second", WithdrawalWait.economic),
      releasedSnapshot({ queued: true })
    )
    await Assert.rejects(
      EconomicClockSteps.runVerifyReleasedOnDecidedEpoch({ outputs }, step.input, signal),
      /still queued/
    )
  })
})

describe("treasury", () => {
  test("spendable WIRE is the balance less the pay owed and the batch emission settling", () => {
    Assert.equal(EconomicClockSteps.spendableWire(1_000n, 300n, 200n), 500n)
    Assert.equal(EconomicClockSteps.spendableWire(100n, 300n, 0n), -200n)
  })

  /** A context whose treasury reads report `balance`, `owed` and `unsettled`. */
  function treasuryContext(balance, owed, unsettled) {
    mock.method(Steps.contracts.sysio.system, "readOutstandingPay", async () => owed)
    mock.method(Steps.contracts.sysio.system, "readT5State", async () => t5(1, 0n, 1, 0n, unsettled))
    return { outputs: new OutputStore(), wire: { getWireBalance: async () => balance } }
  }

  test("the drain moves every unit of spendable WIRE to the holder and records it", async () => {
    const ctx = treasuryContext(1_000n, 100n, 50n),
      transfer = mock.method(Steps.contracts.sysio.token, "runTransfer", async () => {})
    await EconomicClockSteps.runDrainSpendableWire(
      ctx,
      { kind: "EconomicClockSteps.TreasuryTransferInput", holder: Constants.TreasuryHolder },
      signal
    )
    Assert.equal(transfer.mock.calls.length, 1)
    Assert.deepEqual(transfer.mock.calls[0].arguments[1], {
      kind: "TokenContractSteps.TransferInput",
      data: {
        from: "sysio",
        to: Constants.TreasuryHolder,
        quantity: formatWireAsset(850n),
        memo: Constants.DrainMemo
      }
    })
    Assert.equal(ctx.outputs.assert(Constants.DrainedWire), 850n)
  })

  test("the drain refuses a treasury with nothing spendable and transfers nothing", async () => {
    const ctx = treasuryContext(100n, 100n, 0n),
      transfer = mock.method(Steps.contracts.sysio.token, "runTransfer", async () => {})
    await Assert.rejects(
      EconomicClockSteps.runDrainSpendableWire(
        ctx,
        { kind: "EconomicClockSteps.TreasuryTransferInput", holder: Constants.TreasuryHolder },
        signal
      ),
      /no spendable WIRE/
    )
    Assert.equal(transfer.mock.calls.length, 0)
  })

  test("the refund returns exactly the drained WIRE to sysio", async () => {
    const ctx = { outputs: new OutputStore().set(Constants.DrainedWire, 850n) },
      transfer = mock.method(Steps.contracts.sysio.token, "runTransfer", async () => {})
    await EconomicClockSteps.runRefundSpendableWire(
      ctx,
      { kind: "EconomicClockSteps.TreasuryTransferInput", holder: Constants.TreasuryHolder },
      signal
    )
    Assert.deepEqual(transfer.mock.calls[0].arguments[1].data, {
      from: Constants.TreasuryHolder,
      to: "sysio",
      quantity: formatWireAsset(850n),
      memo: Constants.RefundMemo
    })
  })

  test("the drained verify passes at no spendable WIRE and fails with any left", async () => {
    await EconomicClockSteps.runVerifySpendableWireDrained(treasuryContext(100n, 100n, 0n), null, signal)
    mock.restoreAll()
    await Assert.rejects(
      EconomicClockSteps.runVerifySpendableWireDrained(treasuryContext(101n, 100n, 0n), null, signal),
      /still has 1 spendable WIRE/
    )
  })
})

describe("emissions hold", () => {
  const hold = {
    blockLog: blockRow(20, 20, 500n),
    t5: t5(20, 500n, 20),
    reading: reading(20, 40),
    envelopeLogTip: 100n
  }

  test("the reason spelled either way is BALANCE_INSUFFICIENT", () => {
    Assert.equal(EconomicClockSteps.isBalanceInsufficient(blockRow(1, 1, 1n)), true)
    Assert.equal(
      EconomicClockSteps.isBalanceInsufficient({
        ...blockRow(1, 1, 1n),
        reason: "EMISSIONS_BLOCK_REASON_BALANCE_INSUFFICIENT"
      }),
      true
    )
    Assert.equal(
      EconomicClockSteps.isBalanceInsufficient(
        blockRow(1, 1, 1n, BlockReason.EMISSIONS_BLOCK_REASON_TREASURY_EXHAUSTED)
      ),
      false
    )
  })

  test("a hold for want of WIRE that still accrued passes", () => {
    EconomicClockSteps.assertEmissionsHeld(hold, [payment(19, 5)])
  })

  test("another reason fails", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertEmissionsHeld(
          { ...hold, blockLog: blockRow(20, 20, 500n, BlockReason.EMISSIONS_BLOCK_REASON_TREASURY_EXHAUSTED) },
          []
        ),
      /the hold's reason/
    )
  })

  test("a treasury that could have paid fails", () => {
    Assert.throws(
      () => EconomicClockSteps.assertEmissionsHeld({ ...hold, blockLog: { ...hold.blockLog, sysio_balance: "500" } }, []),
      /enough for the attempted/
    )
  })

  test("a held epoch that did not accrue the attempted total fails", () => {
    Assert.throws(
      () => EconomicClockSteps.assertEmissionsHeld({ ...hold, t5: t5(20, 499n, 20) }, []),
      /did not accrue the period total/
    )
  })

  test("a held period that began before the first blocked epoch fails", () => {
    Assert.throws(
      () => EconomicClockSteps.assertEmissionsHeld({ ...hold, t5: t5(20, 500n, 19) }, []),
      /does not begin at the first blocked/
    )
  })

  test("a held epoch that paid fails", () => {
    Assert.throws(() => EconomicClockSteps.assertEmissionsHeld(hold, [payment(20, 6)]), /a held economic epoch paid/)
  })

  test("the envelope log tip is its highest id", () => {
    Assert.equal(EconomicClockSteps.envelopeLogTip([]), 0n)
    Assert.equal(
      EconomicClockSteps.envelopeLogTip([envelope(3, 1, 2, 1), envelope(9, 2, 1, 1), envelope(4, 1, 3, 1)]),
      9n
    )
  })

  test("a round trip is the depot's envelope out and the outpost's back at one epoch, past the tip", () => {
    const log = [
      envelope(100, ChainKind.CHAIN_KIND_WIRE, ChainKind.CHAIN_KIND_EVM, 41),
      envelope(101, ChainKind.CHAIN_KIND_WIRE, ChainKind.CHAIN_KIND_EVM, 42),
      envelope(102, "CHAIN_KIND_EVM", "CHAIN_KIND_WIRE", 42),
      envelope(103, ChainKind.CHAIN_KIND_WIRE, ChainKind.CHAIN_KIND_SVM, 42)
    ]
    Assert.equal(EconomicClockSteps.findEnvelopeRoundTrip(log, ChainKind.CHAIN_KIND_EVM, 100n), 42)
    Assert.equal(EconomicClockSteps.findEnvelopeRoundTrip(log, ChainKind.CHAIN_KIND_SVM, 100n), undefined)
    Assert.equal(EconomicClockSteps.findEnvelopeRoundTrip(log, ChainKind.CHAIN_KIND_EVM, 101n), undefined)
  })

  test("the round-trip await waits for both outposts", async () => {
    const pages = [
        [envelope(101, ChainKind.CHAIN_KIND_WIRE, ChainKind.CHAIN_KIND_EVM, 42), envelope(102, ChainKind.CHAIN_KIND_EVM, ChainKind.CHAIN_KIND_WIRE, 42)],
        [
          envelope(101, ChainKind.CHAIN_KIND_WIRE, ChainKind.CHAIN_KIND_EVM, 42),
          envelope(102, ChainKind.CHAIN_KIND_EVM, ChainKind.CHAIN_KIND_WIRE, 42),
          envelope(103, ChainKind.CHAIN_KIND_WIRE, ChainKind.CHAIN_KIND_SVM, 42),
          envelope(104, ChainKind.CHAIN_KIND_SVM, ChainKind.CHAIN_KIND_WIRE, 42)
        ]
      ],
      ctx = {
        outputs: new OutputStore().set(EconomicClockSteps.holdKey("held"), hold),
        wire: { getSysioContract: () => ({ tables: { envlog: { queryAll: async () => pages.shift() } } }) }
      },
      idle = mapOutpostChains(() => ({ current_epoch_index: 9, due_at: "1970-01-01T00:00:00.000", is_paused: false }))
    mock.method(Steps.contracts.sysio.epoch, "readEpochStates", async () => idle)
    const push = mock.method(Steps.contracts.sysio.epoch, "runNotetraffic", async () => undefined)
    await EconomicClockSteps.runAwaitEnvelopeRoundTrip(
      ctx,
      { kind: "EconomicClockSteps.HoldInput", holdName: "held" },
      signal
    )
    Assert.equal(pages.length, 0)
    // Nothing is queued during the hold: the missing Solana round trip kept every idle chain due once.
    Assert.deepEqual(
      push.mock.calls.map(call => call.arguments[1].data.chain_code),
      OutpostChainCodenames
    )
  })

  describe("held across an observation", () => {
    const observation = { start: reading(21, 42), ticks: [reading(22, 44)] },
      ledger = { t5: t5(22, 1_500n, 20), blockLog: [blockRow(20, 22, 1_500n)] }

    test("one episode holding every epoch while consensus advanced passes", () => {
      EconomicClockSteps.assertEmissionsHeldAcross(hold, observation, ledger, [], ConsensusDurations)
    })

    test("a closed episode fails", () => {
      Assert.throws(
        () => EconomicClockSteps.assertEmissionsHeldAcross(hold, observation, { ...ledger, blockLog: [] }, [], ConsensusDurations),
        /episode closed/
      )
    })

    test("a new episode fails", () => {
      Assert.throws(
        () =>
          EconomicClockSteps.assertEmissionsHeldAcross(
            hold,
            observation,
            { ...ledger, blockLog: [blockRow(21, 22, 1_500n)] },
            [],
            ConsensusDurations
          ),
        /another block episode replaced/
      )
    })

    test("an epoch inside the hold that was not held fails", () => {
      Assert.throws(
        () =>
          EconomicClockSteps.assertEmissionsHeldAcross(
            hold,
            observation,
            { ...ledger, blockLog: [{ ...blockRow(20, 22, 1_500n), blocked_epochs: 2 }] },
            [],
            ConsensusDurations
          ),
        /was not held/
      )
    })

    test("a period that stopped accruing fails", () => {
      Assert.throws(
        () =>
          EconomicClockSteps.assertEmissionsHeldAcross(
            hold,
            observation,
            { t5: t5(22, 500n, 20), blockLog: [blockRow(20, 22, 500n)] },
            [],
            ConsensusDurations
          ),
        /stopped accruing/
      )
    })

    test("a held epoch that paid fails", () => {
      Assert.throws(
        () => EconomicClockSteps.assertEmissionsHeldAcross(hold, observation, ledger, [payment(21, 6)], ConsensusDurations),
        /a held economic epoch paid/
      )
    })

    test("consensus that stood still fails", () => {
      Assert.throws(
        () =>
          EconomicClockSteps.assertEmissionsHeldAcross(
            hold,
            { start: reading(21, 40), ticks: [reading(22, 40)] },
            ledger,
            [],
            ConsensusDurations
          ),
        /consensus advanced 0 epoch/
      )
    })
  })
})

describe("emissions release", () => {
  const hold = {
      blockLog: blockRow(20, 20, 500n),
      t5: t5(20, 500n, 20),
      reading: reading(20, 40),
      envelopeLogTip: 100n
    },
    heldBefore = { t5: t5(22, 1_500n, 20, 500n), blockLog: [blockRow(20, 22, 1_500n)] },
    paidAt = { t5: t5(23, 0n, 24, 490n), blockLog: [] },
    // The bootstrap's emitcfg: 40% compute, 20% capex, 10% governance.
    emissionConfig = ClusterConstants.EMISSION_CONFIG_DEFAULTS,
    // floor(1,990 × 4,000 / 10,000), floor(1,990 × 2,000 / 10,000), floor(1,990 × 1,000 / 10,000).
    payout = { ...payment(23, 6, 1_990n, 796n), capex_amount: "398", governance_amount: "199" }

  test("releaseOf waits until the ledger after the payout is read", () => {
    Assert.equal(EconomicClockSteps.releaseOf(payout, new Map([[22, heldBefore]])), null)
  })

  test("releaseOf returns the payout and the ledger around it", () => {
    Assert.deepEqual(
      EconomicClockSteps.releaseOf(payout, new Map([[22, heldBefore], [23, paidAt]])),
      { payout, heldBefore, paidAt }
    )
  })

  test("releaseOf refuses a payout whose surrounding ledger was missed", () => {
    Assert.throws(
      () => EconomicClockSteps.releaseOf(payout, new Map([[22, heldBefore], [24, paidAt]])),
      /was not read before the next tick/
    )
    Assert.throws(
      () => EconomicClockSteps.releaseOf(payout, new Map([[23, paidAt]])),
      /was not read before the next tick/
    )
  })

  test("a payout of the whole held period plus its own share, at the configured splits, passes", () => {
    EconomicClockSteps.assertEmissionsReleased(hold, { payout, heldBefore, paidAt }, emissionConfig)
  })

  test("a payout short of the held accrual fails", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertEmissionsReleased(
          hold,
          { payout: payment(23, 6, 1_500n), heldBefore, paidAt },
          emissionConfig
        ),
      /held period's accrual plus the paying epoch's share/
    )
  })

  test("a payout that spent nothing, with no allocations, fails though its total is the whole period", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertEmissionsReleased(
          hold,
          {
            payout: { ...payout, compute_amount: "0", capex_amount: "0", governance_amount: "0" },
            heldBefore,
            paidAt
          },
          emissionConfig
        ),
      /compute_amount 0 is not compute_bps of total_emission 1990/
    )
  })

  test("a payout with a split other than the configured one fails", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertEmissionsReleased(
          hold,
          { payout: { ...payout, capex_amount: "397" }, heldBefore, paidAt },
          emissionConfig
        ),
      /capex_amount 397 is not capex_bps of total_emission 1990/
    )
    Assert.throws(
      () =>
        EconomicClockSteps.assertEmissionsReleased(
          hold,
          { payout, heldBefore, paidAt },
          { ...emissionConfig, governance_bps: 1_500 }
        ),
      /governance_amount 199 is not governance_bps of total_emission 1990/
    )
  })

  test("an episode still open after the payout fails", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertEmissionsReleased(
          hold,
          { payout, heldBefore, paidAt: { ...paidAt, blockLog: [blockRow(20, 23, 1n)] } },
          emissionConfig
        ),
      /still open after the payout/
    )
  })

  test("a payout that skipped the epoch after the last held one fails", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertEmissionsReleased(
          hold,
          { payout: payment(24, 6, 1_990n), heldBefore, paidAt },
          emissionConfig
        ),
      /not the economic epoch after the last held one/
    )
  })

  test("a payout that left emission pending fails", () => {
    Assert.throws(
      () =>
        EconomicClockSteps.assertEmissionsReleased(
          hold,
          { payout, heldBefore, paidAt: { ...paidAt, t5: t5(23, 1n, 24, 490n) } },
          emissionConfig
        ),
      /left emission pending/
    )
  })

  test("the release verify asserts the stored release against the live emitcfg", async () => {
    const ctx = {
        outputs: new OutputStore()
          .set(EconomicClockSteps.holdKey("held"), hold)
          .set(EconomicClockSteps.releaseKey("refunded"), { payout, heldBefore, paidAt })
      },
      input = { kind: "EconomicClockSteps.ReleaseInput", holdName: "held", releaseName: "refunded" }
    mock.method(Steps.contracts.sysio.system, "readEmissionConfig", async () => emissionConfig)
    await EconomicClockSteps.runVerifyEmissionsReleased(ctx, input, signal)
    mock.method(Steps.contracts.sysio.system, "readEmissionConfig", async () => ({
      ...emissionConfig,
      compute_bps: 5_000
    }))
    await Assert.rejects(
      EconomicClockSteps.runVerifyEmissionsReleased(ctx, input, signal),
      /compute_amount 796 is not compute_bps of total_emission 1990/
    )
  })

  test("the release await records the ledger by tick and returns once the payout's ledger is in", async () => {
    const polls = [
        { t5: [heldBefore.t5, heldBefore.t5], blockLog: heldBefore.blockLog, epochLog: [payment(19, 5)] },
        { t5: [paidAt.t5, paidAt.t5], blockLog: [], epochLog: [payment(19, 5), payout] }
      ],
      t5Reads = polls.flatMap(poll => poll.t5),
      ctx = {
        config: { economicEpochDurationSec: 120 },
        outputs: new OutputStore().set(EconomicClockSteps.holdKey("held"), hold)
      }
    mock.method(Steps.contracts.sysio.system, "readT5State", async () => t5Reads.shift())
    mock.method(Steps.contracts.sysio.epoch, "readBlockLog", async () => polls[0].blockLog)
    mock.method(Steps.contracts.sysio.system, "readEpochLog", async () => polls.shift().epochLog)
    await EconomicClockSteps.runAwaitEmissionsReleased(
      ctx,
      { kind: "EconomicClockSteps.ReleaseInput", holdName: "held", releaseName: "refunded" },
      signal
    )
    const release = ctx.outputs.assert(EconomicClockSteps.releaseKey("refunded"))
    Assert.equal(release.payout, payout)
    Assert.equal(release.heldBefore.t5, heldBefore.t5)
    Assert.equal(release.paidAt.t5, paidAt.t5)
    EconomicClockSteps.assertEmissionsReleased(hold, release, emissionConfig)
  })
})

test("the cord verify compares the pulled flag both ways", async () => {
  const { WireSyndicationTool } = require("@wireio/cluster-tool")
  mock.method(WireSyndicationTool, "readCord", async () => ({ pulled: true, reason: Constants.AndonReason }))
  await EconomicClockSteps.runVerifyCord({}, { kind: "EconomicClockSteps.CordInput", pulled: true }, signal)
  await Assert.rejects(
    EconomicClockSteps.runVerifyCord({}, { kind: "EconomicClockSteps.CordInput", pulled: false }, signal),
    /cord is pulled/
  )
})
