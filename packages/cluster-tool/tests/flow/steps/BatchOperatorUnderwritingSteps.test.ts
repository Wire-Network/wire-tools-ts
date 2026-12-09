import { AttestationType, OperatorType, TokenAmount } from "@wireio/opp-typescript-models"
import { KeyType, SlugName, SysioContracts } from "@wireio/sdk-core"
import { Constants } from "@wireio/cluster-tool/Constants"
import { ClusterConfigProvider } from "@wireio/cluster-tool/config"
import {
  BatchOperatorUnderwritingSteps,
  SyndicationScenario
} from "@wireio/cluster-tool/flow"
import {
  ClusterBuild,
  type ClusterBuildPhase,
  type ClusterBuildStep,
  outputKey,
  Steps
} from "@wireio/cluster-tool/orchestration"
import { Report } from "@wireio/cluster-tool/report"
import { EthereumSyndicationTool } from "@wireio/cluster-tool/tools/ethereum"
import { SolanaLiqSyndicationTool } from "@wireio/cluster-tool/tools/solana"
import { WireSyndicationTool } from "@wireio/cluster-tool/tools/wire"
import { fixtureContext } from "../../config/clusterBuildContextFixture.js"
import { bondRequestRow, bondRow, syndEnvelopeRow } from "../../tools/wire/syndicationRowFixture.js"

/** A context of three batch operators, `funded` of them funded, under a `cap`. */
function underwritingContext(funded: number, cap = 10_000_000_000n) {
  const ctx = fixtureContext()
  Constants.batchOperatorLabels(3).forEach((label, index) =>
    ctx.keyStore.setOperator({
      label,
      publicationLabel: label,
      account: `acct.op${index}`,
      type: OperatorType.BATCH,
      wire: { type: KeyType.K1, publicKey: "PUB", privateKey: "PVT" }
    })
  )
  return {
    ...ctx,
    keyStore: ctx.keyStore,
    outputs: ctx.outputs,
    config: {
      ...ctx.config,
      batchOperatorCount: 3,
      batchOperatorUnderwriting: {
        fundedOperatorCount: funded,
        maxExposure: [
          TokenAmount.create({
            tokenCode: BigInt(SlugName.from("LIQSOL")),
            amount: cap
          })
        ]
      }
    }
  } as unknown as ReturnType<typeof fixtureContext>
}

afterEach(() => jest.restoreAllMocks())

