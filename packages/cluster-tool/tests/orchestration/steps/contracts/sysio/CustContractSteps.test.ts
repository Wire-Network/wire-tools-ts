import { SysioContracts } from "@wireio/sdk-core"
import {
  Steps,
  outputKey,
  type ClusterBuildStep
} from "@wireio/cluster-tool/orchestration"
import { Report } from "@wireio/cluster-tool/report"
import { WireCustodyTool } from "@wireio/cluster-tool/tools/wire"
import { fixtureContext } from "../../../../config/clusterBuildContextFixture.js"

const { Actor } = Report
const { SysioContractName } = SysioContracts
const Custody = Steps.contracts.sysio.cust
const Pair = { chain_code: "SOLANA", token_code: "SPLONE" }
const Gross = "9007199254740993"
const Screened: SysioContracts.SysioCustScreenedAddressType = {
  kind: SysioContracts.SysioCustChainKind.CHAIN_KIND_WIRE,
  account: "alice",
  address: ""
}
const Output = outputKey<SysioContracts.SysioCustWithdrawalQuoteType>(
  "quote",
  "custody quote"
)

interface CustodyActionCase {
  action: keyof SysioContracts.SysioContractMapping[SysioContracts.SysioContractName.cust]["actions"]
  signer: string
  step: ClusterBuildStep.Any
}

