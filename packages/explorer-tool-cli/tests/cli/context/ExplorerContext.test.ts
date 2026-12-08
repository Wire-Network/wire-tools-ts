import { ChainInspector, ClusterContractRegistry, InterfaceResolver, NetworkContractRegistry } from "@wireio/explorer-shared"
import {
  createExplorerContextDefaultOptions,
  ExplorerContext,
  ExplorerExitCode,
  ExplorerUsageError
} from "@wireio/explorer-tool-cli"
import { ChainKind } from "@wireio/opp-typescript-models"
import { NestedError } from "@wireio/shared"

import { createFakeInspector, createTestContext } from "../../common/fixtures.js"

describe("ExplorerContext", () => {
  it("defaults to the stdout channel and the real inspectors", () => {
    const options = createExplorerContextDefaultOptions()
    expect(options.createInspector).toBe(ChainInspector.create)
    expect(options.createRegistry).toBe(ClusterContractRegistry.create)
    expect(options.createNetworkRegistry).toBe(NetworkContractRegistry.create)
    expect(typeof options.write).toBe("function")
    expect(typeof options.stdoutIsTTY).toBe("boolean")
    expect(new ExplorerContext().exitCode).toBe(ExplorerExitCode.success)
  })

  it("writes through its sink and creates inspectors through its factory", () => {
    const inspector = createFakeInspector(),
      { context, written, createInspector } = createTestContext(inspector),
      interfaces = new InterfaceResolver()
    context.write("hello")
    expect(written).toEqual(["hello"])
    expect(context.createInspector(ChainKind.EVM, "http://node", interfaces)).toBe(inspector)
    expect(createInspector).toHaveBeenCalledWith(ChainKind.EVM, { endpoint: "http://node", interfaces })
  })

  it("reads a network profile through its registry factory, with the run's environment", async () => {
    const { context, createNetworkRegistry, networkRegistry } = createTestContext(createFakeInspector()),
      network = { name: "test-net", profile: { ethereum: { chainId: 1, rpc: { url: "https://rpc.example" }, beacon: [], addressBook: "/book.json", deployBlock: 0, labels: {} } } },
      environment = { WEX_TEST: "1" }
    await expect(context.createNetworkRegistry(network, environment)).resolves.toBe(networkRegistry)
    expect(createNetworkRegistry).toHaveBeenCalledWith(network, environment)
  })

  it("reads a cluster through its registry factory", async () => {
    const { context, createRegistry, registry } = createTestContext(createFakeInspector())
    await expect(context.createRegistry("/tmp/cluster")).resolves.toBe(registry)
    expect(createRegistry).toHaveBeenCalledWith("/tmp/cluster")
  })

  it("turns a failed command into the failure exit code", async () => {
    const { context } = createTestContext(createFakeInspector())
    await context.run("state", async () => {
      throw new NestedError("no node", { cause: new Error("ECONNREFUSED") })
    })
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
  })

  it("leaves a successful command's exit code alone", async () => {
    const { context } = createTestContext(createFakeInspector())
    await context.run("state", async () => {})
    expect(context.exitCode).toBe(ExplorerExitCode.success)
  })

  it("reports a usage error with the usage exit code", async () => {
    const { context } = createTestContext(createFakeInspector())
    await context.run("wex", async () => {
      throw new ExplorerUsageError("Unknown argument: bogus")
    })
    expect(context.exitCode).toBe(ExplorerExitCode.usage)
    expect(ExplorerContext.UsageHint).toMatch(/--help/)
  })

  it("reports a command that throws synchronously", async () => {
    const { context } = createTestContext(createFakeInspector())
    await context.run("wex", () => {
      throw new ExplorerUsageError("Unknown argument: bogus")
    })
    expect(context.exitCode).toBe(ExplorerExitCode.usage)
  })

  it("reports a thrown non-Error as a failure", () => {
    const { context } = createTestContext(createFakeInspector())
    context.report("tx", "plain")
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
  })

  it("aborts its signal and exits interrupted", () => {
    const { context } = createTestContext(createFakeInspector())
    context.interrupt()
    expect(context.signal.aborted).toBe(true)
    expect(context.exitCode).toBe(ExplorerExitCode.interrupted)
  })

  it("describes an error with its causes on one line", () => {
    expect(ExplorerContext.describeError(new Error("outer", { cause: new Error("inner") }))).toBe(
      "outer — caused by: inner"
    )
    expect(ExplorerContext.describeError("plain")).toBe("plain")
  })
})