describe("BatchOperatorUnderwritingSteps operators and cap", () => {
  it("splits the operators into the funded prefix and the unfunded rest", () => {
    const ctx = underwritingContext(1)
    expect(BatchOperatorUnderwritingSteps.batchOperatorAccounts(ctx)).toEqual([
      "acct.op0",
      "acct.op1",
      "acct.op2"
    ])
    expect(BatchOperatorUnderwritingSteps.fundedOperatorAccounts(ctx)).toEqual([
      "acct.op0"
    ])
    expect(
      BatchOperatorUnderwritingSteps.unfundedOperatorAccounts(ctx)
    ).toEqual(["acct.op1", "acct.op2"])
    expect(
      BatchOperatorUnderwritingSteps.unfundedOperatorAccounts(
        underwritingContext(3)
      )
    ).toEqual([])
  })

  it("reads the LIQSOL cap the daemons run with", () => {
    expect(
      BatchOperatorUnderwritingSteps.maxExposure(
        underwritingContext(1, 2_010_000_000n)
      )
    ).toBe(2_010_000_000n)
    expect(
      ClusterConfigProvider.DefaultBatchUnderwriterMaxExposure.tokenCode
    ).toBe(SyndicationScenario.TokenCode)
  })

  it("selects the token's own cap and refuses an uncovered token", () => {
    const ctx = underwritingContext(1)
    ctx.config.batchOperatorUnderwriting.maxExposure.push(
      TokenAmount.create({
        tokenCode: BigInt(SlugName.from("LIQETH")),
        amount: 3_000_000_000n
      })
    )
    expect(BatchOperatorUnderwritingSteps.maxExposure(ctx, "LIQETH")).toBe(
      3_000_000_000n
    )
    expect(BatchOperatorUnderwritingSteps.maxExposure(ctx, "LIQSOL")).toBe(
      10_000_000_000n
    )
    expect(() =>
      BatchOperatorUnderwritingSteps.maxExposure(ctx, "UNKNOWN")
    ).toThrow(/no UNKNOWN exposure cap/)
  })

  it("refuses a relay-only cluster", () => {
    const ctx = fixtureContext()
    expect(() =>
      BatchOperatorUnderwritingSteps.fundedOperatorAccounts(ctx)
    ).toThrow(/do not underwrite/)
    expect(() => BatchOperatorUnderwritingSteps.maxExposure(ctx)).toThrow(
      /do not underwrite/
    )
  })

  it("asserts the unfunded operators hold nothing", async () => {
    const ctx = underwritingContext(1),
      read = jest
        .spyOn(SyndicationScenario, "readBalance")
        .mockResolvedValue(0n)
    await BatchOperatorUnderwritingSteps.assertUnfundedHoldNothing(ctx)
    expect(read.mock.calls.map(([, account]) => account)).toEqual([
      "acct.op1",
      "acct.op2"
    ])
    read.mockResolvedValue(1n)
    await expect(
      BatchOperatorUnderwritingSteps.assertUnfundedHoldNothing(ctx)
    ).rejects.toThrow(/unfunded batch operator acct.op1 holds LIQSOL/)
  })

  it("lists a plan's requests in issue order", () => {
    const key = (name: string) => outputKey<number>(name, name),
      plan = {
        firstRequest: key("a"),
        secondRequest: key("b"),
        parkedRequest: key("c")
      } as unknown as BatchOperatorUnderwritingSteps.Plan
    expect(
      BatchOperatorUnderwritingSteps.requestsOf(plan).map(entry => entry.name)
    ).toEqual(["a", "b", "c"])
  })
})

describe("BatchOperatorUnderwritingSteps plan and shared phases", () => {
  const Steps = BatchOperatorUnderwritingSteps

  it("mints a plan's seven output keys under its prefix and defaults its syndications", () => {
    const plan = Steps.createPlan("uwTest")
    expect(
      [
        plan.before,
        plan.firstEpoch,
        plan.firstRequest,
        plan.secondEpoch,
        plan.secondRequest,
        plan.parkedEpoch,
        plan.parkedRequest
      ].map(key => key.name)
    ).toEqual([
      "uwTest.before",
      "uwTest.firstEpoch",
      "uwTest.firstRequest",
      "uwTest.secondEpoch",
      "uwTest.secondRequest",
      "uwTest.parkedEpoch",
      "uwTest.parkedRequest"
    ])
    expect(plan).toMatchObject({
      user: Steps.DefaultUser,
      unlinked: Steps.DefaultUnlinked,
      amount: 2_000_000_001n,
      laterAmount: 500_000_000n,
      feeBps: 100
    })
    expect(Steps.createPlan("uwTest", { amount: 7n, feeBps: 0 })).toMatchObject(
      { amount: 7n, laterAmount: Steps.DefaultLaterAmount, feeBps: 0 }
    )
  })

  it("derives the pair rules and the later net credit from the plan", () => {
    const plan = Steps.createPlan("uwTest")
    expect(Steps.configOf(plan)).toMatchObject({
      chain_code: SyndicationScenario.Chain,
      token_code: SyndicationScenario.Token,
      synd_fee_bps: 100,
      desynd_fee_flat: 100_000,
      min_desyndicate: 50_000_000,
      window_sec: 60,
      bounty: 0,
      custody_shortfall_bps: 0
    })
    expect(Steps.configOf(plan, 240).window_sec).toBe(240)
    expect(Steps.laterNetOf(plan)).toBe(495_000_000n)
  })

  it("plans the configure, unlinked intake, park-and-link and settle phases in order", () => {
    const cluster = ClusterBuild.forContext(fixtureContext()),
      plan = Steps.createPlan("uwTest")
    Steps.planConfigureUnderwriting(cluster, plan, Steps.configOf(plan), {
      phase: "phase",
      configure: "configure",
      funded: "funded"
    })
    Steps.planUnlinkedIntake(cluster, plan)
    Steps.planParkAndLink(cluster, plan)
    Steps.planSettle(cluster, plan)
    const phases = cluster.children as unknown as readonly ClusterBuildPhase[]
    expect(
      phases.map(phase => [phase.name, phase.steps.map(step => step.name)])
    ).toEqual([
      ["ConfigureUnderwriting", ["configure-underwriting", "operators-funded"]],
      [
        "UnlinkedIntake",
        [
          "unlinked-syndication",
          "unlinked-requested",
          "unlinked-bonded",
          "unlinked-custody",
          "unlinked-released"
        ]
      ],
      ["ParkAndLink", ["parked-credit", "link-recipient", "parked-delivered"]],
      [
        "Settle",
        [
          "unlinked-approved-and-claimed",
          "operators-settled",
          "operators-active"
        ]
      ]
    ])
  })
})