describe("Steps.contracts.sysio.cust", () => {
  afterEach(() => jest.restoreAllMocks())

  const actions = Custody
  const argumentsByStep = [
    Actor.User,
    "custody-action",
    "exercise typed custody action",
    {}
  ] as const
  const cases = [
    {
      action: "setconfig",
      signer: "sysio",
      step: actions.planSetconfig(...argumentsByStep, {
        ...Pair,
        settings: WireCustodyTool.defaultPolicy(
          6,
          10_000_000n,
          SysioContracts.SysioCustTokenRiskTier.TOKEN_RISK_TIER_ISSUER_RISK,
          true
        ),
        clear_incident_sequence: "0"
      })
    },
    {
      action: "crank",
      signer: "payer",
      step: actions.planCrank(
        ...argumentsByStep,
        { ...Pair, limit: 1 },
        "payer"
      )
    },
    {
      action: "sweep",
      signer: "payer",
      step: actions.planSweep(
        ...argumentsByStep,
        { ...Pair, holder: "alice" },
        "payer"
      )
    },
    {
      action: "transfer",
      signer: "alice",
      step: actions.planTransfer(...argumentsByStep, {
        ...Pair,
        from: "alice",
        to: "bob",
        amount: Gross,
        memo: ""
      })
    },
    {
      action: "quote",
      signer: "payer",
      step: actions.planQuote(
        ...argumentsByStep,
        { ...Pair, gross: Gross },
        "payer",
        Output
      )
    },
    {
      action: "withdraw",
      signer: "bob",
      step: actions.planWithdraw(...argumentsByStep, {
        ...Pair,
        holder: "bob",
        gross: Gross,
        max_fee: "5"
      })
    },
    {
      action: "canceldesynd",
      signer: "sysio",
      step: actions.planCanceldesynd(...argumentsByStep, {
        ...Pair,
        desyndication_id: Gross
      })
    },
    {
      action: "screen",
      signer: "sysio",
      step: actions.planScreen(...argumentsByStep, { addresses: [Screened] })
    },
    {
      action: "unscreen",
      signer: "sysio",
      step: actions.planUnscreen(...argumentsByStep, { addresses: [Screened] })
    },
    {
      action: "clear",
      signer: "sysio",
      step: actions.planClear(...argumentsByStep, { ...Pair })
    },
    {
      action: "recredit",
      signer: "payer",
      step: actions.planRecredit(
        ...argumentsByStep,
        { ...Pair, desyndication_id: Gross },
        "payer"
      )
    },
    {
      action: "refund",
      signer: "alice",
      step: actions.planRefund(
        ...argumentsByStep,
        {
          ...Pair,
          holder: "alice",
          sequence: Gross
        },
        Custody.RefundAuthorizer.holder
      )
    },
    {
      action: "refund",
      signer: "sysio",
      step: actions.planRefund(
        ...argumentsByStep,
        {
          ...Pair,
          holder: "alice",
          sequence: Gross
        },
        Custody.RefundAuthorizer.governance
      )
    }
  ] satisfies readonly CustodyActionCase[]

  it.each(cases)(
    "runs one irreversible $action under $signer",
    async ({ action, signer, step }: (typeof cases)[number]) => {
      const ctx = fixtureContext()
      const invoke = jest.spyOn(ctx.wire, "invoke").mockResolvedValue({
        processed: {
          action_traces: [{ return_value_data: { fee: 5, net: Gross } }]
        }
      } as Awaited<ReturnType<typeof ctx.wire.invoke>>)
      const planned: ClusterBuildStep.Any = step
      await planned.runner(ctx, planned.input, new AbortController().signal)
      expect(invoke).toHaveBeenCalledTimes(1)
      expect(invoke).toHaveBeenCalledWith(
        SysioContracts.SysioContractAccount[SysioContractName.cust],
        action,
        step.input.data,
        [{ actor: signer, permission: "active" }],
        { authorization: [{ actor: signer, permission: "active" }] }
      )
      if (action === "quote")
        expect(ctx.outputs.assert(Output)).toEqual({ fee: "5", net: Gross })
    }
  )

  it("checks cancellation before it invokes the action", async () => {
    const ctx = fixtureContext()
    const invoke = jest.spyOn(ctx.wire, "invoke")
    const step = actions.planCrank(
      ...argumentsByStep,
      { ...Pair, limit: 1 },
      "payer"
    )
    const controller = new AbortController()
    controller.abort()
    await expect(
      step.runner(ctx, step.input, controller.signal)
    ).rejects.toThrow()
    expect(invoke).not.toHaveBeenCalled()
  })

  describe("a refund cancellation", () => {
    const { SysioCustDesyndicationPurpose } = SysioContracts
    const step = actions.planCanceldesyndRefund(...argumentsByStep, {
      ...Pair,
      desyndication_id: Gross
    })

    function fixture(...rows: object[]) {
      const ctx = fixtureContext()
      return {
        ctx,
        rows: jest
          .spyOn(ctx.wire, "getTableRows")
          .mockResolvedValue({ rows, more: false }),
        invoke: jest
          .spyOn(ctx.wire, "invoke")
          .mockResolvedValue({} as Awaited<ReturnType<typeof ctx.wire.invoke>>)
      }
    }

    it.each([
      SysioCustDesyndicationPurpose.DESYNDICATE_TOKEN_PURPOSE_REFUND,
      "DESYNDICATE_TOKEN_PURPOSE_REFUND"
    ])("cancels the sent refund under governance (purpose %s)", async purpose => {
      const { ctx, rows, invoke } = fixture({ purpose })
      await step.runner(ctx, step.input, new AbortController().signal)
      expect(step.input.kind).toBe("CustContractSteps.CanceldesyndRefundInput")
      expect(rows).toHaveBeenCalledWith(
        expect.objectContaining({
          table: "returns",
          lowerBound: expect.stringContaining(`"id":"${Gross}"`)
        })
      )
      expect(invoke).toHaveBeenCalledTimes(1)
      expect(invoke).toHaveBeenCalledWith(
        SysioContracts.SysioContractAccount[SysioContractName.cust],
        "canceldesynd",
        step.input.data,
        [{ actor: "sysio", permission: "active" }],
        { authorization: [{ actor: "sysio", permission: "active" }] }
      )
    })

    it("refuses to cancel a withdrawal", async () => {
      const { ctx, invoke } = fixture({
        purpose: "DESYNDICATE_TOKEN_PURPOSE_WITHDRAWAL"
      })
      await expect(
        step.runner(ctx, step.input, new AbortController().signal)
      ).rejects.toThrow("is not a refund")
      expect(invoke).not.toHaveBeenCalled()
    })

    it("refuses an unknown desyndication", async () => {
      const { ctx, invoke } = fixture()
      await expect(
        step.runner(ctx, step.input, new AbortController().signal)
      ).rejects.toThrow(`no desyndication ${Gross}`)
      expect(invoke).not.toHaveBeenCalled()
    })

    it("does nothing once aborted", async () => {
      const { ctx, rows, invoke } = fixture()
      await expect(
        step.runner(ctx, step.input, AbortSignal.abort())
      ).rejects.toThrow()
      expect(rows).not.toHaveBeenCalled()
      expect(invoke).not.toHaveBeenCalled()
    })
  })

  describe("an expected refusal", () => {
    const Refusal = "custody address is screened"
    const refusedSteps = [
      actions.planSetconfig(
        ...argumentsByStep,
        {
          ...Pair,
          settings: WireCustodyTool.defaultPolicy(
            6,
            10_000_000n,
            SysioContracts.SysioCustTokenRiskTier.TOKEN_RISK_TIER_STRICT,
            false
          ),
          clear_incident_sequence: "0"
        },
        Refusal
      ),
      actions.planTransfer(
        ...argumentsByStep,
        { ...Pair, from: "alice", to: "bob", amount: Gross, memo: "" },
        Refusal
      ),
      actions.planWithdraw(
        ...argumentsByStep,
        { ...Pair, holder: "alice", gross: Gross, max_fee: "5" },
        Refusal
      )
    ]

    it.each(refusedSteps)(
      "$input.kind passes when the action fails with the refusal",
      async (step: ClusterBuildStep.Any) => {
        const ctx = fixtureContext()
        jest
          .spyOn(ctx.wire, "invoke")
          .mockRejectedValue(new Error(`assertion failure: ${Refusal}`))
        await expect(
          step.runner(ctx, step.input, new AbortController().signal)
        ).resolves.toBeUndefined()
      }
    )

    it.each(refusedSteps)(
      "$input.kind fails on a different error",
      async (step: ClusterBuildStep.Any) => {
        const ctx = fixtureContext()
        jest
          .spyOn(ctx.wire, "invoke")
          .mockRejectedValue(new Error("pair has an open incident"))
        await expect(
          step.runner(ctx, step.input, new AbortController().signal)
        ).rejects.toThrow("Unexpected sysio.cust::")
      }
    )

    it.each(refusedSteps)(
      "$input.kind fails when the action succeeds",
      async (step: ClusterBuildStep.Any) => {
        const ctx = fixtureContext()
        jest.spyOn(ctx.wire, "invoke").mockResolvedValue(
          {} as Awaited<ReturnType<typeof ctx.wire.invoke>>
        )
        await expect(
          step.runner(ctx, step.input, new AbortController().signal)
        ).rejects.toThrow(`unexpectedly succeeded; expected ${Refusal}`)
      }
    )

    it("wraps an unexpected failure when no refusal is expected", async () => {
      const ctx = fixtureContext()
      const cause = new Error("pair has an open incident")
      jest.spyOn(ctx.wire, "invoke").mockRejectedValue(cause)
      const step = actions.planWithdraw(...argumentsByStep, {
        ...Pair,
        holder: "alice",
        gross: Gross,
        max_fee: "5"
      })
      await expect(
        step.runner(ctx, step.input, new AbortController().signal)
      ).rejects.toMatchObject({ cause })
    })
  })

  it("rejects a missing or lossy quote result", () => {
    expect(() => actions.decodeQuote(null)).toThrow("ABI-decoded quote")
    expect(() => actions.decodeQuote({ fee: 5, net: 2 ** 53 })).toThrow(
      "Invalid custody quote units"
    )
  })
})
