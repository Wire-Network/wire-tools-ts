import Path from "node:path"
import Fs from "node:fs"
import { ClusterBuildDefaults as PublicDefaults } from "@wireio/cluster-tool"
import { ClusterConfigSchemaCodec } from "@wireio/cluster-tool-shared"
import { SysioContracts } from "@wireio/sdk-core"
import { ClusterManager } from "@wireio/cluster-tool/cluster/ClusterManager"
import { WireClient } from "@wireio/cluster-tool/clients/wire"
import { WireSyndicationTool } from "@wireio/cluster-tool/tools/wire"
import { loadClusterBuildOptionsFile } from "@wireio/cluster-tool/cli/ClusterBuildOptionsArgs"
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
      phase = findPhase(children, "MockLiqPools"),
      registrations = phase.steps.slice(0, -1).map(step => step.input)
    expect(phase.steps.at(-1).runner).toBe(Steps.registry.runVerifyMockLiqPools)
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

  /** Keep the other three legs fixed while varying the nine-decimal SOL seed. */
  function withSolanaSeed(amount: bigint) {
    return {
      ...mockLiqPoolSeed,
      pools: [
        { ...mockLiqPoolSeed.pools[0], initialChainAmount: amount.toString() },
        mockLiqPoolSeed.pools[1]
      ]
    }
  }

  it("rejects the largest schema-valid seed before --force replaces an existing cluster", async () => {
    const options = baseOptions(),
      marker = Path.join(options.clusterPath, "keep"),
      file = Path.join(environment.rootPath, "options.json")
    Fs.mkdirSync(options.clusterPath)
    Fs.writeFileSync(marker, "keep")
    Fs.writeFileSync(
      file,
      JSON.stringify({
        mockLiqPoolSeed: withSolanaSeed(999_999_999_999_999n)
      })
    )
    const create = {
      ...options,
      ...loadClusterBuildOptionsFile(file),
      force: true
    }
    const error =
      /1000784715066656 for backing.*local faucet has 1000000000000000/
    expect(() => PublicDefaults.assertCreateMockLiqPoolSeed(create)).toThrow(
      error
    )
    await expect(ClusterManager.create(create)).rejects.toThrow(error)
    expect(Fs.readFileSync(marker, "utf8")).toBe("keep")
    expect(create).not.toHaveProperty("enableMockSyndicationImport")
  })

  it.each([
    // The faucet funds every operator. Only funded underwriters increase LIQSOL custody.
    [{}, 998_413_893_303_032n],
    [{ batchOperatorCount: 1 }, 998_813_816_620_116n],
    [
      {
        batchOperatorCount: 5,
        batchOperatorUnderwriting: { fundedOperatorCount: 1 }
      },
      998_413_969_985_948n
    ],
    [
      {
        batchOperatorCount: 5,
        batchOperatorUnderwriting: { fundedOperatorCount: 0 }
      },
      998_513_969_985_948n
    ],
    [{ batchOperatorCount: 26, operatorsPerEpoch: 3 }, 993_814_775_156_563n]
  ] as const)(
    "bounds local faucet demand for %j to the exact safe seed",
    (options, maximum) => {
      const check = (amount: bigint) =>
        PublicDefaults.assertCreateMockLiqPoolSeed({
          ...options,
          mockLiqPoolSeed: withSolanaSeed(amount)
        })
      expect(() => check(maximum)).not.toThrow()
      expect(() => check(maximum + 1n)).toThrow(/local faucet/)
    }
  )

  it("checks a flow's own custody plan independently of automatic underwriting", async () => {
    await expect(
      ClusterBuildDefaults.create({
        ...baseOptions(),
        enableMockLiqPools: true,
        mockLiqPoolSeed: withSolanaSeed(999_999_999_999_999n)
      })
    ).rejects.toThrow(/local faucet/)
  })

  it("checks both registered pairs and the actual swap balances before trading", async () => {
    const { context, children } = await ClusterBuildDefaults.create({
        ...baseOptions(),
        enableMockLiqPools: true,
        mockLiqPoolSeed
      }),
      verify = findPhase(children, "MockLiqPools").steps.at(-1),
      signal = new AbortController().signal,
      run = () => verify.runner(context, verify.input, signal),
      swap = context.wire.getSysioContract(
        SysioContracts.SysioContractName.swap
      ),
      liq = context.wire.getSysioContract(SysioContracts.SysioContractName.liq),
      ethereum = poolRow(
        "LIQETH",
        "3.000000003",
        "13.000000004",
        "6.244998002"
      ),
      solana = poolRow(
        "LIQSOL",
        "75.000000001",
        "11.000000002",
        "28.722813235"
      ),
      shadow = {
        token_code: "LIQETH",
        chain_code: "ETHEREUM",
        pair_symbol: "LIQETHP",
        supply: ethereum.pool1.quantity
      },
      solanaShadow = {
        token_code: "LIQSOL",
        chain_code: "SOLANA",
        pair_symbol: "LIQSOLP",
        supply: solana.pool1.quantity
      },
      lower = (code: string) =>
        WireClient.symbolCodeKeyRange(WireSyndicationTool.SymbolKeyField, code)
          .lowerBound
    jest
      .spyOn(context.wire, "getSysioContract")
      .mockImplementation(name =>
        name === SysioContracts.SysioContractName.swap ? swap : liq
      )
    const wire = jest
        .spyOn(context.wire, "getWireBalance")
        .mockResolvedValue(24_000_000_006n),
      holdings = jest.spyOn(liq.tables.accounts, "query").mockResolvedValue({
        rows: [ethereum, solana].map(pool => ({
          balance: pool.pool1.quantity,
          index_checkpoint: "0",
          owed_wire: 0
        })),
        more: false
      }),
      pools = jest
        .spyOn(swap.tables.stat, "query")
        .mockImplementation(async query => ({
          rows: [query.lowerBound === lower("LIQETHP") ? ethereum : solana],
          more: false
        })),
      symbols = jest
        .spyOn(liq.tables.stat, "query")
        .mockImplementation(async query => ({
          rows: [query.lowerBound === lower("LIQETH") ? shadow : solanaShadow],
          more: false
        }))
    await run()
    expect(holdings).toHaveBeenCalledTimes(2)
    expect(wire).toHaveBeenCalledWith("sysio.swap")
    symbols.mockResolvedValueOnce({
      rows: [{ ...shadow, chain_code: "SOLANA" }],
      more: false
    })
    await expect(run()).rejects.toThrow(/Missing LIQETH registration/)
    pools.mockResolvedValueOnce({ rows: [], more: false })
    await expect(run()).rejects.toThrow(/one complete sysio.swap::stat/)
    pools.mockResolvedValueOnce({ rows: [ethereum], more: true })
    await expect(run()).rejects.toThrow(/one complete sysio.swap::stat/)
    for (const [field, expected] of [
      [
        { pool1: { ...ethereum.pool1, contract: "sysio.token" } },
        /shadow reserve/
      ],
      [
        { pool2: { ...ethereum.pool2, quantity: "13.000000003 WIRE" } },
        /WIRE reserve/
      ],
      [{ supply: "6.244998001 LIQETHP" }, /initial shares/],
      [{ issuer: "sysio" }, /issuer/],
      [{ locked_shares: "0.000000001 LIQETHP" }, /locked shares/],
      [{ yield_leg: { contract: "sysio.liq", sym: "9,LIQSOL" } }, /yield leg/],
      [{ fee: 30 }, /LIQETHP fee/],
      [{ fee_authority: "sysio.swap" }, /fee authority/],
      [{ depth_cap_bps: 30 }, /depth cap/],
      [{ conversion_horizon_sec: 60 }, /horizon/],
      [{ clip_floor: "999" }, /clip floor/]
    ] as const) {
      pools.mockResolvedValueOnce({
        rows: [{ ...ethereum, ...field }],
        more: false
      })
      await expect(run()).rejects.toThrow(expected)
    }
    holdings.mockResolvedValueOnce({ rows: [], more: false })
    await expect(run()).rejects.toThrow(/swap holding/)
    wire.mockResolvedValueOnce(24_000_000_005n)
    await expect(run()).rejects.toThrow(/WIRE holding/)
    await expect(
      verify.runner(context, verify.input, AbortSignal.abort())
    ).rejects.toThrow()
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

/** Independent ABI observations for the four distinct reserve amounts. */
function poolRow(
  token: string,
  shadow: string,
  wire: string,
  shares: string
): SysioContracts.SysioSwapCurrencyStatsType {
  return {
    supply: `${shares} ${token}P`,
    max_supply: `4611686018.427387903 ${token}P`,
    issuer: "sysio.swap",
    pool1: { quantity: `${shadow} ${token}`, contract: "sysio.liq" },
    pool2: { quantity: `${wire} WIRE`, contract: "sysio.token" },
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