describe("BatchOperatorUnderwritingSteps.shortestRetainingEpochSec", () => {
  /** Seconds the statement outlives the later bond at `epochSec`, less the headroom. */
  function marginSec(epochSec: number, windowFixedSec: number, trailingSec: number, headroomEpochs: number): number {
    return (
      (BatchOperatorUnderwritingSteps.SolanaRetainedEnvelopeEpochs - headroomEpochs) * epochSec -
      (epochSec + windowFixedSec + trailingSec)
    )
  }

  it.each([
    [529, 45, 1, 72],
    [529, 45, 0, 64],
    [100, 0, 1, 13],
    [0, 0, 1, 0]
  ])("window less one epoch %ss, %ss of passes, %s epoch(s) of headroom: %ss", (windowFixedSec, trailingSec, headroomEpochs, expected) => {
    const epochSec = BatchOperatorUnderwritingSteps.shortestRetainingEpochSec(windowFixedSec, trailingSec, headroomEpochs)
    expect(epochSec).toBe(expected)
    expect(marginSec(epochSec, windowFixedSec, trailingSec, headroomEpochs)).toBeGreaterThanOrEqual(0)
    if (epochSec > 0) expect(marginSec(epochSec - 1, windowFixedSec, trailingSec, headroomEpochs)).toBeLessThan(0)
  })

  it("refuses the shortest depot epoch for a window about the log's own depth", () => {
    const windowFixedSec = 529
    expect(marginSec(SyndicationScenario.EpochDurationSec, windowFixedSec, 45, 1)).toBeLessThan(0)
    expect(BatchOperatorUnderwritingSteps.shortestRetainingEpochSec(windowFixedSec, 45, 1)).toBeGreaterThan(
      SyndicationScenario.EpochDurationSec
    )
  })
})

