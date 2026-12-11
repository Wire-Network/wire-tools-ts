import Fs from "node:fs"
import Path from "node:path"

import {
  BeaconBalanceSource,
  BeaconBalanceStore,
  ChainInspector,
  ClusterContractRegistry,
  EthereumLogCache,
  InterfaceResolver,
  NetworkContractRegistry,
  StakingInspector
} from "@wireio/explorer-shared"
import {
  createExplorerContextDefaultOptions,
  ExplorerContext,
  ExplorerExitCode,
  ExplorerUsageError,
  toStakingViewOptions
} from "@wireio/explorer-tool-cli"
import { ChainKind } from "@wireio/opp-typescript-models"
import { NestedError } from "@wireio/shared"

import {
  cachedLogsFile,
  createFakeInspector,
  createFakeStakingInspector,
  createNetworksFile,
  createTestContext,
  TestNetworkName,
  writeCachedLogs
} from "../../common/fixtures.js"

describe("ExplorerContext", () => {
  it("defaults to the stdout channel and the real inspectors", () => {
    const options = createExplorerContextDefaultOptions()
    expect(options.createInspector).toBe(ChainInspector.create)
    expect(options.createRegistry).toBe(ClusterContractRegistry.create)
    expect(options.createNetworkRegistry).toBe(NetworkContractRegistry.create)
    expect(options.createStakingInspector).toBe(StakingInspector.create)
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
    await expect(context.createNetworkRegistry(network, environment, 7)).resolves.toBe(networkRegistry)
    expect(createNetworkRegistry).toHaveBeenCalledWith(network, environment, 7)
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

  describe("staking", () => {
    let directory: string, file: string, environment: NodeJS.ProcessEnv

    beforeEach(() => {
      ;({ directory, file } = createNetworksFile())
      environment = { WEX_NETWORKS_FILE: file, XDG_CACHE_HOME: directory }
    })
    afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

    /** The profile's event cache directory under the test's cache home. */
    function logsPath(): string {
      return Path.join(directory, "wex", TestNetworkName, EthereumLogCache.LogsSubpath)
    }

    /** The profile's balance store directory under the test's cache home. */
    function balancesPath(): string {
      return Path.join(directory, "wex", TestNetworkName, BeaconBalanceStore.BalancesSubpath)
    }

    it("reads a profile's registry, its beacon nodes, its event cache and its balance store", async () => {
      const { context, networkRegistry } = createTestContext(createFakeInspector()),
        view = toStakingViewOptions({ network: TestNetworkName }, false, environment),
        staking = await context.createStakingContext(view.network, environment, false)
      expect(staking).toMatchObject({ network: view.network, registry: networkRegistry })
      expect(staking.beacon.configured).toBe(true)
      expect(staking.logs.path).toBe(logsPath())
      expect(staking.balances.path).toBe(balancesPath())
    })

    it("clears the profile's event cache when asked to refresh, and never its balance store", async () => {
      const cache = writeCachedLogs(logsPath()),
        { context } = createTestContext(createFakeInspector()),
        view = toStakingViewOptions({ network: TestNetworkName }, false, environment),
        { balances } = await context.createStakingContext(view.network, environment, false)
      await balances.store({ slot: 7, source: BeaconBalanceSource.beacon, from: "beacon.example", storedAt: "2026-12-08T20:00:00.000Z", balances: { "1": "32" } })
      expect(cache.readState()).not.toEqual({ addresses: {} })
      await context.createStakingContext(view.network, environment, true)
      expect(cache.readState()).toEqual({ addresses: {} })
      expect(Fs.existsSync(cachedLogsFile(logsPath()))).toBe(false)
      expect(new BeaconBalanceStore(balancesPath()).balancesAt(7).get("1")).toBe(32n)
    })

    it("runs the reads through an inspector made for the chain and the read, and closes it", async () => {
      const staking = createFakeStakingInspector(),
        { context, createNetworkRegistry, createStakingInspector, networkRegistry } = createTestContext(createFakeInspector(), undefined, undefined, staking),
        view = toStakingViewOptions({ network: TestNetworkName, block: "9", concurrency: 2 }, false, environment)
      await expect(context.withStakingInspector(view, async inspector => inspector.chain)).resolves.toBe(ChainKind.EVM)
      expect(createNetworkRegistry).toHaveBeenCalledWith(view.network, environment, 9)
      expect(createStakingInspector).toHaveBeenCalledTimes(1)
      const [[chain, staked, read]] = createStakingInspector.mock.calls
      expect([chain, read]).toEqual([ChainKind.EVM, { concurrency: 2 }])
      expect(staked).toMatchObject({ network: view.network })
      expect(staked.registry).toBe(networkRegistry)
      expect(staking.close).toHaveBeenCalledTimes(1)
    })

    it("closes the inspector when the reads fail", async () => {
      const staking = createFakeStakingInspector(),
        { context } = createTestContext(createFakeInspector(), undefined, undefined, staking),
        view = toStakingViewOptions({ network: TestNetworkName }, false, environment)
      await expect(
        context.withStakingInspector(view, async () => {
          throw new Error("node down")
        })
      ).rejects.toThrow("node down")
      expect(staking.close).toHaveBeenCalledTimes(1)
    })

    it("refuses Solana before reading anything", async () => {
      const { context, createNetworkRegistry, createStakingInspector } = createTestContext(createFakeInspector()),
        view = toStakingViewOptions({ network: TestNetworkName, chain: "SVM" }, false, environment),
        use = jest.fn()
      await expect(context.withStakingInspector(view, use)).rejects.toThrow(StakingInspector.SolanaNotSupported)
      expect(createNetworkRegistry).not.toHaveBeenCalled()
      expect(createStakingInspector).not.toHaveBeenCalled()
      expect(use).not.toHaveBeenCalled()
    })
  })
})
