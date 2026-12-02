import { NodeOwnerTier } from "@wireio/opp-typescript-models"
import { Steps } from "@wireio/cluster-tool/orchestration"
import { Report } from "@wireio/cluster-tool/report"
import { SYSIO_PAYER_NAME, SysioContracts } from "@wireio/sdk-core"
import { fixtureContext } from "../../../../config/clusterBuildContextFixture.js"

const { SysioContractName } = SysioContracts

describe("Steps.contracts.sysio.roa", () => {
  it("newnameduser carries the roa::newnameduser data", () => {
    const data: SysioContracts.SysioRoaNewnameduserAction = {
      account: "owner1",
      pubkey: "PUB_K1_examplekey",
      tier: NodeOwnerTier.T1
    }
    const step = Steps.contracts.sysio.roa.planNewnameduser(
      Report.Actor.Sysio,
      "create-node-owner",
      "create a node owner account",
      {},
      data
    )
    expect(step.actor).toBe(Report.Actor.Sysio)
    expect(step.input.kind).toBe("RoaContractSteps.NewnameduserInput")
    expect(step.input.data).toBe(data)
    expect(typeof step.runner).toBe("function")
  })

  it("nodeownreg carries the roa::nodeownreg data", () => {
    const data: SysioContracts.SysioRoaNodeownregAction = {
      owner: "owner1",
      tier: NodeOwnerTier.T1,
      eth_pub_key: "PUB_EM_examplekey",
      wire_pub_key: "PUB_K1_examplekey",
      eth_address: "11".repeat(20)
    }
    const step = Steps.contracts.sysio.roa.planNodeownreg(
      Report.Actor.Sysio,
      "register-node-owner",
      "register the node owner at tier 1",
      {},
      data
    )
    expect(step.actor).toBe(Report.Actor.Sysio)
    expect(step.input.kind).toBe("RoaContractSteps.NodeownregInput")
    expect(step.input.data).toBe(data)
    expect(typeof step.runner).toBe("function")
  })

  it("activateroa carries the roa::activateroa data", () => {
    const data: SysioContracts.SysioRoaActivateroaAction = {
      total_sys: "1000000000.000000000 SYS",
      bytes_per_unit: 1024
    }
    const step = Steps.contracts.sysio.roa.planActivateroa(
      Report.Actor.Sysio,
      "activate-roa",
      "activate ROA (finite RAM gifting)",
      {},
      data
    )
    expect(step.actor).toBe(Report.Actor.Sysio)
    expect(step.input.kind).toBe("RoaContractSteps.ActivateroaInput")
    expect(step.input.data).toBe(data)
    expect(step.input.data.bytes_per_unit).toBe(1024)
    expect(typeof step.runner).toBe("function")
  })


  describe("account-creation rate and sponsorship", () => {
    const signal = new AbortController().signal,
      forcereg: SysioContracts.SysioRoaForceregAction = {
        owner: "acctownera",
        tier: NodeOwnerTier.T1
      },
      setacctrate: SysioContracts.SysioRoaSetacctrateAction = {
        threshold: 3,
        window_sec: 3600
      },
      newuser: SysioContracts.SysioRoaNewuserAction = {
        creator: "acctownera",
        nonce: "nonce1",
        pubkey: "PUB_K1_examplekey"
      }

    /** A fixture context whose `getSysioContract` hands back one shared `sysio.roa` client. */
    function roaContext() {
      const ctx = fixtureContext(),
        contract = ctx.wire.getSysioContract(SysioContractName.roa),
        getSysioContract = jest
          .spyOn(ctx.wire, "getSysioContract")
          .mockReturnValue(contract)
      return { ctx, contract, getSysioContract }
    }

    afterEach(() => jest.restoreAllMocks())

    it("forcereg carries the roa::forcereg data and binds runForcereg", () => {
      const step = Steps.contracts.sysio.roa.planForcereg(
        Report.Actor.Sysio,
        "forcereg-owner",
        "register the owner at tier 1",
        {},
        forcereg
      )
      expect(step.actor).toBe(Report.Actor.Sysio)
      expect(step.input).toEqual({ kind: "RoaContractSteps.ForceregInput", data: forcereg })
      expect(step.runner).toBe(Steps.contracts.sysio.roa.runForcereg)
    })

    it("runForcereg pushes roa::forcereg under the contract's own authority", async () => {
      const { ctx, contract, getSysioContract } = roaContext(),
        invoke = jest
          .spyOn(contract.actions.forcereg, "invoke")
          .mockResolvedValue(undefined)
      await Steps.contracts.sysio.roa.runForcereg(
        ctx,
        { kind: "RoaContractSteps.ForceregInput", data: forcereg },
        signal
      )
      expect(getSysioContract).toHaveBeenCalledWith(SysioContractName.roa)
      expect(invoke).toHaveBeenCalledWith(forcereg)
    })

    it("setacctrate carries the roa::setacctrate data and binds runSetacctrate", () => {
      const step = Steps.contracts.sysio.roa.planSetacctrate(
        Report.Actor.Sysio,
        "set-account-rate",
        "set the account-creation trip rate",
        {},
        setacctrate
      )
      expect(step.actor).toBe(Report.Actor.Sysio)
      expect(step.input).toEqual({
        kind: "RoaContractSteps.SetacctrateInput",
        data: setacctrate
      })
      expect(step.runner).toBe(Steps.contracts.sysio.roa.runSetacctrate)
    })

    it("runSetacctrate pushes roa::setacctrate under the contract's own authority", async () => {
      const { ctx, contract } = roaContext(),
        invoke = jest
          .spyOn(contract.actions.setacctrate, "invoke")
          .mockResolvedValue(undefined)
      await Steps.contracts.sysio.roa.runSetacctrate(
        ctx,
        { kind: "RoaContractSteps.SetacctrateInput", data: setacctrate },
        signal
      )
      expect(invoke).toHaveBeenCalledWith(setacctrate)
    })

    it("newuser carries the roa::newuser data and binds runNewuser", () => {
      const step = Steps.contracts.sysio.roa.planNewuser(
        Report.Actor.User,
        "newuser",
        "sponsor an account",
        {},
        newuser
      )
      expect(step.actor).toBe(Report.Actor.User)
      expect(step.input).toEqual({ kind: "RoaContractSteps.NewuserInput", data: newuser })
      expect(step.runner).toBe(Steps.contracts.sysio.roa.runNewuser)
    })

    it("newuserAction authorizes the creator as payer and as signer", () => {
      const { ctx } = roaContext(),
        payload = Steps.contracts.sysio.roa.newuserAction(ctx.wire, newuser)
      expect(payload).toEqual({
        contract: SysioContractName.roa,
        account: "sysio.roa",
        name: "newuser",
        authorization: [
          { actor: "acctownera", permission: SYSIO_PAYER_NAME },
          { actor: "acctownera", permission: "active" }
        ],
        data: newuser
      })
    })

    it("runNewuser sends both authorizations in one transaction", async () => {
      const { ctx } = roaContext(),
        invokeTransaction = jest
          .spyOn(ctx.wire, "invokeTransaction")
          .mockResolvedValue(undefined)
      await Steps.contracts.sysio.roa.runNewuser(
        ctx,
        { kind: "RoaContractSteps.NewuserInput", data: newuser },
        signal
      )
      expect(invokeTransaction).toHaveBeenCalledTimes(1)
      expect(invokeTransaction).toHaveBeenCalledWith(
        Steps.contracts.sysio.roa.newuserAction(ctx.wire, newuser)
      )
    })

    it("runNewuser sends nothing once the step is aborted", async () => {
      const { ctx } = roaContext(),
        invokeTransaction = jest
          .spyOn(ctx.wire, "invokeTransaction")
          .mockResolvedValue(undefined),
        controller = new AbortController()
      controller.abort()
      await expect(
        Steps.contracts.sysio.roa.runNewuser(
          ctx,
          { kind: "RoaContractSteps.NewuserInput", data: newuser },
          controller.signal
        )
      ).rejects.toThrow()
      expect(invokeTransaction).not.toHaveBeenCalled()
    })

    it("runForcereg and runSetacctrate push nothing once the step is aborted", async () => {
      const { ctx, contract } = roaContext(),
        forceregInvoke = jest
          .spyOn(contract.actions.forcereg, "invoke")
          .mockResolvedValue(undefined),
        setacctrateInvoke = jest
          .spyOn(contract.actions.setacctrate, "invoke")
          .mockResolvedValue(undefined),
        controller = new AbortController()
      controller.abort()
      await expect(
        Steps.contracts.sysio.roa.runForcereg(
          ctx,
          { kind: "RoaContractSteps.ForceregInput", data: forcereg },
          controller.signal
        )
      ).rejects.toThrow()
      await expect(
        Steps.contracts.sysio.roa.runSetacctrate(
          ctx,
          { kind: "RoaContractSteps.SetacctrateInput", data: setacctrate },
          controller.signal
        )
      ).rejects.toThrow()
      expect(forceregInvoke).not.toHaveBeenCalled()
      expect(setacctrateInvoke).not.toHaveBeenCalled()
    })
  })
})