describe("BatchOperatorUnderwritingSteps.findRecordedEnvelope", () => {
  const { REQUESTED, WAITING } = SysioContracts.SysioSyndEnvelopeState,
    amount = 2_000_000_000n

  /** An Ethereum LIQETH envelope of `epoch` crediting `total`, in `state`. */
  function envelope(epoch: number, total: bigint, state = REQUESTED): SysioContracts.SysioSyndEnvelopeRowType {
    return {
      ...syndEnvelopeRow(Constants.ETHEREUM_CHAIN_CODENAME, "LIQETH", epoch, state),
      synd_total: total.toString()
    }
  }

  it("allows one depot unit: a liqETH share rounding loss floors the credit one unit lower", () => {
    expect(BatchOperatorUnderwritingSteps.SyndicationCreditRoundingLoss).toBe(1n)
  })

  it("one unit covers the liqETH rounding bound while a share is worth under one depot unit", () => {
    const weiPerUnit = Steps.mockShadowBacking.EthereumWeiPerDepotUnit,
      unit = 10n ** 18n,
      boundAt = (index: bigint) => EthereumSyndicationTool.liqEthShareRoundingLossWei({ index, unit })
    // A live liqETH rate (one share worth about one wei) and the last rate the unit still covers.
    expect(boundAt(1_001_100_000_000_000_000n)).toBeLessThanOrEqual(weiPerUnit)
    expect(boundAt((weiPerUnit - 1n) * unit)).toBe(weiPerUnit)
    // A share worth one whole depot unit could lose more than the unit covers.
    expect(boundAt(weiPerUnit * unit)).toBeGreaterThan(weiPerUnit)
  })

  it.each([
    ["the exact amount", amount],
    ["the credit one unit short, the whole rounding loss", amount - 1n]
  ])("matches an envelope crediting %s", (_label, total) => {
    const row = envelope(4, total)
    expect(BatchOperatorUnderwritingSteps.findRecordedEnvelope([row], amount, -1)).toBe(row)
  })

  it.each([
    ["two units short", amount - 2n],
    ["one unit over", amount + 1n]
  ])("refuses an envelope crediting %s", (_label, total) => {
    expect(BatchOperatorUnderwritingSteps.findRecordedEnvelope([envelope(4, total)], amount, -1)).toBeUndefined()
  })

  it("matches a recorded credit, which has no rounding loss, exactly", () => {
    const row = envelope(4, amount)
    expect(BatchOperatorUnderwritingSteps.findRecordedEnvelope([row], amount, -1, 0n)).toBe(row)
    expect(BatchOperatorUnderwritingSteps.findRecordedEnvelope([envelope(4, amount - 1n)], amount, -1, 0n)).toBeUndefined()
  })

  it("refuses an envelope at or before the floor epoch, or with no issued request", () => {
    expect(BatchOperatorUnderwritingSteps.findRecordedEnvelope([envelope(4, amount)], amount, 4)).toBeUndefined()
    expect(
      BatchOperatorUnderwritingSteps.findRecordedEnvelope([envelope(5, amount, WAITING)], amount, 4)
    ).toBeUndefined()
  })

  it("returns the first matching envelope after the floor", () => {
    const later = envelope(6, amount - 1n)
    expect(
      BatchOperatorUnderwritingSteps.findRecordedEnvelope([envelope(3, amount), later, envelope(7, amount)], amount, 3)
    ).toBe(later)
  })
})

/**
 * The settlement verifies both plugin-underwriting flows share, against one funded
 * operator whose cap is exactly the first request's coverage.
 */
