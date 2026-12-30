import type {
  AWSClusterNodeConfig,
  BatchOperatorUnderwritingOptions,
  BindOptions,
  ChainTokenAmount,
  ClusterConfigLoggingFileFormat,
  ClusterConfigLoggingLevels,
  ClusterSignatureProviderOptions,
  CollateralRequirement,
  EthereumReadConfirmationOptions,
  LcoImportOptions,
  MockLiqPoolSeedConfig,
  OutpostEpochDurations,
  QueryEngineOptions
} from "@wireio/cluster-tool-shared"
import type { Report } from "../report/Report.js"

/** Caller-facing logging options (the `Options` half of `ClusterConfigLogging`). */
export interface LoggingOptions {
  levels?: Partial<ClusterConfigLoggingLevels>
  fileFormat?: ClusterConfigLoggingFileFormat
}

/**
 * Everything a caller may set when standing up a cluster (CLI or flow). All
 * fields optional; `ClusterConfigProvider.resolve` fills the rest. `bind` / `report` /
 * `logging` are dedicated `Options` types — never `Partial<runtime-class>`.
 */
export interface ClusterBuildOptions {
  // paths
  buildPath?: string
  clusterPath?: string
  ethereumPath?: string
  solanaPath?: string
  force?: boolean
  // topology
  producerCount?: number
  nodeCount?: number
  batchOperatorCount?: number
  underwriterCount?: number
  /**
   * API nodes to plan — non-producing nodeops serving the chain HTTP API and
   * `/v1/query/execute` (`sysio::query_engine_plugin`), meshed with bios + the
   * producer nodes. Default 0 (`--api-count`).
   */
  apiCount?: number
  /**
   * Port pairs to reserve for nodes this run starts itself, outside `NodeConfig.plan`.
   *
   * Defaults to 0 — a flow asks for exactly the nodes it starts. See
   * `BindConfigProvider.claimAdHocPorts`.
   */
  adHocCount?: number
  // epoch
  /**
   * One consensus epoch duration (s) for every outpost chain `outpostEpochDurationSec` names
   * none for — and, raised to the depot's economic floor, the default economic epoch duration.
   * Omit it and each such chain takes its own default
   * (`ClusterConfigProvider.DefaultOutpostEpochDurationSec`).
   */
  epochDurationSec?: number
  /**
   * Each outpost chain's consensus epoch duration (s), keyed by its depot codename — the
   * `epoch_duration_sec` of that chain's `sysio.epoch::setconfig`. A chain left unset takes
   * `epochDurationSec`, or its own default when that is unset too.
   */
  outpostEpochDurationSec?: Partial<OutpostEpochDurations>
  /**
   * Economic epoch duration (s) — omit for `epochDurationSec` raised to the depot's economic
   * floor (`ClusterConfigProvider.MinimumEconomicEpochDurationSec`), or, when that is unset too,
   * `ClusterConfigProvider.DefaultEconomicEpochDurationSec`.
   */
  economicEpochDurationSec?: number
  /**
   * Start of economic epoch 1 (ISO-8601; a stamp without `Z` or a `±HH:MM` offset is read as
   * UTC) — omit to anchor it at the chain head. A past start makes the clock catch up from it
   * after the consensus genesis advance.
   */
  economicStartTime?: string
  /**
   * `sysio.synd::setconfig.window_sec` of every shadow pair — the syndication challenge
   * window, seconds. Flows pin `ProtocolTiming.SyndicationChallengeWindowSec`.
   */
  syndicationChallengeWindowSec?: number
  /** `operators_per_epoch` (batch-op group SIZE) — omit to derive from `batchOperatorCount`. */
  operatorsPerEpoch?: number
  /** `epoch_retention_envelope_log_count` — omit for the bootstrap default. */
  epochRetentionEnvelopeLogCount?: number
  warmupEpochs?: number
  cooldownEpochs?: number
  // network binding
  bindAll?: boolean
  bind?: BindOptions
  /**
   * Seed the 2 mock shadow-liq yield pools (LIQETH, LIQSOL) on `sysio.swap` at
   * bootstrap (`--enable-mock-liq-pools`). Default `false` at every layer. Flows
   * opt in through scenario defaults; a local `wire-cluster-tool create` forces
   * it on; external outposts refuse it. The depot contract gates `regliqpool`
   * to the bootstrap window (epoch 0), so this only ever seeds pre-EpochBootstrap.
   */
  enableMockLiqPools?: boolean
  /** Optional integer LIQ and WIRE amounts for each local mock pool. Requires enabled mock pools. */
  mockLiqPoolSeed?: MockLiqPoolSeedConfig
  /**
   * Import mock LIQSOL/LIQETH bonder positions during epoch zero and back all mock
   * shadow in outpost custody (`--enable-mock-syndication-import`). Default `false`
   * at every layer. Flows opt in through scenario defaults; a local
   * `wire-cluster-tool create` forces it on; external outposts refuse it.
   */
  enableMockSyndicationImport?: boolean
  /**
   * Run the `batch_operator_plugin` underwriter role on every batch-operator daemon, bonding
   * from the operator's own account (`--enable-batch-operator-underwriting`). Default false.
   * Flows opt in through defaults; a local `wire-cluster-tool create` forces it on.
   * Requires a nodeop built with the underwriter role.
   */
  enableBatchOperatorUnderwriting?: boolean
  /**
   * How the underwriter role runs when {@link enableBatchOperatorUnderwriting} is on: which
   * operators the mock import funds and the exposure caps. Flag-less — a flow's
   * `Scenario.defaults` or a build-options document sets it. Every member defaults
   * (`ClusterConfigProvider.resolveBatchOperatorUnderwriting`); setting it with the role off
   * is refused.
   */
  batchOperatorUnderwriting?: BatchOperatorUnderwritingOptions
  // nodeop tuning
  /**
   * Uniform nodeop chain-state DB size in MiB for every node (SHARED-31). Omit
   * for the 1024 default (`DefaultChainStateDbSizeMb` — nodeop's own stock
   * value, so the always-emitted flag is a no-op until it is overridden).
   */
  chainStateDbSizeMb?: number
  /**
   * The API nodes' query engine (`--query-engine-read-mode`,
   * `--query-engine-<limit>`): every member optional; an omitted one leaves
   * nodeop's / the plugin's own default in force. Any SET member is rejected
   * when `apiCount` is 0.
   */
  queryEngine?: QueryEngineOptions
  /**
   * The read confirmation every operator daemon's Ethereum client reads what the
   * outpost emitted at (`--ethereum-read-block-tag`, `--ethereum-read-confirmations`,
   * `--ethereum-read-max-finality-lag-sec`): every member optional; an omitted one
   * leaves nodeop's default in force (`latest`, 12 confirmations, 1152 s). A depth
   * or lag beside a tag other than `latest` is rejected.
   */
  ethereumRead?: EthereumReadConfirmationOptions
  // solana-test-validator tuning
  /**
   * `solana-test-validator --slots-per-epoch` for this cluster. Omit for the
   * {@link DefaultSolanaSlotsPerEpoch} default — agave's own default leaves the
   * validator at Solana epoch 0 for ~2 days, which the liqsol surface cannot be
   * initialized against.
   */
  solanaSlotsPerEpoch?: number
  // termination tuning
  terminateMaxConsecutiveMisses?: number
  terminateMaxPercentMisses24h?: number
  /**
   * `terminate_min_pct_samples`: the duty epochs an operator's membership of a chain must hold
   * before the percent rail can evict it from that chain (the contract accepts 1 to 100). Omit for
   * the dev default, 20.
   */
  terminateMinimumPercentSamples?: number
  terminateWindowMs?: number
  // collateral
  /**
   * Per-(chain, token) minimum bonds a non-bootstrapped producer must post. Omit for
   * `ClusterConfigProvider.DefaultRequiredProducerCollateral`, the launch minimum.
   */
  requiredProducerCollateral?: CollateralRequirement[]
  requiredBatchOperatorCollateral?: CollateralRequirement[]
  requiredUnderwriterCollateral?: CollateralRequirement[]
  underwriterCollateral?: ChainTokenAmount[][]
  // outputs
  report?: Report.Options
  logging?: LoggingOptions
  // signature provider — how the cluster's own signing keys are handled (default KEY)
  signatureProvider?: ClusterSignatureProviderOptions
  /**
   * The cluster's AWS placement (account + replication regions + SSM publish
   * settings). REQUIRED when `signatureProvider.type` is `SSM` — it sources the
   * secret-id `{cluster}` segment and the region set every secret is replicated
   * to. Accepted but unused under `KEY` / `KIOD`.
   */
  awsClusterNodeConfig?: AWSClusterNodeConfig
  // external inputs (file paths → `--bind-config` / `--external-outpost-config`)
  bindConfig?: string
  externalOutpostConfig?: string
  /**
   * The public key on `bond.judge`'s `owner` and `active` (`--judge-public-key`): whoever
   * holds it can rule any `sysio.bond` request, and keeps that reach after `sysio` is handed
   * to governance. When omitted, a cluster with `signatureProvider.kms` adopts or creates
   * the judge's K1 key in KMS, signed only by `signatureProvider.kms.judgeSignerArn` and
   * administered only by `delegateKeyAdminArn`; any other takes the cluster's initial key.
   * REQUIRED with `externalOutpostConfig` without KMS (with KMS, the signer and admin ARNs
   * are), and never the development key there.
   */
  judgePublicKey?: string
  /**
   * The public key on `andon.panic`'s `owner` and `active` (`--panic-public-key`): whoever
   * holds it can pull and clear the depot emergency stop, and keeps that reach after `sysio`
   * is handed to governance. When omitted, a cluster with `signatureProvider.kms` adopts
   * or creates the panic account's K1 key in KMS, signed only by
   * `signatureProvider.kms.panicSignerArn` and administered only by `delegateKeyAdminArn`;
   * any other takes the cluster's initial key. REQUIRED with `externalOutpostConfig` without
   * KMS (with KMS, the signer and admin ARNs are), and never the development key there.
   */
  panicPublicKey?: string
  // launch-data (LCO) import
  /**
   * Path of the frozen Ethereum outpost's pre-launch export (`--ethereum-bootstrap-json-file`,
   * an `EthereumGenesisSnapshot`). The bootstrap imports its stakers' liqETH, its WIRE claims
   * and its LIQETH yield pool during epoch zero.
   */
  ethereumBootstrapJsonFile?: string
  /**
   * Path of the Solana outpost's genesis export (`--solana-bootstrap-json-file`, a
   * `SolanaGenesisSnapshot`). The bootstrap imports its stakers' liqSOL, its WIRE claims and
   * its LIQSOL yield pool during epoch zero.
   */
  solanaBootstrapJsonFile?: string
  /**
   * The launch-data import's pricing, pool tuning and claim funding account. Flag-less — a
   * build-options document or a flow's `Scenario.defaults` sets it. A chain's members require
   * that chain's export; an unset value takes a named placeholder, which external outposts
   * refuse.
   */
  lcoImport?: LcoImportOptions
}
