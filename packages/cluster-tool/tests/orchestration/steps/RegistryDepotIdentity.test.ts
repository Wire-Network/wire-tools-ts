import { Steps } from "@wireio/cluster-tool/orchestration"

describe("WIRE bootstrap identity", () => {
  const expected = "12".repeat(32)
  const other = "ab".repeat(32)
  const signal = new AbortController().signal

  function depot(chainId = expected) {
    return {
      getInfo: jest.fn().mockResolvedValue({ chain_id: chainId }),
      getTableRows: jest.fn(),
      invoke: jest.fn().mockResolvedValue(null)
    }
  }

  it("refuses a different WIRE chain before reading or writing the registry", async () => {
    const wire = depot(other)
    await expect(Steps.registry.initializeDepotIdentity(wire, expected, signal))
      .rejects.toThrow("WIRE RPC chain ID does not match the rendered genesis")
    expect(wire.getTableRows).not.toHaveBeenCalled()
    expect(wire.invoke).not.toHaveBeenCalled()
  })

  it("sets the missing ID and reads it back", async () => {
    const wire = depot()
    wire.getTableRows
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ chain_id: expected }] })
    await Steps.registry.initializeDepotIdentity(wire, expected, signal)
    expect(wire.invoke).toHaveBeenCalledWith("sysio.chains", "setdepotid",
      { chain_id: expected }, [{ actor: "sysio.chains", permission: "active" }])
    expect(wire.getTableRows).toHaveBeenCalledTimes(2)
  })

  it("verifies pre-existing identity without writing again", async () => {
    const wire = depot()
    wire.getTableRows.mockResolvedValueOnce({ rows: [{ chain_id: expected }] })
    await Steps.registry.initializeDepotIdentity(wire, expected, signal)
    expect(wire.invoke).not.toHaveBeenCalled()
  })

  it("fails if an initialized identity disagrees with genesis", async () => {
    const wire = depot()
    wire.getTableRows.mockResolvedValueOnce({ rows: [{ chain_id: other }] })
    await expect(Steps.registry.initializeDepotIdentity(wire, expected, signal))
      .rejects.toThrow("Stored WIRE chain ID does not match the rendered genesis")
    expect(wire.invoke).not.toHaveBeenCalled()
  })

  it("fails if the write cannot be verified", async () => {
    const wire = depot()
    wire.getTableRows.mockResolvedValue({ rows: [] })
    await expect(Steps.registry.initializeDepotIdentity(wire, expected, signal))
      .rejects.toThrow("Stored WIRE chain ID does not match the rendered genesis")
    expect(wire.invoke).toHaveBeenCalledTimes(1)
  })
})