describe("BatchOperatorUnderwritingSteps settlement verifies", () => {
  const plan = BatchOperatorUnderwritingSteps.createPlan("settlement"),
    covered = SyndicationScenario.coveredOf(plan.amount),
    funded = "acct.op0",
    signal = new AbortController().signal

  /** The context the verifies run in, with the plan's balances and requests recorded. */
  function settlementContext(): ReturnType<typeof fixtureContext> {
    const ctx = underwritingContext(1, covered)
    ctx.outputs.set(plan.before, { holder: 0n, operators: 100n, fees: 0n })
    ctx.outputs.set(plan.firstRequest, 1)
    ctx.outputs.set(plan.secondRequest, 2)
    ctx.outputs.set(plan.firstEpoch, 4)
    ctx.outputs.set(plan.secondEpoch, 6)
    return ctx
  }

  /** Run a verify Step. */
  function run(step: ClusterBuildStep, ctx: ReturnType<typeof fixtureContext>): Promise<void> {
    return step.runner(ctx, step.input, signal)
  }

  describe("planVerifyBonded", () => {
    const step = BatchOperatorUnderwritingSteps.planVerifyBonded(
      Report.Actor.Underwriter,
      "first-bonded",
      "the first request is bonded by funded operators only, within the cap",
      {},
      plan,
      plan.firstRequest
    )

    /** Serve the first request fully bonded by `first`, and `second` for the later request. */
    function serveBonds(
      first: SysioContracts.SysioBondBondRowType[],
      second: SysioContracts.SysioBondBondRowType[] = []
    ): void {
      jest
        .spyOn(WireSyndicationTool, "readRequest")
        .mockResolvedValue(
          bondRequestRow(covered.toString(), covered.toString(), SysioContracts.SysioBondRequestState.BONDED, 1)
        )
      jest
        .spyOn(WireSyndicationTool, "readBonds")
        .mockImplementation(async (_ctx, requestId) => (Number(requestId) === 1 ? first : second))
    }

    it("passes when the funded operator alone bonds the whole coverage", async () => {
      serveBonds([bondRow(1, funded, covered.toString())])
      await run(step, settlementContext())
    })

    it("refuses a bond by an operator that is not funded", async () => {
      serveBonds([bondRow(1, "acct.op1", covered.toString())])
      await expect(run(step, settlementContext())).rejects.toThrow(/not a funded batch operator/)
    })

    it("refuses unpaid bonds that together exceed the operator's cap", async () => {
      serveBonds([bondRow(1, funded, covered.toString())], [bondRow(2, funded, "1")])
      await expect(run(step, settlementContext())).rejects.toThrow(/above its \d+ cap/)
    })
  })

  describe("planVerifyFirstRelease", () => {
    const step = BatchOperatorUnderwritingSteps.planVerifyFirstRelease(
      Report.Actor.Sysio,
      "first-released",
      "exact fee and linked credit, including any second release after cap recovery",
      {},
      plan
    )

    /** A relay's 1-lamport `LIQ_YIELD` item in each envelope: absent, released (erased) or still held. */
    interface YieldState {
      readonly total: bigint
      readonly released: bigint
      readonly items: SysioContracts.SysioSyndItemRowType[]
    }
    const Yields: Record<string, YieldState> = {
      "no yield": { total: 0n, released: 0n, items: [] },
      "a released 1-lamport yield": { total: 1n, released: 1n, items: [] },
      "a held 1-lamport yield": {
        total: 1n,
        released: 0n,
        items: [{ kind: SysioContracts.SysioSyndItemKind.YIELD, remaining: "1" } as SysioContracts.SysioSyndItemRowType]
      }
    }

    /**
     * Serve the first envelope's syndication released in full, the second's `secondReleased`, each
     * beside `yieldState`, and the matching balances: a yield pays no fee and credits no user.
     */
    function serveRelease(secondReleased: bigint, yieldState: YieldState = Yields["no yield"]): void {
      const firstFee = SyndicationScenario.feeOf(plan.amount, plan.feeBps),
        secondFee = SyndicationScenario.feeOf(secondReleased, plan.feeBps),
        released = (amount: bigint, released: bigint): SysioContracts.SysioSyndEnvelopeRowType => ({
          ...syndEnvelopeRow(SyndicationScenario.Chain, SyndicationScenario.Token, 0, SysioContracts.SysioSyndEnvelopeState.DONE),
          synd_total: amount.toString(),
          yield_total: yieldState.total.toString(),
          released: (released + yieldState.released).toString()
        })
      jest
        .spyOn(WireSyndicationTool, "readEnvelope")
        .mockImplementation(async (_ctx, _chain, _token, epochIndex) =>
          epochIndex === 4 ? released(plan.amount, plan.amount) : released(plan.laterAmount, secondReleased)
        )
      jest.spyOn(WireSyndicationTool, "readItems").mockResolvedValue(yieldState.items)
      jest
        .spyOn(SyndicationScenario, "readBalance")
        .mockResolvedValue(plan.amount - firstFee + secondReleased - secondFee)
      jest.spyOn(SyndicationScenario, "readFees").mockResolvedValue(firstFee + secondFee)
    }

    describe.each(Object.entries(Yields))("beside %s", (_name, yieldState) => {
      it.each([
        ["nothing", 0n],
        ["all of it", plan.laterAmount]
      ])("accepts a second envelope that released %s alongside the first", async (_label, secondReleased) => {
        serveRelease(secondReleased, yieldState)
        await run(step, settlementContext())
      })

      it("refuses a second envelope released in part", async () => {
        serveRelease(1n, yieldState)
        await expect(run(step, settlementContext())).rejects.toThrow(/neither nothing nor all/)
      })
    })
  })
})

