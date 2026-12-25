import { Steps } from "@wireio/cluster-tool/orchestration"
import { Report } from "@wireio/cluster-tool/report"
import { SysioContracts } from "@wireio/sdk-core"
import { fixtureContext } from "../../../../config/clusterBuildContextFixture.js"

const { SysioContractName } = SysioContracts

describe("Steps.contracts.sysio.andon", () => {
  const signal = new AbortController().signal

  /** A fixture context whose `getSysioContract` hands back one shared `sysio.andon` client. */
  function andonContext() {
    const ctx = fixtureContext(),
      contract = ctx.wire.getSysioContract(SysioContractName.andon),
      getSysioContract = jest
        .spyOn(ctx.wire, "getSysioContract")
        .mockReturnValue(contract)
    return { ctx, contract, getSysioContract }
  }

  afterEach(() => jest.restoreAllMocks())

  it("pull carries the andon::pull data and binds runPull", () => {
    const data: SysioContracts.SysioAndonPullAction = {
      reason: "custody drill"
    }
    const step = Steps.contracts.sysio.andon.planPull(
      Report.Actor.Sysio,
      "andon-pull",
      "push andon::pull",
      {},
      data
    )
    expect(step.actor).toBe(Report.Actor.Sysio)
    expect(step.input).toEqual({ kind: "AndonContractSteps.PullInput", data })
    expect(step.runner).toBe(Steps.contracts.sysio.andon.runPull)
  })

  it("runPull pushes andon::pull with the linked pull permission", async () => {
    const { ctx, contract, getSysioContract } = andonContext(),
      invoke = jest
        .spyOn(contract.actions.pull, "invoke")
        .mockResolvedValue(undefined),
      data: SysioContracts.SysioAndonPullAction = { reason: "custody drill" }
    await Steps.contracts.sysio.andon.runPull(
      ctx,
      { kind: "AndonContractSteps.PullInput", data },
      signal
    )
    expect(getSysioContract).toHaveBeenCalledWith(SysioContractName.andon)
    expect(invoke).toHaveBeenCalledWith(data, {
      authorization: [{ actor: "sysio.andon", permission: "pull" }]
    })
  })

  it("clear carries the andon::clear data and binds runClear", () => {
    const data: SysioContracts.SysioAndonClearAction = { note: "drill over" }
    const step = Steps.contracts.sysio.andon.planClear(
      Report.Actor.Sysio,
      "andon-clear",
      "push andon::clear",
      {},
      data
    )
    expect(step.actor).toBe(Report.Actor.Sysio)
    expect(step.input).toEqual({ kind: "AndonContractSteps.ClearInput", data })
    expect(step.runner).toBe(Steps.contracts.sysio.andon.runClear)
  })

  it("runClear pushes andon::clear with the linked clear permission", async () => {
    const { ctx, contract, getSysioContract } = andonContext(),
      invoke = jest
        .spyOn(contract.actions.clear, "invoke")
        .mockResolvedValue(undefined),
      data: SysioContracts.SysioAndonClearAction = { note: "drill over" }
    await Steps.contracts.sysio.andon.runClear(
      ctx,
      { kind: "AndonContractSteps.ClearInput", data },
      signal
    )
    expect(getSysioContract).toHaveBeenCalledWith(SysioContractName.andon)
    expect(invoke).toHaveBeenCalledWith(data, {
      authorization: [{ actor: "sysio.andon", permission: "clear" }]
    })
  })

  it("runPull pushes nothing once the step is aborted", async () => {
    const { ctx, contract } = andonContext(),
      invoke = jest
        .spyOn(contract.actions.pull, "invoke")
        .mockResolvedValue(undefined),
      controller = new AbortController(),
      data: SysioContracts.SysioAndonPullAction = { reason: "custody drill" }
    controller.abort()
    await expect(
      Steps.contracts.sysio.andon.runPull(
        ctx,
        { kind: "AndonContractSteps.PullInput", data },
        controller.signal
      )
    ).rejects.toThrow()
    expect(invoke).not.toHaveBeenCalled()
  })

  it("runClear cannot clear the cord once the step is aborted", async () => {
    const { ctx, contract } = andonContext()
    const invoke = jest
      .spyOn(contract.actions.clear, "invoke")
      .mockResolvedValue(undefined)
    const controller = new AbortController()
    controller.abort()
    await expect(
      Steps.contracts.sysio.andon.runClear(
        ctx,
        { kind: "AndonContractSteps.ClearInput", data: { note: "drill over" } },
        controller.signal
      )
    ).rejects.toThrow()
    expect(invoke).not.toHaveBeenCalled()
  })

  it("names the account-creation actions after the ABI and links each to an existing permission", () => {
    expect(Object.values(Steps.contracts.sysio.andon.AccountCreationAction)).toEqual([
      "pullacct",
      "clearacct"
    ])
    expect(Steps.contracts.sysio.andon.AccountCreationActionPermission).toEqual({
      pullacct: Steps.contracts.sysio.andon.Permission.pull,
      clearacct: Steps.contracts.sysio.andon.Permission.clear
    })
    // No permission of their own: every linked permission is one of the custody cord's.
    expect(
      Object.values(Steps.contracts.sysio.andon.AccountCreationActionPermission).every(
        permission =>
          Object.values(Steps.contracts.sysio.andon.Permission).includes(permission)
      )
    ).toBe(true)
  })


  it("pullacct carries the andon::pullacct data and binds runPullacct", () => {
    const data: SysioContracts.SysioAndonPullacctAction = { reason: "signup flood" }
    const step = Steps.contracts.sysio.andon.planPullacct(
      Report.Actor.User,
      "andon-pullacct",
      "push andon::pullacct",
      {},
      data
    )
    expect(step.actor).toBe(Report.Actor.User)
    expect(step.input).toEqual({ kind: "AndonContractSteps.PullacctInput", data })
    expect(step.runner).toBe(Steps.contracts.sysio.andon.runPullacct)
  })

  it("runPullacct pushes andon::pullacct with the pull permission it is linked to", async () => {
    const { ctx, contract, getSysioContract } = andonContext(),
      invoke = jest
        .spyOn(contract.actions.pullacct, "invoke")
        .mockResolvedValue(undefined),
      data: SysioContracts.SysioAndonPullacctAction = { reason: "signup flood" }
    await Steps.contracts.sysio.andon.runPullacct(
      ctx,
      { kind: "AndonContractSteps.PullacctInput", data },
      signal
    )
    expect(getSysioContract).toHaveBeenCalledWith(SysioContractName.andon)
    expect(invoke).toHaveBeenCalledWith(data, {
      authorization: [{ actor: "sysio.andon", permission: "pull" }]
    })
  })

  it("runPullacct pushes nothing once the step is aborted", async () => {
    const { ctx, contract } = andonContext(),
      invoke = jest
        .spyOn(contract.actions.pullacct, "invoke")
        .mockResolvedValue(undefined),
      controller = new AbortController()
    controller.abort()
    await expect(
      Steps.contracts.sysio.andon.runPullacct(
        ctx,
        { kind: "AndonContractSteps.PullacctInput", data: { reason: "signup flood" } },
        controller.signal
      )
    ).rejects.toThrow()
    expect(invoke).not.toHaveBeenCalled()
  })

  it("clearacct carries the andon::clearacct data and binds runClearacct", () => {
    const data: SysioContracts.SysioAndonClearacctAction = { note: "flood handled" }
    const step = Steps.contracts.sysio.andon.planClearacct(
      Report.Actor.User,
      "andon-clearacct",
      "push andon::clearacct",
      {},
      data
    )
    expect(step.actor).toBe(Report.Actor.User)
    expect(step.input).toEqual({ kind: "AndonContractSteps.ClearacctInput", data })
    expect(step.runner).toBe(Steps.contracts.sysio.andon.runClearacct)
  })

  it("runClearacct pushes andon::clearacct with the clear permission it is linked to", async () => {
    const { ctx, contract, getSysioContract } = andonContext(),
      invoke = jest
        .spyOn(contract.actions.clearacct, "invoke")
        .mockResolvedValue(undefined),
      data: SysioContracts.SysioAndonClearacctAction = { note: "flood handled" }
    await Steps.contracts.sysio.andon.runClearacct(
      ctx,
      { kind: "AndonContractSteps.ClearacctInput", data },
      signal
    )
    expect(getSysioContract).toHaveBeenCalledWith(SysioContractName.andon)
    expect(invoke).toHaveBeenCalledWith(data, {
      authorization: [{ actor: "sysio.andon", permission: "clear" }]
    })
  })

  it("runClearacct cannot clear the account-creation cord once the step is aborted", async () => {
    const { ctx, contract } = andonContext(),
      invoke = jest
        .spyOn(contract.actions.clearacct, "invoke")
        .mockResolvedValue(undefined),
      controller = new AbortController()
    controller.abort()
    await expect(
      Steps.contracts.sysio.andon.runClearacct(
        ctx,
        { kind: "AndonContractSteps.ClearacctInput", data: { note: "flood handled" } },
        controller.signal
      )
    ).rejects.toThrow()
    expect(invoke).not.toHaveBeenCalled()
  })
})
