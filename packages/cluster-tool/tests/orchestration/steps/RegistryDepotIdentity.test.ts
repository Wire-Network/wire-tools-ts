import { SysioContracts } from "@wireio/sdk-core"
import type { WireClient } from "@wireio/cluster-tool/clients/wire"
import { Steps } from "@wireio/cluster-tool/orchestration"
import { fixtureContext } from "../../config/clusterBuildContextFixture.js"

const { SysioContractName } = SysioContracts

/** The chain id the rendered genesis computes to. */
const ExpectedChainId = "12".repeat(32)
/** Another chain's id. */
const OtherChainId = "ab".repeat(32)

describe("RegistrySteps.initializeDepotIdentity", () => {
  const signal = new AbortController().signal

  afterEach(() => {
    jest.restoreAllMocks()
  })

  /**
   * A real client whose RPC reports `chainId` and whose `depotid` table answers
   * its successive reads with `reads` (null = no row).
   */
  function depot(chainId: string, ...reads: string[]) {
    const { wire } = fixtureContext(),
      chains = wire.getSysioContract(SysioContractName.chains),
      query = jest.spyOn(chains.tables.depotid, "query"),
      invoke = jest
        .spyOn(chains.actions.setdepotid, "invoke")
        .mockResolvedValue(null)
    reads.forEach(chain_id =>
      query.mockResolvedValueOnce({
        rows: chain_id == null ? [] : [{ chain_id }],
        more: false,
        nextKey: null
      })
    )
    jest
      .spyOn(wire, "getInfo")
      .mockResolvedValue({ chain_id: chainId } as WireClient.GetInfoResponse)
    jest.spyOn(wire, "getSysioContract").mockReturnValue(chains)
    return { wire, query, invoke }
  }

  it("refuses a genesis id that is not a non-zero 32-byte hex id", async () => {
    const { wire, query, invoke } = depot(ExpectedChainId)
    await expect(
      Steps.registry.initializeDepotIdentity(wire, "0".repeat(64), signal)
    ).rejects.toThrow("Invalid rendered WIRE genesis ID")
    expect(query).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalled()
  })

  it("refuses a different WIRE chain before reading or writing the registry", async () => {
    const { wire, query, invoke } = depot(OtherChainId)
    await expect(
      Steps.registry.initializeDepotIdentity(wire, ExpectedChainId, signal)
    ).rejects.toThrow("WIRE RPC chain ID does not match the rendered genesis")
    expect(query).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalled()
  })

  it("sets the missing id through sysio.chains::setdepotid and reads it back", async () => {
    const { wire, query, invoke } = depot(ExpectedChainId, null, ExpectedChainId)
    await Steps.registry.initializeDepotIdentity(wire, ExpectedChainId, signal)
    expect(wire.getSysioContract).toHaveBeenCalledWith(SysioContractName.chains)
    expect(invoke.mock.calls).toEqual([[{ chain_id: ExpectedChainId }]])
    expect(query).toHaveBeenCalledTimes(2)
  })

  it("verifies a stored id without writing again", async () => {
    const { wire, invoke } = depot(ExpectedChainId, ExpectedChainId)
    await Steps.registry.initializeDepotIdentity(wire, ExpectedChainId, signal)
    expect(invoke).not.toHaveBeenCalled()
  })

  it("fails if a stored id disagrees with genesis", async () => {
    const { wire, invoke } = depot(ExpectedChainId, OtherChainId)
    await expect(
      Steps.registry.initializeDepotIdentity(wire, ExpectedChainId, signal)
    ).rejects.toThrow("Stored WIRE chain ID does not match the rendered genesis")
    expect(invoke).not.toHaveBeenCalled()
  })

  it("fails if the write cannot be verified", async () => {
    const { wire, invoke } = depot(ExpectedChainId, null, null)
    await expect(
      Steps.registry.initializeDepotIdentity(wire, ExpectedChainId, signal)
    ).rejects.toThrow("Stored WIRE chain ID does not match the rendered genesis")
    expect(invoke).toHaveBeenCalledTimes(1)
  })
})