/**
 * The covered-custody verifies: `sysio.synd` covers an envelope's syndication AND yield, so a
 * relay's `LIQ_YIELD` report sharing the syndication's envelope raises its request's coverage.
 */
describe("BatchOperatorUnderwritingSteps covered custody", () => {
  const plan = BatchOperatorUnderwritingSteps.createPlan("covered"),
    { REQUESTED } = SysioContracts.SysioSyndEnvelopeState,
    { BONDED } = SysioContracts.SysioBondRequestState,
    // The 1-lamport LIQ_YIELD the relay's paced crank can put into a syndication's open envelope.
    LamportYield = 1n,
    first = BatchOperatorUnderwritingSteps.planVerifyFirstCoveredCustody(
      Report.Actor.Sysio,
      "first-covered-custody",
      "first coverage and custody",
      {},
      plan
    ),
    second = BatchOperatorUnderwritingSteps.planVerifySecondCoveredCustody(
      Report.Actor.Sysio,
      "second-covered-custody",
      "second coverage and custody",
      {},
      plan
    )

  /** An envelope of `epoch` syndicating `syndicated` and carrying `yieldTotal` of yield. */
  function envelope(epoch: number, syndicated: bigint, yieldTotal: bigint): SysioContracts.SysioSyndEnvelopeRowType {
    return {
      ...syndEnvelopeRow(SyndicationScenario.Chain, SyndicationScenario.Token, epoch, REQUESTED),
      synd_total: syndicated.toString(),
      yield_total: yieldTotal.toString()
    }
  }

  /**
   * Serve the first and second envelopes, both requests at `covered`, and settled custody: the
   * first syndication, the 1-lamport yield claim, then the second syndication.
   */
  function serve(
    firstEnvelope: SysioContracts.SysioSyndEnvelopeRowType,
    secondEnvelope: SysioContracts.SysioSyndEnvelopeRowType,
    covered: bigint
  ): ReturnType<typeof fixtureContext> {
    const ctx = fixtureContext(),
      base = 7_000_000_000n,
      attestations = [
        { type: AttestationType.SYNDICATE_LIQ, sequence: 1n, amount: plan.amount, totalSyndicated: base + plan.amount },
        {
          type: AttestationType.LIQ_YIELD,
          sequence: 2n,
          amount: LamportYield,
          totalSyndicated: base + plan.amount + LamportYield
        },
        {
          type: AttestationType.SYNDICATE_LIQ,
          sequence: 3n,
          amount: plan.laterAmount,
          totalSyndicated: base + plan.amount + LamportYield + plan.laterAmount
        }
      ]
    ctx.outputs.set(plan.firstEpoch, 4)
    ctx.outputs.set(plan.firstRequest, 1)
    ctx.outputs.set(plan.secondEpoch, 6)
    ctx.outputs.set(plan.secondRequest, 2)
    jest
      .spyOn(SyndicationScenario, "readEnvelope")
      .mockImplementation(async (_ctx, key) => (key === plan.firstEpoch ? firstEnvelope : secondEnvelope))
    jest
      .spyOn(WireSyndicationTool, "readRequest")
      .mockResolvedValue(bondRequestRow(covered.toString(), covered.toString(), BONDED))
    jest.spyOn(SolanaLiqSyndicationTool, "readLiqYieldState").mockResolvedValue({
      yieldAccumulatedLiqsol: LamportYield,
      liqYieldReported: LamportYield,
      liqSequence: 3n
    } as never)
    jest.spyOn(SyndicationScenario, "readCustodyAttestations").mockResolvedValue(attestations as never)
    jest.spyOn(SolanaLiqSyndicationTool, "readPoolBalance").mockResolvedValue(attestations[2].totalSyndicated)
    jest
      .spyOn(SyndicationScenario, "readDecodedSyndications")
      .mockImplementation(
        async (_ctx, _user, amount) =>
          attestations.filter(attestation => attestation.amount === amount).map(({ sequence }) => ({ sequence })) as never
      )
    return ctx
  }

  /** Run a verify Step. */
  function run(step: ClusterBuildStep, ctx: ReturnType<typeof fixtureContext>): Promise<void> {
    return step.runner(ctx, step.input, new AbortController().signal)
  }

  it("covers the second syndication and the 1-lamport yield sharing its envelope", async () => {
    // A whole number of increments plus one lamport rounds up one increment.
    expect(SyndicationScenario.coveredOf(plan.laterAmount + LamportYield)).toBe(
      plan.laterAmount + SyndicationScenario.Increment
    )
    const ctx = serve(
      envelope(4, plan.amount, 0n),
      envelope(6, plan.laterAmount, LamportYield),
      SyndicationScenario.coveredOf(plan.laterAmount + LamportYield)
    )
    await run(second, ctx)
  })

  it("refuses the second request covering only the syndication when its envelope carries yield", async () => {
    const ctx = serve(
      envelope(4, plan.amount, 0n),
      envelope(6, plan.laterAmount, LamportYield),
      SyndicationScenario.coveredOf(plan.laterAmount)
    )
    await expect(run(second, ctx)).rejects.toThrow(/Expected values to be strictly equal/)
  })

  it("refuses an envelope whose syndicated total is not the syndication, whatever its coverage", async () => {
    const ctx = serve(
      envelope(4, plan.amount, 0n),
      envelope(6, plan.laterAmount + LamportYield, 0n),
      SyndicationScenario.coveredOf(plan.laterAmount + LamportYield)
    )
    await expect(run(second, ctx)).rejects.toThrow(/envelope syndicates 500000001, not 500000000/)
  })

  it.each([
    ["no yield", 0n],
    ["the 1-lamport yield", LamportYield],
    ["a whole increment of yield", SyndicationScenario.Increment]
  ])("covers the first syndication and %s in its envelope", async (_label, yieldTotal) => {
    const ctx = serve(
      envelope(4, plan.amount, yieldTotal),
      envelope(6, plan.laterAmount, 0n),
      SyndicationScenario.coveredOf(plan.amount + yieldTotal)
    )
    await run(first, ctx)
  })

  it("refuses the first request covering less than its envelope's syndication and yield", async () => {
    const ctx = serve(
      envelope(4, plan.amount, SyndicationScenario.Increment),
      envelope(6, plan.laterAmount, 0n),
      SyndicationScenario.coveredOf(plan.amount)
    )
    await expect(run(first, ctx)).rejects.toThrow(/Expected values to be strictly equal/)
  })
})

