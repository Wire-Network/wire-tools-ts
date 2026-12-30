import Path from "node:path"
import Fs from "node:fs"
import { ClusterBuildDefaults as PublicDefaults } from "@wireio/cluster-tool"
import { ClusterConfigSchemaCodec } from "@wireio/cluster-tool-shared"
import { toClusterBuildOptions } from "@wireio/cluster-tool/cli/ClusterBuildOptionsArgs"
import { SysioContracts } from "@wireio/sdk-core"
import { StepExtraRecorder } from "@wireio/cluster-tool/report"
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
    jest.restoreAllMocks()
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

  it("values the two registered Hub pairs from the saved fixture and actual yield state", async () => {
    const fixture = Path.resolve(
        __dirname,
        "../../../../docs/fixtures/hub-pool-pricing-v1.json"
      ),
      options = toClusterBuildOptions({ "mock-liq-pool-seed-file": fixture }),
      cluster = await ClusterBuildDefaults.create(
        { ...options, ...baseOptions() },
        { enableAutomaticUnderwriting: true }
      ),
      { context, children, config } = cluster,
      saved = ClusterConfigSchemaCodec.deserialize(
        ClusterConfigSchemaCodec.serialize(config)
      ),
      phase = findPhase(children, "MockLiqPools"),
      verify = phase.steps.at(-1),
      signal = new AbortController().signal,
      run = () => verify.runner(context, verify.input, signal),
      note = jest.spyOn(StepExtraRecorder, "note"),
      swap = context.wire.getSysioContract(
        SysioContracts.SysioContractName.swap
      ),
      liq = context.wire.getSysioContract(SysioContracts.SysioContractName.liq)
    expect(saved.mockLiqPoolSeed).toEqual(options.mockLiqPoolSeed)
    expect(verify.name).toBe("verify-hub-pool-pricing")
    expect(phase.steps).toHaveLength(3)
    expect(
      findPhase(children, "MockShadowBackingEthereum").steps[0].input
    ).toMatchObject({ plannedOutstanding: 425_000_000_000n })
    expect(
      findPhase(children, "MockShadowBackingSolana").steps[0].input
    ).toMatchObject({ plannedOutstanding: 1_055_652_128_429n })
    jest
      .spyOn(context.wire, "getSysioContract")
      .mockImplementation(name =>
        name === SysioContracts.SysioContractName.swap ? swap : liq
      )
    const ethereum = poolRow("LIQETH", "25.000000000", "40.787051131"),
      solana = poolRow("LIQSOL", "655.652128429", "208.876239799"),
      accounts = [ethereum, solana].map(pool => ({
        balance: pool.pool1.quantity,
        index_checkpoint: "0",
        owed_wire: 0
      })),
      holdings = jest
        .spyOn(liq.tables.accounts, "query")
        .mockResolvedValue({ rows: accounts, more: false }),
      indices = jest
        .spyOn(liq.tables.yieldidx, "query")
        .mockResolvedValue({ rows: [], more: false }),
      pools = jest
        .spyOn(swap.tables.stat, "query")
        .mockResolvedValueOnce({ rows: [ethereum], more: false })
        .mockResolvedValueOnce({ rows: [solana], more: false })
        .mockResolvedValue({ rows: [ethereum], more: false }),
      shadow = {
        token_code: "LIQETH",
        chain_code: "ETHEREUM",
        pair_symbol: "LIQETHP",
        supply: ethereum.pool1.quantity
      }
    jest
      .spyOn(liq.tables.stat, "query")
      .mockResolvedValueOnce({ rows: [shadow], more: false })
      .mockResolvedValueOnce({
        rows: [
          {
            token_code: "LIQSOL",
            chain_code: "SOLANA",
            pair_symbol: "LIQSOLP",
            supply: solana.pool1.quantity
          }
        ],
        more: false
      })
      .mockResolvedValue({ rows: [shadow], more: false })
    await run()
    expect(note).toHaveBeenCalledTimes(2)
    expect(note).toHaveBeenNthCalledWith(
      1,
      "Hub test pool pricing",
      expect.objectContaining({
        version: 1,
        ...saved.mockLiqPoolSeed.hubPricing,
        impliedWireUsd: "597.946041917935031985",
        shadowValueUsd: "39789.32772571307"
      })
    )
    expect(note).toHaveBeenNthCalledWith(
      2,
      "Hub test pool pricing",
      expect.objectContaining({
        impliedWireUsd: "597.946041917798595368",
        shadowValueUsd: "39789.327725703991051577"
      })
    )
    pools.mockResolvedValueOnce({ rows: [], more: false })
    await expect(run()).rejects.toThrow(/one complete sysio.swap::stat/)
    pools.mockResolvedValueOnce({
      rows: [{ ...ethereum, fee: 30 }],
      more: false
    })
    await expect(run()).rejects.toThrow(/LIQETHP fee/)
    pools.mockResolvedValueOnce({
      rows: [
        {
          ...ethereum,
          pool2: { ...ethereum.pool2, quantity: "66.543341599 WIRE" }
        }
      ],
      more: false
    })
    await expect(run()).rejects.toThrow(/LIQETHP WIRE reserve/)
    holdings.mockResolvedValueOnce({ rows: [], more: false })
    await expect(run()).rejects.toThrow(/swap holding/)
    indices.mockResolvedValueOnce({ rows: [], more: true })
    await expect(run()).rejects.toThrow(/incomplete yield index/)
    indices.mockRejectedValueOnce(new Error("yield index unavailable"))
    await expect(run()).rejects.toThrow(/yield index unavailable/)
    expect(note).toHaveBeenCalledTimes(2)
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

/** Independent ABI observations of the fixture's pool reserves and inherited tuning. */
function poolRow(
  token: string,
  shadow: string,
  shares: string
): SysioContracts.SysioSwapCurrencyStatsType {
  return {
    supply: `${shares} ${token}P`,
    max_supply: `4611686018.427387903 ${token}P`,
    issuer: "sysio.swap",
    pool1: { quantity: `${shadow} ${token}`, contract: "sysio.liq" },
    pool2: { quantity: "66.543341600 WIRE", contract: "sysio.token" },
    fee: 500,
    fee_authority: "sysio",
    locked_shares: `0.000000000 ${token}P`,
    yield_leg: { sym: `9,${token}`, contract: "sysio.liq" },
    conversion_horizon_sec: 30,
    depth_cap_bps: 500,
    clip_floor: "1000",
    last_tick_depth: "0",
    last_tick: "2026-12-30T14:23:53.000"
  }
}
