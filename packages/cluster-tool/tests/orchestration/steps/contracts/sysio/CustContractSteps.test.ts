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
        settings: WireCustodyTool.defaultPolicy(6, 10_000_000n),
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

  it("rejects a missing or lossy quote result", () => {
    expect(() => actions.decodeQuote(null)).toThrow("ABI-decoded quote")
    expect(() => actions.decodeQuote({ fee: 5, net: 2 ** 53 })).toThrow(
      "Invalid custody quote units"
    )
  })
})