describe("BatchOperatorUnderwritingSteps waits on outpost -> depot intake add no traffic", () => {
  /** The epoch-state read and the traffic push, spied on. */
  interface TrafficSpies {
    /** `EpochContractSteps.readEpochStates`. */
    readonly states: jest.SpyInstance
    /** `EpochContractSteps.runNotetraffic`. */
    readonly push: jest.SpyInstance
  }

  /**
   * Spy on the epoch-state read and the traffic push: the outpost's backlog report drives these
   * waits, so neither may run.
   */
  function watchTraffic(): TrafficSpies {
    return {
      states: jest.spyOn(Steps.contracts.sysio.epoch, "readEpochStates"),
      push: jest.spyOn(Steps.contracts.sysio.epoch, "runNotetraffic").mockResolvedValue(undefined)
    }
  }

  it("the recorded-request wait reads on until the envelope's request is issued, pushing no traffic", async () => {
    const { states, push } = watchTraffic(),
      epoch = outputKey<number>("test.recorded.epoch", "epoch"),
      request = outputKey<SysioContracts.SysioBondApproveAction["request_id"]>("test.recorded.request", "request"),
      issued = {
        ...syndEnvelopeRow(Constants.ETHEREUM_CHAIN_CODENAME, "LIQETH", 7, SysioContracts.SysioSyndEnvelopeState.REQUESTED),
        synd_total: "5",
        request_id: 11
      },
      step = BatchOperatorUnderwritingSteps.planVerifyRecorded(
        Report.Actor.Sysio,
        "recorded",
        "recorded",
        {},
        5n,
        null,
        epoch,
        request,
        Constants.ETHEREUM_CHAIN_CODENAME,
        "LIQETH"
      ),
      ctx = fixtureContext()
    // The first read finds nothing; the second finds the envelope's request issued.
    const read = jest
      .spyOn(WireSyndicationTool, "readEnvelopes")
      .mockResolvedValueOnce([])
      .mockResolvedValue([issued] as never)
    await step.runner(ctx, null, new AbortController().signal)
    expect(read).toHaveBeenCalledTimes(2)
    expect(ctx.outputs.assert(epoch)).toBe(7)
    expect(push).not.toHaveBeenCalled()
    expect(states).not.toHaveBeenCalled()
  })

  it("the settled-custody read reads on while a custody attestation is in flight, pushing no traffic", async () => {
    const { states, push } = watchTraffic(),
      state = { yieldAccumulatedLiqsol: 0n, liqYieldReported: 0n, liqSequence: 3n },
      attestation = { type: 0, sequence: 3n, amount: 1n, totalSyndicated: 1n }
    jest.spyOn(SolanaLiqSyndicationTool, "readLiqYieldState").mockResolvedValue(state as never)
    const attestations = jest
      .spyOn(SyndicationScenario, "readCustodyAttestations")
      .mockResolvedValueOnce([])
      .mockResolvedValue([attestation] as never)
    jest.spyOn(SolanaLiqSyndicationTool, "readPoolBalance").mockResolvedValue(9n)
    await expect(
      BatchOperatorUnderwritingSteps.readSettledCustody(fixtureContext(), "custody")
    ).resolves.toEqual({ pool: 9n, attestations: [attestation] })
    expect(attestations).toHaveBeenCalledTimes(2)
    expect(push).not.toHaveBeenCalled()
    expect(states).not.toHaveBeenCalled()
  })

  it("the settled-custody read waits out yield claimed but not yet reported", async () => {
    const { push } = watchTraffic(),
      attestation = { type: 0, sequence: 4n, amount: 1n, totalSyndicated: 1n },
      unreported = { yieldAccumulatedLiqsol: 5n, liqYieldReported: 0n, liqSequence: 3n },
      reported = { yieldAccumulatedLiqsol: 5n, liqYieldReported: 5n, liqSequence: 4n }
    const yieldState = jest
      .spyOn(SolanaLiqSyndicationTool, "readLiqYieldState")
      .mockResolvedValueOnce(unreported as never)
      .mockResolvedValue(reported as never)
    jest.spyOn(SyndicationScenario, "readCustodyAttestations").mockResolvedValue([attestation] as never)
    jest.spyOn(SolanaLiqSyndicationTool, "readPoolBalance").mockResolvedValue(9n)
    await expect(
      BatchOperatorUnderwritingSteps.readSettledCustody(fixtureContext(), "custody")
    ).resolves.toEqual({ pool: 9n, attestations: [attestation] })
    // One read finds the yield unreported; the next poll's two bracket the pool.
    expect(yieldState).toHaveBeenCalledTimes(3)
    expect(push).not.toHaveBeenCalled()
  })
})
