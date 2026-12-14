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
  StakingInspector,
  type BeaconBalanceReading,
  type NetworkProfile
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
  Other,
  Pool,
  TestChainId,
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
    await expect(context.createNetworkRegistry(network, environment, 7, 2)).resolves.toBe(networkRegistry)
    expect(createNetworkRegistry).toHaveBeenCalledWith(network, environment, 7, 2)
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

  describe("generic commands", () => {
    const network: NetworkProfile.Named = {
        name: TestNetworkName,
        profile: { ethereum: { chainId: 1, rpc: { url: "https://rpc.example" }, beacon: [], addressBook: "/book.json", deployBlock: 0, labels: {} } }
      },
      environment = { WEX_TEST: "1" }

    it("reads a node named by --rpc with the --abi interfaces, the queries as its addresses, and closes the inspector", async () => {
      const inspector = createFakeInspector(),
        { context, createInspector, createNetworkRegistry } = createTestContext(inspector),
        reading = await context.withGenericInspector(
          { chain: ChainKind.EVM, endpoint: "http://node", interfaceFiles: [] },
          [Pool],
          reading => Promise.resolve(reading)
        )
      expect(reading).toEqual({ inspector, targets: [Pool], registry: undefined })
      expect(createNetworkRegistry).not.toHaveBeenCalled()
      expect(createInspector).toHaveBeenCalledWith(ChainKind.EVM, { endpoint: "http://node", interfaces: expect.any(InterfaceResolver) })
      expect(inspector.close).toHaveBeenCalledTimes(1)
    })

    it("reads a profile's node through its deployment, a contract name naming its address", async () => {
      const inspector = createFakeInspector(),
        { context, createInspector, createNetworkRegistry, networkRegistry } = createTestContext(inspector),
        reading = await context.withGenericInspector(
          { chain: ChainKind.EVM, network, environment, interfaceFiles: [] },
          ["Pool", "PoolV2", Other],
          reading => Promise.resolve(reading)
        )
      expect(reading).toEqual({ inspector, targets: [Pool, Pool, Other], registry: networkRegistry })
      expect(createNetworkRegistry).toHaveBeenCalledWith(network, environment, undefined, undefined)
      expect(createInspector).toHaveBeenCalledWith(ChainKind.EVM, { endpoint: "EVM", interfaces: networkRegistry.interfaces })
      expect(inspector.close).toHaveBeenCalledTimes(1)
    })

    it("closes the inspector when the reads fail", async () => {
      const inspector = createFakeInspector(),
        { context } = createTestContext(inspector)
      await expect(
        context.withGenericInspector({ chain: ChainKind.EVM, network, environment, interfaceFiles: [] }, [], async () => {
          throw new Error("node down")
        })
      ).rejects.toThrow("node down")
      expect(inspector.close).toHaveBeenCalledTimes(1)
    })

    it("refuses a name the profile's deployment does not have before making an inspector", async () => {
      const { context, createInspector } = createTestContext(createFakeInspector()),
        use = jest.fn()
      await expect(
        context.withGenericInspector({ chain: ChainKind.EVM, network, environment, interfaceFiles: [] }, ["Nope"], use)
      ).rejects.toThrow('no contract named "Nope"')
      expect(createInspector).not.toHaveBeenCalled()
      expect(use).not.toHaveBeenCalled()
    })
  })

  describe("staking", () => {
    let directory: string, file: string, environment: NodeJS.ProcessEnv

    beforeEach(() => {
      ;({ directory, file } = createNetworksFile())
      environment = { WEX_NETWORKS_FILE: file, XDG_CACHE_HOME: directory }
    })
    afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

    /** The event cache directory of the profile's network, under the test's cache home. */
    function logsPath(chainId = TestChainId): string {
      return Path.join(directory, "wex", TestNetworkName, String(chainId), EthereumLogCache.LogsSubpath)
    }

    /** The balance store directory of the profile's network, under the test's cache home. */
    function balancesPath(chainId = TestChainId): string {
      return Path.join(directory, "wex", TestNetworkName, String(chainId), BeaconBalanceStore.BalancesSubpath)
    }

    /** A reading of validator 17 at slot 256 (the gwei `balance`) from a beacon node. */
    function createReading(balance: string): BeaconBalanceReading {
      return { slot: 256, source: BeaconBalanceSource.beacon, from: "beacon.example", storedAt: "2026-12-08T20:00:00.000Z", balances: { "17": balance } }
    }

    /** The staking context of the test's profile, as `networksFile` (default the test's own) has it. */
    function openStaking(networksFile = file, refresh = false): Promise<StakingInspector.Context> {
      const networkEnvironment = { ...environment, WEX_NETWORKS_FILE: networksFile },
        view = toStakingViewOptions({ network: TestNetworkName, refresh }, false, networkEnvironment)
      return createTestContext(createFakeInspector()).context.createStakingContext(view.network, networkEnvironment, view)
    }

    it("reads a profile's registry, its beacon nodes, its event cache and its balance store", async () => {
      const { context, networkRegistry } = createTestContext(createFakeInspector()),
        view = toStakingViewOptions({ network: TestNetworkName }, false, environment),
        staking = await context.createStakingContext(view.network, environment, view)
      expect(staking).toMatchObject({ network: view.network, registry: networkRegistry })
      expect(staking.beacon.configured).toBe(true)
      expect(staking.logs.path).toBe(logsPath())
      expect(staking.balances.path).toBe(balancesPath())
    })

    it("clears the profile's event cache when asked to refresh, and never its balance store", async () => {
      const cache = writeCachedLogs(logsPath()),
        { balances } = await openStaking()
      await balances.store({ slot: 7, source: BeaconBalanceSource.beacon, from: "beacon.example", storedAt: "2026-12-08T20:00:00.000Z", balances: { "1": "32" } })
      expect(cache.readState()).not.toEqual({ addresses: {} })
      await openStaking(file, true)
      expect(cache.readState()).toEqual({ addresses: {} })
      expect(Fs.existsSync(cachedLogsFile(logsPath()))).toBe(false)
      expect(new BeaconBalanceStore(balancesPath()).balancesAt(7).get("1")).toBe(32n)
    })

    it("keeps the logs and balances of one profile name apart on two chains, through a refresh too", async () => {
      const other = createNetworksFile(1)
      try {
        const cache = writeCachedLogs(logsPath(1)),
          onMainnet = await openStaking(other.file)
        await onMainnet.balances.store(createReading("32000000017"))
        const onHoodi = await openStaking(file, true)
        expect(onMainnet.balances.path).toBe(balancesPath(1))
        expect(onHoodi.balances.path).toBe(balancesPath())
        expect(onHoodi.balances.missing(256, ["17"])).toEqual(["17"])
        expect(onHoodi.logs.path).toBe(logsPath())
        expect(onHoodi.logs.readState()).toEqual({ addresses: {} })
        expect(cache.readState()).not.toEqual({ addresses: {} })
        expect(onMainnet.balances.balancesAt(256).get("17")).toBe(32_000_000_017n)
      } finally {
        Fs.rmSync(other.directory, { recursive: true, force: true })
      }
    })

    it("reads nothing kept for the profile without a chain, and leaves it as it is", async () => {
      const earlierPath = Path.join(directory, "wex", TestNetworkName),
        logs = writeCachedLogs(Path.join(earlierPath, EthereumLogCache.LogsSubpath)),
        balances = new BeaconBalanceStore(Path.join(earlierPath, BeaconBalanceStore.BalancesSubpath))
      await balances.store(createReading("32000000017"))
      const staking = await openStaking(file, true)
      expect(staking.balances.missing(256, ["17"])).toEqual(["17"])
      expect(staking.logs.readState()).toEqual({ addresses: {} })
      expect(balances.balancesAt(256).get("17")).toBe(32_000_000_017n)
      expect(logs.readState()).not.toEqual({ addresses: {} })
    })

    it("runs the reads through an inspector made for the chain and the read, and closes it", async () => {
      const staking = createFakeStakingInspector(),
        { context, createNetworkRegistry, createStakingInspector, networkRegistry } = createTestContext(createFakeInspector(), undefined, undefined, staking),
        view = toStakingViewOptions({ network: TestNetworkName, block: "9", concurrency: 2 }, false, environment)
      await expect(context.withStakingInspector(view, async inspector => inspector.chain)).resolves.toBe(ChainKind.EVM)
      expect(createNetworkRegistry).toHaveBeenCalledWith(view.network, environment, 9, 2)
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
