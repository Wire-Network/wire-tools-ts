import {
  ClusterDeploymentKind,
  DefaultChainStateDbSizeMb,
  DefaultSolanaSlotsPerEpoch,
  SignatureProviderKeyPolicy,
  SignatureProviderType,
  createUnsetEthereumReadConfirmationConfig,
  type ClusterConfig,
  createUniformOutpostEpochDurations
} from "@wireio/cluster-tool-shared"
import { Level } from "@wireio/shared"
import { Constants } from "@wireio/cluster-tool"
import {
  BindConfigProvider,
  ClusterConfigProvider,
  QueryEngineConfigProvider
} from "@wireio/cluster-tool/config"
import { LogFileAppender } from "@wireio/cluster-tool/logging"
import { Report } from "@wireio/cluster-tool/report"
import { Localhost } from "@wireio/cluster-tool/utils"

const Address = Localhost
// Producer / batch / underwriter ports are auto-assigned in production; for this
// fixture derive a deterministic block from named defaults so no port is a bare
// magic literal.
const httpBase = BindConfigProvider.DefaultBiosHttp + 100
const p2pBase = BindConfigProvider.DefaultBiosP2p + 100
const pair = (offset: number) => ({
  http: httpBase + offset,
  p2p: p2pBase + offset
})

/** A complete persisted `cluster-config.json` payload for tests (no env deps).
 *  Typed against the REAL persisted shape so override sites typecheck against
 *  the interface's field types rather than this literal's narrowings. */
export const PersistedFixture: ClusterConfig = {
  buildPath: "/build",
  clusterPath: "/cluster",
  dataPath: "/cluster/data",
  walletPath: "/cluster/wallet",
  producerCount: 21,
  nodeCount: 1,
  batchOperatorCount: 3,
  underwriterCount: 0,
  apiCount: 1,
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
    kiod: { address: Address, port: BindConfigProvider.DefaultKiod },
    nodeop: {
      address: Address,
      ports: {
        bios: {
          http: BindConfigProvider.DefaultBiosHttp,
          p2p: BindConfigProvider.DefaultBiosP2p
        },
        producers: [pair(0)],
        batch: [pair(1), pair(2), pair(3)],
        underwriters: [],
        // One API node, so every role-driven test (`nodeOfRole`, `it.each(Object.values(NodeRole))`)
        // finds a planned node of the api role.
        api: [pair(7)],
        // Two pairs so a fixture-driven tool can start an ad-hoc node (and a second one) without
        // exhausting the pool — `resolve` reserves these for real clusters.
        adHoc: [pair(5), pair(6)]
      }
    },
    anvil: { address: Address, port: BindConfigProvider.DefaultAnvil },
    solana: {
      address: Address,
      ports: {
        http: BindConfigProvider.DefaultSolanaRpc,
        faucet: BindConfigProvider.DefaultSolanaFaucet,
        gossip: BindConfigProvider.DefaultSolanaGossip,
        dynamicRange: {
          first: BindConfigProvider.DefaultSolanaDynamicPortFirst,
          last:
            BindConfigProvider.DefaultSolanaDynamicPortFirst +
            BindConfigProvider.SolanaDynamicPortRangeSize -
            1
        }
      }
    },
    debuggingServer: {
      address: Address,
      port: BindConfigProvider.DefaultDebuggingServer
    }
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
    formats: [Report.Format.csv, Report.Format.md, Report.Format.html]
  },
  logging: {
    levels: { console: Level.info, file: Level.debug },
    fileFormat: LogFileAppender.Format.jsonl
  },
  requiredBatchOperatorCollateral: [],
  requiredUnderwriterCollateral: [],
  requiredProducerCollateral: [],
  underwriterCollateral: null,
  initialKey: Constants.DEV_K1_PUBLIC_KEY,
  initialFinalizerKey: Constants.DEV_BLS_PUBLIC_KEY,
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
  // Nothing set: nodeop's read mode, the plugin's limits.
  queryEngine: QueryEngineConfigProvider.createDefaultOptions(),
  ethereumRead: createUnsetEthereumReadConfirmationConfig(),
  solanaSlotsPerEpoch: DefaultSolanaSlotsPerEpoch
}

/**
 * Offset of the first port pair an EXTRA producer node takes in
 * {@link fixtureProducerTopology} — past every pair {@link PersistedFixture}
 * already assigns, so no two planned nodes share a pair.
 */
const ExtraProducerNodePairOffset = 10

/**
 * The fixture overrides that re-plan it onto `producerNodeCount` producer
 * nodes hosting `producerCount` producers (round-robin, exactly as
 * `NodeConfig.plan` assigns them): `(1, 1)` is the one-producer-per-node shape,
 * `(1, 2)` puts two producers on one node, `(2, 3)` mixes both. Node 0 keeps
 * the fixture's own pair; every further node replays the fixture's
 * deterministic pair block — nothing binds here.
 *
 * @param producerNodeCount - How many producer nodes to plan.
 * @param producerCount - How many producers they host.
 * @returns The topology fields, for {@link fixtureConfig} or a fixture context.
 */
export function fixtureProducerTopologyOverrides(
  producerNodeCount: number,
  producerCount: number
): Partial<ClusterConfig> {
  const producers = Array.from({ length: producerNodeCount }, (_unused, index) =>
    index === 0 ? pair(0) : pair(ExtraProducerNodePairOffset + index)
  )
  return {
    producerCount,
    nodeCount: producerNodeCount,
    bind: {
      ...PersistedFixture.bind,
      nodeop: {
        ...PersistedFixture.bind.nodeop,
        ports: { ...PersistedFixture.bind.nodeop.ports, producers }
      }
    }
  }
}

/**
 * The fixture config re-planned per {@link fixtureProducerTopologyOverrides}.
 *
 * @param producerNodeCount - How many producer nodes to plan.
 * @param producerCount - How many producers they host.
 * @param overrides - Further top-level fixture fields (see {@link fixtureConfig}).
 * @returns The re-planned config.
 */
export function fixtureProducerTopology(
  producerNodeCount: number,
  producerCount: number,
  overrides: Partial<ClusterConfig> = {}
): ClusterConfig {
  return fixtureConfig({
    ...fixtureProducerTopologyOverrides(producerNodeCount, producerCount),
    ...overrides
  })
}

/** Build a `ClusterConfig` from the fixture (via deserialize — no resolve / env).
 *
 * @param overrides - Top-level fixture fields to replace (typed by the fixture
 *   itself). Nested structures are replaced whole — spread the fixture's own
 *   nested object at the call site to change one leaf
 *   (`executables: { ...PersistedFixture.executables, nodeop: "/bin/true" }`).
 */
export function fixtureConfig(
  overrides: Partial<ClusterConfig> = {}
): ClusterConfig {
  return ClusterConfigProvider.deserialize(
    JSON.stringify({ ...PersistedFixture, ...overrides })
  )
}
