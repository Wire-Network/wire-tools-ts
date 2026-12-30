import Path from "node:path"
import Fs from "node:fs"
import { ClusterBuildDefaults as PublicDefaults } from "@wireio/cluster-tool"
import { ClusterConfigSchemaCodec } from "@wireio/cluster-tool-shared"
import { ClusterManager } from "@wireio/cluster-tool/cluster/ClusterManager"
import { ClusterBuildDefaults } from "@wireio/cluster-tool/orchestration"
import { Steps } from "@wireio/cluster-tool/orchestration/steps"
import { MockLiqPoolSeedFixture as mockLiqPoolSeed } from "../config/mockLiqPoolSeedFixture.js"
import {
  fixtureResolveEnvironment,
  type ResolveEnvironment
} from "../config/resolveEnvironmentFixture.js"

import { collectPhaseNames, findPhase } from "./clusterBuildFixture.js"

describe("ClusterBuildDefaults — mock-liq-pool gating", () => {
  let environment: ResolveEnvironment

  beforeEach(() => {
    environment = fixtureResolveEnvironment("mock-liq-pools-")
  })

  afterEach(() => {
    environment.cleanup()
  })

  function baseOptions() {
    return {
      clusterPath: Path.join(environment.rootPath, "cluster"),
      buildPath: environment.buildPath,
      ethereumPath: "/fake/eth",
      solanaPath: "/fake/sol"
    }
  }

  it.each([
    [false, -1n],
    [false, 0n],
    [false, 1n],
    [true, -1n],
    [true, 0n],
    [true, 1n]
  ] as const)(
    "keeps exact custody and public principal at the minimum boundaries (imports %s, delta %s)",
    async (enableMockSyndicationImport, delta) => {
      const solana = 500_000_000n + delta,
        ethereum = 10_000_000n + delta,
        credits = enableMockSyndicationImport ? 100_000_000_000n : 0n,
        seed = {
          ...mockLiqPoolSeed,
          pools: [
            {
              ...mockLiqPoolSeed.pools[0],
              initialChainAmount: solana.toString()
            },
            {
              ...mockLiqPoolSeed.pools[1],
              initialChainAmount: ethereum.toString()
            }
          ]
        },
        { config, children } = await ClusterBuildDefaults.create({
          ...baseOptions(),
          mockLiqPoolSeed: seed,
          enableMockLiqPools: true,
          enableMockSyndicationImport
        })
      expect(
        findPhase(children, "MockShadowBackingSolana").steps[0].input
      ).toMatchObject({ plannedOutstanding: solana + credits })
      expect(
        findPhase(children, "MockShadowBackingEthereum").steps[0].input
      ).toMatchObject({ plannedOutstanding: ethereum + credits })
      expect(PublicDefaults.ethereumMockPrincipal).toBe(
        ClusterBuildDefaults.ethereumMockPrincipal
      )
      expect(
        PublicDefaults.ethereumMockPrincipal(
          config,
          null,
          Steps.registry.resolveMockLiqPoolRegistrations(seed)
        )
      ).toBe(ethereum + credits)
    }
  )

  it("always configures the swap, opens the shadow symbols and configures syndication, in that order", async () => {
    const cluster = await ClusterBuildDefaults.create(baseOptions())
    const names = collectPhaseNames(cluster.children)
    expect(names.indexOf("SwapConfig")).toBeGreaterThan(
      names.indexOf("Registry")
    )
    expect(names.indexOf("ShadowLiqTokens")).toBe(
      names.indexOf("SwapConfig") + 1
    )
    expect(names.indexOf("SyndicationConfig")).toBeGreaterThan(
      names.indexOf("ShadowLiqTokens")
    )
    expect(names).not.toContain("UnderwriterConfig")
    expect(names).not.toContain("ReserveConfig")
  })

  it("omits the MockLiqPools phase by default (no --enable-mock-liq-pools)", async () => {
    const cluster = await ClusterBuildDefaults.create(baseOptions())
    const names = collectPhaseNames(cluster.children)
    expect(names).toContain("ShadowLiqTokens")
    expect(names).not.toContain("MockLiqPools")
  })

  it("uses the saved rows for registration, T5, principal and both measured backing checks", async () => {
    const { config, children } = await ClusterBuildDefaults.create(
        {
          ...baseOptions(),
          mockLiqPoolSeed,
          batchOperatorUnderwriting: { fundedOperatorCount: 1 }
        },
        { enableAutomaticUnderwriting: true }
      ),
      saved = ClusterConfigSchemaCodec.deserialize(
        ClusterConfigSchemaCodec.serialize(config)
      ),
      registrations = findPhase(children, "MockLiqPools").steps.map(
        step => step.input
      )
    expect(saved.mockLiqPoolSeed).toEqual(mockLiqPoolSeed)
    expect(
      ClusterConfigSchemaCodec.check({ ...saved, enableMockLiqPools: false })
    ).toBe(false)
    expect(registrations).toEqual([
      expect.objectContaining({
        data: {
          ...Steps.registry.MockLiqPoolRegistrations[0],
          initial_chain_amount: "3000000003",
          initial_wire_amount: "13000000004"
        }
      }),
      expect.objectContaining({
        data: {
          ...Steps.registry.MockLiqPoolRegistrations[1],
          initial_chain_amount: "75000000001",
          initial_wire_amount: "11000000002"
        }
      })
    ])
    expect(
      findPhase(children, "Emissions").steps.find(
        step => step.name === "set-emit-config"
      ).input
    ).toMatchObject({
      data: ClusterBuildDefaults.emissionConfig(24_000_000_006n)
    })
    expect(
      findPhase(children, "EthereumOutpost").steps.find(
        step => step.name === "deploy-ethereum"
      ).input
    ).toMatchObject({ mockSyndicatedPrincipal: 203_000_000_003n })
    // One bonder and one operator add 200 tokens per chain.
    const ethereum = findPhase(children, "MockShadowBackingEthereum").steps,
      solana = findPhase(children, "MockShadowBackingSolana").steps
    expect(ethereum[0].input).toMatchObject({
      plannedOutstanding: 203_000_000_003n
    })
    expect(ethereum.at(-1).input).toMatchObject({
      plannedOutstanding: 203_000_000_003n
    })
    expect(solana[0].input).toMatchObject({
      plannedOutstanding: 275_000_000_001n
    })
    expect(solana.at(-1).input).toMatchObject({
      plannedOutstanding: 275_000_000_001n
    })
  })

  it("refuses disabled mock pools, external outposts, or any launch import", async () => {
    const options = {
      ...baseOptions(),
      mockLiqPoolSeed,
      enableMockLiqPools: true
    }
    await expect(
      ClusterBuildDefaults.create({ ...options, enableMockLiqPools: false })
    ).rejects.toThrow(/requires enableMockLiqPools/)
    await expect(
      ClusterBuildDefaults.create({
        ...options,
        externalOutpostConfig: "remote.json"
      })
    ).rejects.toThrow(/requires local outposts/)
    await expect(
      ClusterBuildDefaults.create({
        ...options,
        solanaBootstrapJsonFile: "snapshot.json"
      })
    ).rejects.toThrow(/launch-data import/)
    await expect(
      ClusterBuildDefaults.create({ ...options, lcoImport: {} })
    ).rejects.toThrow(/launch-data import/)
  })

  it("rejects a conflicting local create before --force can replace a cluster", async () => {
    const options = baseOptions(),
      marker = Path.join(options.clusterPath, "keep")
    Fs.mkdirSync(options.clusterPath)
    Fs.writeFileSync(marker, "keep")
    await expect(
      ClusterManager.create({
        ...options,
        mockLiqPoolSeed,
        force: true,
        ethereumBootstrapJsonFile: "snapshot.json"
      })
    ).rejects.toThrow(/launch-data import/)
    expect(Fs.existsSync(marker)).toBe(true)
  })

  it("adds MockLiqPools immediately after SyndicationConfig when enableMockLiqPools is set", async () => {
    const cluster = await ClusterBuildDefaults.create({
      ...baseOptions(),
      enableMockLiqPools: true
    })
    const names = collectPhaseNames(cluster.children)
    expect(names).toContain("MockLiqPools")
    expect(cluster.config.mockLiqPoolSeed).toBeUndefined()
    expect(
      findPhase(cluster.children, "MockLiqPools").steps.map(step => step.input)
    ).toEqual(
      Steps.registry.MockLiqPoolRegistrations.map(data =>
        expect.objectContaining({ data })
      )
    )
    // gated phase follows the per-pair syndication config, pre-EpochBootstrap
    expect(names.indexOf("MockLiqPools")).toBe(
      names.indexOf("SyndicationConfig") + 1
    )
    expect(names.indexOf("MockLiqPools")).toBeLessThan(
      names.indexOf("EpochBootstrap")
    )
  })
})
