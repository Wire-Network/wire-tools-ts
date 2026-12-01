import {
  BatchOperatorUnderwritingConfigSchema,
  ClusterConfigLoggingFileFormat,
  ClusterConfigReportFormat,
  ClusterConfigSchemaCodec,
  ClusterDeploymentKind,
  createUnsetEthereumReadConfirmationConfig,
  createUnsetQueryEngineConfig,
  DefaultChainStateDbSizeMb,
  DefaultSolanaSlotsPerEpoch,
  EthereumReadBlockTag,
  MaximumUint32,
  OutpostChainCodename,
  OutpostEpochDurationsSchema,
  SignatureProviderKeyPolicy,
  SignatureProviderType,
  createUniformOutpostEpochDurations,
  type ClusterConfig,
  type EthereumReadConfirmationConfig
} from "@wireio/cluster-tool-shared"
import { LiqPoolSpec } from "@wireio/opp-typescript-models"
import { Level } from "@wireio/shared"

describe("ClusterConfig shape", () => {
  const config: ClusterConfig = {
    buildPath: "/build",
    clusterPath: "/cluster",
    dataPath: "/cluster/data",
    walletPath: "/cluster/wallet",
    producerCount: 21,
    nodeCount: 1,
    batchOperatorCount: 3,
    underwriterCount: 1,
    apiCount: 0,
    epochDurationSec: 60,
    outpostEpochDurationSec: createUniformOutpostEpochDurations(60),
    economicEpochDurationSec: 60,
    economicStartTime: null,
    syndicationChallengeWindowSec: 60,
    operatorsPerEpoch: null,
    batchOpGroups: null,
    epochRetentionEnvelopeLogCount: null,
    warmupEpochs: 1,
    cooldownEpochs: 1,
    terminateMaxConsecutiveMisses: null,
    terminateMaxPercentMisses24h: null,
    terminateMinimumPercentSamples: null,
    terminateWindowMs: null,
    ethereumPath: "/eth",
    solanaPath: "/sol",
    bind: {
      kiod: { address: "127.0.0.1", port: 8900 },
      nodeop: {
        address: "127.0.0.1",
        ports: {
          bios: { http: 8888, p2p: 9876 },
          producers: [{ http: 8988, p2p: 9976 }],
          batch: [],
          underwriters: [],
          api: [],
          adHoc: []
        }
      },
      anvil: { address: "127.0.0.1", port: 8545 },
      solana: {
        address: "127.0.0.1",
        ports: {
          http: 8899,
          faucet: 9900,
          gossip: 8001,
          dynamicRange: { first: 8100, last: 8200 }
        }
      },
      debuggingServer: { address: "127.0.0.1", port: 9901 }
    },
    executables: {
      nodeop: "/build/bin/nodeop",
      kiod: "/build/bin/kiod",
      clio: "/build/bin/clio",
      anvil: "/usr/bin/anvil",
      solanaTestValidator: "/usr/bin/solana-test-validator"
    },
    report: {
      path: "/cluster/reports",
      basename: "cluster-build",
      formats: [
        ClusterConfigReportFormat.csv,
        ClusterConfigReportFormat.md,
        ClusterConfigReportFormat.html
      ]
    },
    logging: {
      levels: { console: Level.info, file: Level.debug },
      fileFormat: ClusterConfigLoggingFileFormat.jsonl
    },
    requiredBatchOperatorCollateral: [
      { chainCode: 1, tokenCode: 2, minimumBond: 1000 }
    ],
    requiredUnderwriterCollateral: [],
    requiredProducerCollateral: [],
    underwriterCollateral: null,
    initialKey: null,
    initialFinalizerKey: null,
    signatureProvider: {
      type: SignatureProviderType.KEY,
      ssm: null,
      kms: null,
      batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOrCreate
    },
    awsClusterNodeConfig: null,
    externalOutposts: null,
    judgePublicKey: null,
    panicPublicKey: null,
    debuggingServerEnabled: true,
    enableMockLiqPools: false,
    enableMockSyndicationImport: false,
    batchOperatorUnderwriting: null,
    lcoImport: null,
    deploymentKind: ClusterDeploymentKind.local,
    chainStateDbSizeMb: DefaultChainStateDbSizeMb,
    queryEngine: createUnsetQueryEngineConfig(),
    ethereumRead: createUnsetEthereumReadConfirmationConfig(),
    solanaSlotsPerEpoch: DefaultSolanaSlotsPerEpoch
  }

  it("persists the report/logging enum fields as their wire spellings", () => {
    expect(config.report.formats).toEqual(["csv", "md", "html"])
    expect(config.logging.fileFormat).toBe("jsonl")
    expect(config.logging.levels.console).toBe("info")
  })

  it("survives a JSON round-trip with no data loss", () => {
    const rehydrated = JSON.parse(JSON.stringify(config)) as ClusterConfig
    expect(rehydrated).toEqual(config)
  })

  it("carries per-role collateral requirements as plain (chain, token, bond) triples", () => {
    expect(config.requiredBatchOperatorCollateral).toEqual([
      { chainCode: 1, tokenCode: 2, minimumBond: 1000 }
    ])
  })

  it("round-trips through ClusterConfigSchemaCodec with no data loss", () => {
    const rehydrated = ClusterConfigSchemaCodec.deserialize(
      ClusterConfigSchemaCodec.serialize(config)
    )
    expect(rehydrated).toEqual(config)
  })

  it("persists explicit mock syndication opt-in and rejects a non-boolean flag", () => {
    const enabled = ClusterConfigSchemaCodec.deserialize(
      ClusterConfigSchemaCodec.serialize({
        ...config,
        enableMockSyndicationImport: true
      })
    )
    expect(enabled.enableMockSyndicationImport).toBe(true)
    const parsed = JSON.parse(ClusterConfigSchemaCodec.serialize(config))
    parsed.enableMockSyndicationImport = "true"
    expect(() =>
      ClusterConfigSchemaCodec.deserialize(JSON.stringify(parsed))
    ).toThrow()
  })

  it("round-trips an LCO import: export paths, prices and the LiqPoolSpec tuning", () => {
    const imported: ClusterConfig = {
        ...config,
        lcoImport: {
          ethereum: {
            bootstrapJsonFile: "/inputs/ethereum.json",
            nativePriceUsd: "400000000000",
            highestTranchePriceUsd: "30000000",
            pool: LiqPoolSpec.create({
              fee: 30,
              conversionHorizonSec: 86_400,
              depthCapBps: 30,
              clipFloor: 1_000n
            })
          },
          solana: {
            bootstrapJsonFile: "/inputs/solana.json",
            nativePriceUsd: null,
            highestTranchePriceUsd: null,
            pool: null
          },
          dclaimFundingAccount: "sysio"
        }
      },
      rehydrated = ClusterConfigSchemaCodec.deserialize(
        ClusterConfigSchemaCodec.serialize(imported)
      )
    expect(rehydrated).toEqual(imported)
    expect(rehydrated.lcoImport.ethereum.pool.clipFloor).toBe(1_000n)
  })

  it("resolves an absent lcoImport to null and rejects a non-decimal price", () => {
    const parsed = JSON.parse(ClusterConfigSchemaCodec.serialize(config))
    delete parsed.lcoImport
    expect(
      ClusterConfigSchemaCodec.deserialize(JSON.stringify(parsed)).lcoImport
    ).toBeNull()
    parsed.lcoImport = {
      solana: { bootstrapJsonFile: "/inputs/solana.json", nativePriceUsd: "2.5" }
    }
    expect(() =>
      ClusterConfigSchemaCodec.deserialize(JSON.stringify(parsed))
    ).toThrow()
  })

  it.each(["judgePublicKey", "panicPublicKey"] as const)(
    "defaults %s to null and round trips a named key",
    delegateKey => {
      const parsed = JSON.parse(ClusterConfigSchemaCodec.serialize(config))
      delete parsed[delegateKey]
      expect(
        ClusterConfigSchemaCodec.deserialize(JSON.stringify(parsed))[delegateKey]
      ).toBeNull()
      expect(
        ClusterConfigSchemaCodec.deserialize(
          ClusterConfigSchemaCodec.serialize({ ...config, [delegateKey]: "PUB_K1_named" })
        )[delegateKey]
      ).toBe("PUB_K1_named")
      expect(ClusterConfigSchemaCodec.check({ ...config, [delegateKey]: 7 })).toBe(false)
    }
  )

  it("rejects an underwriting config with no exposure cap", () => {
    expect(
      BatchOperatorUnderwritingConfigSchema.safeParse({
        fundedOperatorCount: 1,
        maxExposure: []
      }).success
    ).toBe(false)
  })

  it("loads a legacy config (no signatureProvider/awsClusterNodeConfig/externalOutposts/debuggingServerEnabled/enableMockReserves/enableLaunchWithheldOperations/enableMockLiqPools/deploymentKind/chainStateDbSizeMb) via schema defaults", () => {
    const parsed = JSON.parse(ClusterConfigSchemaCodec.serialize(config))
    delete parsed.signatureProvider
    delete parsed.awsClusterNodeConfig
    delete parsed.externalOutposts
    delete parsed.debuggingServerEnabled
    delete parsed.enableMockSyndicationImport
    delete parsed.batchOperatorUnderwriting
    delete parsed.enableMockLiqPools
    delete parsed.deploymentKind
    delete parsed.chainStateDbSizeMb
    const rehydrated = ClusterConfigSchemaCodec.deserialize(
      JSON.stringify(parsed)
    )
    expect(rehydrated.signatureProvider).toEqual({
      type: SignatureProviderType.KEY,
      ssm: null,
      kms: null,
      batchOperatorKeyPolicy: SignatureProviderKeyPolicy.adoptOrCreate
    })
    expect(rehydrated.awsClusterNodeConfig).toBeNull()
    expect(rehydrated.externalOutposts).toBeNull()
    expect(rehydrated.debuggingServerEnabled).toBe(true)
    expect(rehydrated.enableMockLiqPools).toBe(false)
    expect(rehydrated.enableMockSyndicationImport).toBe(false)
    expect(rehydrated.batchOperatorUnderwriting).toBeNull()
    // A config predating either field loads as the CREATE shape: trace_api on
    // every role, and nodeop's own stock chain-state DB size.
    expect(rehydrated.deploymentKind).toBe(ClusterDeploymentKind.local)
    expect(rehydrated.chainStateDbSizeMb).toBe(DefaultChainStateDbSizeMb)
    expect(rehydrated.chainStateDbSizeMb).toBe(1_024)
  })

  it("round-trips an EXTERNAL deploymentKind + an overridden chain-state DB size", () => {
    // The production-shaped tree create-external-config's Rebind stamps must
    // survive the persisted cluster-config.json it writes.
    const external: ClusterConfig = {
        ...config,
        deploymentKind: ClusterDeploymentKind.external,
        chainStateDbSizeMb: 4_096
      },
      rehydrated = ClusterConfigSchemaCodec.deserialize(
        ClusterConfigSchemaCodec.serialize(external)
      )
    expect(rehydrated.deploymentKind).toBe(ClusterDeploymentKind.external)
    expect(rehydrated.chainStateDbSizeMb).toBe(4_096)
    expect(rehydrated).toEqual(external)
  })

  it("loads a config without ethereumRead as all-unset, leaving nodeop's read defaults in force", () => {
    const parsed = JSON.parse(ClusterConfigSchemaCodec.serialize(config))
    delete parsed.ethereumRead
    expect(
      ClusterConfigSchemaCodec.deserialize(JSON.stringify(parsed)).ethereumRead
    ).toEqual(createUnsetEthereumReadConfirmationConfig())
  })

  it("round-trips a set ethereumRead", () => {
    const tuned: ClusterConfig = {
        ...config,
        ethereumRead: {
          blockTag: EthereumReadBlockTag.safe,
          confirmations: null,
          maxFinalityLagSec: null
        }
      },
      rehydrated = ClusterConfigSchemaCodec.deserialize(
        ClusterConfigSchemaCodec.serialize(tuned)
      )
    expect(rehydrated.ethereumRead.blockTag).toBe(EthereumReadBlockTag.safe)
    expect(rehydrated).toEqual(tuned)
  })

  it("refuses to load a persisted ethereumRead nodeop would refuse: a depth beside a non-latest tag, or past uint32", () => {
    const persisted = JSON.parse(ClusterConfigSchemaCodec.serialize(config)),
      withEthereumRead = (ethereumRead: EthereumReadConfirmationConfig) =>
        JSON.stringify({ ...persisted, ethereumRead })
    expect(() =>
      ClusterConfigSchemaCodec.deserialize(
        withEthereumRead({
          blockTag: EthereumReadBlockTag.safe,
          confirmations: 12,
          maxFinalityLagSec: null
        })
      )
    ).toThrow(/applies only to the latest block tag/)
    expect(() =>
      ClusterConfigSchemaCodec.deserialize(
        withEthereumRead({
          blockTag: null,
          confirmations: null,
          maxFinalityLagSec: MaximumUint32 + 1
        })
      )
    ).toThrow(/maxFinalityLagSec/)
  })

  it("round-trips an overridden solanaSlotsPerEpoch — create's schedule is what run/start.sh get", () => {
    const tuned: ClusterConfig = { ...config, solanaSlotsPerEpoch: 64 },
      rehydrated = ClusterConfigSchemaCodec.deserialize(
        ClusterConfigSchemaCodec.serialize(tuned)
      )
    expect(rehydrated.solanaSlotsPerEpoch).toBe(64)
    expect(rehydrated).toEqual(tuned)
  })

  it("persists deploymentKind as its identity-mapped wire spelling", () => {
    // Every persisted cluster-config.json carries these two strings, and the
    // schema rejects anything else — so a rename of either member is a
    // breaking change to the file format, not an internal refactor.
    expect(ClusterDeploymentKind.local).toBe("local")
    expect(ClusterDeploymentKind.external).toBe("external")
    expect(
      JSON.parse(ClusterConfigSchemaCodec.serialize(config)).deploymentKind
    ).toBe("local")
  })

  it("rejects a deploymentKind outside the enum", () => {
    const parsed = JSON.parse(ClusterConfigSchemaCodec.serialize(config))
    parsed.deploymentKind = "staging"
    expect(() =>
      ClusterConfigSchemaCodec.deserialize(JSON.stringify(parsed))
    ).toThrow()
  })

  it("defaults the epoch-group + termination overrides to null for a legacy config", () => {
    const parsed = JSON.parse(ClusterConfigSchemaCodec.serialize(config))
    delete parsed.operatorsPerEpoch
    delete parsed.batchOpGroups
    delete parsed.epochRetentionEnvelopeLogCount
    delete parsed.terminateMaxConsecutiveMisses
    delete parsed.terminateMaxPercentMisses24h
    delete parsed.terminateMinimumPercentSamples
    delete parsed.terminateWindowMs
    const rehydrated = ClusterConfigSchemaCodec.deserialize(
      JSON.stringify(parsed)
    )
    expect(rehydrated.operatorsPerEpoch).toBeNull()
    expect(rehydrated.batchOpGroups).toBeNull()
    expect(rehydrated.epochRetentionEnvelopeLogCount).toBeNull()
    expect(rehydrated.terminateMaxConsecutiveMisses).toBeNull()
    expect(rehydrated.terminateMaxPercentMisses24h).toBeNull()
    expect(rehydrated.terminateMinimumPercentSamples).toBeNull()
    expect(rehydrated.terminateWindowMs).toBeNull()
  })

  it("round-trips the economic clock, a null start included", () => {
    const anchored = { ...config, economicEpochDurationSec: 360, economicStartTime: "2026-11-01T06:00:00" },
      atHead = ClusterConfigSchemaCodec.deserialize(ClusterConfigSchemaCodec.serialize(config)),
      past = ClusterConfigSchemaCodec.deserialize(ClusterConfigSchemaCodec.serialize(anchored))
    expect(JSON.parse(ClusterConfigSchemaCodec.serialize(config))).toHaveProperty("economicStartTime", null)
    expect(atHead.economicStartTime).toBeNull()
    expect(past.economicEpochDurationSec).toBe(360)
    expect(past.economicStartTime).toBe("2026-11-01T06:00:00")
  })

  it("decodes a config saved before the economic clock with the economic duration of its epoch duration", () => {
    const saved = JSON.parse(
      ClusterConfigSchemaCodec.serialize({ ...config, epochDurationSec: 300 })
    )
    delete saved.economicEpochDurationSec
    delete saved.economicStartTime
    const rehydrated = ClusterConfigSchemaCodec.deserialize(JSON.stringify(saved))
    expect(rehydrated.epochDurationSec).toBe(300)
    expect(rehydrated.economicEpochDurationSec).toBe(300)
    expect(rehydrated.economicStartTime).toBeNull()
    // Every other member decodes as it did before the economic clock existed.
    expect(rehydrated).toEqual({
      ...config,
      epochDurationSec: 300,
      economicEpochDurationSec: 300,
      economicStartTime: null
    })
  })

  it("decodes a config saved before per-chain epochs with every chain at its epoch duration", () => {
    const saved = JSON.parse(
      ClusterConfigSchemaCodec.serialize({ ...config, epochDurationSec: 300 })
    )
    delete saved.outpostEpochDurationSec
    const rehydrated = ClusterConfigSchemaCodec.deserialize(JSON.stringify(saved))
    expect(rehydrated.outpostEpochDurationSec).toEqual({
      [OutpostChainCodename.ETHEREUM]: 300,
      [OutpostChainCodename.SOLANA]: 300
    })
  })

  it("round-trips a null epochDurationSec beside each chain's own duration", () => {
    const chainDefaults = {
        ...config,
        epochDurationSec: null,
        outpostEpochDurationSec: { [OutpostChainCodename.ETHEREUM]: 60, [OutpostChainCodename.SOLANA]: 15 }
      },
      text = ClusterConfigSchemaCodec.serialize(chainDefaults),
      rehydrated = ClusterConfigSchemaCodec.deserialize(text)
    expect(JSON.parse(text)).toHaveProperty("epochDurationSec", null)
    expect(rehydrated.epochDurationSec).toBeNull()
    expect(rehydrated.outpostEpochDurationSec).toEqual(chainDefaults.outpostEpochDurationSec)
  })

  it("refuses a null epochDurationSec with no per-chain durations to decode", () => {
    const saved = JSON.parse(ClusterConfigSchemaCodec.serialize({ ...config, epochDurationSec: null }))
    delete saved.outpostEpochDurationSec
    expect(() => ClusterConfigSchemaCodec.deserialize(JSON.stringify(saved))).toThrow(
      new RegExp(`outpostEpochDurationSec\\.${OutpostChainCodename.ETHEREUM}`)
    )
  })

  it("refuses a missing epochDurationSec, which a saved config always carries", () => {
    const saved = JSON.parse(ClusterConfigSchemaCodec.serialize(config))
    delete saved.epochDurationSec
    expect(() => ClusterConfigSchemaCodec.deserialize(JSON.stringify(saved))).toThrow(/epochDurationSec/)
  })

  it("round-trips per-chain epoch durations that differ from each other and the default", () => {
    const perChain = {
        ...config,
        outpostEpochDurationSec: { [OutpostChainCodename.ETHEREUM]: 60, [OutpostChainCodename.SOLANA]: 150 }
      },
      rehydrated = ClusterConfigSchemaCodec.deserialize(ClusterConfigSchemaCodec.serialize(perChain))
    expect(rehydrated.outpostEpochDurationSec).toEqual(perChain.outpostEpochDurationSec)
    expect(rehydrated.epochDurationSec).toBe(config.epochDurationSec)
  })

  it("refuses per-chain durations that leave out an outpost chain", () => {
    const saved = JSON.parse(ClusterConfigSchemaCodec.serialize(config))
    delete saved.outpostEpochDurationSec[OutpostChainCodename.SOLANA]
    expect(() => ClusterConfigSchemaCodec.deserialize(JSON.stringify(saved))).toThrow(
      new RegExp(OutpostChainCodename.SOLANA)
    )
    expect(OutpostEpochDurationsSchema.safeParse({ [OutpostChainCodename.ETHEREUM]: 60 }).success).toBe(false)
  })

  it.each([
    ["zero", 0],
    ["negative", -60],
    ["fractional", 60.5]
  ])("refuses a %s outpost chain duration — the uint32 of its setconfig", (_label, durationSec) => {
    expect(
      OutpostEpochDurationsSchema.safeParse({
        [OutpostChainCodename.ETHEREUM]: 60,
        [OutpostChainCodename.SOLANA]: durationSec
      }).success
    ).toBe(false)
  })

  it("createUniformOutpostEpochDurations puts every outpost chain at one duration", () => {
    expect(createUniformOutpostEpochDurations(90)).toEqual({
      [OutpostChainCodename.ETHEREUM]: 90,
      [OutpostChainCodename.SOLANA]: 90
    })
  })

  it("keeps a saved economic duration that differs from the epoch duration", () => {
    const rehydrated = ClusterConfigSchemaCodec.deserialize(
      ClusterConfigSchemaCodec.serialize({
        ...config,
        epochDurationSec: 60,
        economicEpochDurationSec: 3_600
      })
    )
    expect(rehydrated.economicEpochDurationSec).toBe(3_600)
  })

  it("refuses a config without the epoch duration its economic default is read from", () => {
    const saved = JSON.parse(ClusterConfigSchemaCodec.serialize(config))
    delete saved.epochDurationSec
    delete saved.economicEpochDurationSec
    expect(() => ClusterConfigSchemaCodec.deserialize(JSON.stringify(saved))).toThrow(
      /epochDurationSec/
    )
  })

  it("refuses a non-numeric economic duration rather than defaulting it", () => {
    const saved = JSON.parse(ClusterConfigSchemaCodec.serialize(config))
    saved.economicEpochDurationSec = "60"
    expect(() => ClusterConfigSchemaCodec.deserialize(JSON.stringify(saved))).toThrow(
      /economicEpochDurationSec/
    )
  })

  it("decodes a config saved before the challenge window was configurable with the 60 s its bootstrap wrote", () => {
    const saved = JSON.parse(ClusterConfigSchemaCodec.serialize(config))
    delete saved.syndicationChallengeWindowSec
    expect(
      ClusterConfigSchemaCodec.deserialize(JSON.stringify(saved))
        .syndicationChallengeWindowSec
    ).toBe(60)
  })

  it("refuses a challenge window outside the positive uint32 range", () => {
    ;[0, -1, 1.5, 4_294_967_296].forEach(windowSec => {
      const saved = JSON.parse(ClusterConfigSchemaCodec.serialize(config))
      saved.syndicationChallengeWindowSec = windowSec
      expect(() =>
        ClusterConfigSchemaCodec.deserialize(JSON.stringify(saved))
      ).toThrow(/syndicationChallengeWindowSec/)
    })
  })

  it("encodes the economic duration a config carries, never re-deriving it", () => {
    expect(
      JSON.parse(
        ClusterConfigSchemaCodec.serialize({
          ...config,
          epochDurationSec: 60,
          economicEpochDurationSec: 360
        })
      )
    ).toMatchObject({ epochDurationSec: 60, economicEpochDurationSec: 360 })
  })
})
