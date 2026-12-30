import { identity } from "lodash"
import { z } from "zod"

import { Level } from "@wireio/shared"

import { SchemaCodec } from "../schema/index.js"
import { ChainTokenAmountSchema } from "../types/ChainTokenAmount.js"
import { mapOutpostChains } from "../types/outpostChainCodenames.js"
import { Uint32Schema } from "../types/unsignedIntegers.js"
import { AWSClusterNodeConfigSchema } from "./AWSClusterNodeConfig.js"
import { BatchOperatorUnderwritingConfigSchema } from "./BatchOperatorUnderwritingConfig.js"
import { BindConfigSchema } from "./BindConfig.js"
import { ClusterSignatureProviderConfigSchema } from "./SignatureProviderConfig.js"
import { ExternalOutpostConfigSchema } from "./ExternalOutpostConfig.js"
import {
  EthereumReadConfirmationConfigSchema,
  createUnsetEthereumReadConfirmationConfig
} from "./EthereumReadConfirmationConfig.js"
import { LcoImportConfigSchema } from "./LcoImportConfig.js"
import { MockLiqPoolSeedConfigSchema } from "./MockLiqPoolSeedConfig.js"
import { QueryEngineConfigSchema } from "./QueryEngineConfig.js"

/**
 * Report output format — value matches the file extension. THE one
 * declaration; `cluster-tool`'s `Report.Format` aliases it
 * (`export import Format = ClusterConfigReportFormat`).
 */
export enum ClusterConfigReportFormat {
  csv = "csv",
  md = "md",
  html = "html"
}

/** The resolved report write target (`Report.Config`'s persisted shape). */
export const ClusterConfigReportSchema = z.object({
  /** Absolute directory the report files are written into. */
  path: z.string(),
  /** Report file basename (`<path>/<basename>.<format>`). */
  basename: z.string(),
  /** Formats rendered on write. */
  formats: z.array(z.enum(ClusterConfigReportFormat))
})
/** The resolved report write target — the shape of {@link ClusterConfigReportSchema}. */
export type ClusterConfigReport = z.infer<typeof ClusterConfigReportSchema>

/** Per-sink log levels (`@wireio/shared`'s `Level` identity string enum). */
export const ClusterConfigLoggingLevelsSchema = z.object({
  /** Console sink level. */
  console: z.enum(Level),
  /** File sink level. */
  file: z.enum(Level)
})
/** Per-sink log levels — the shape of {@link ClusterConfigLoggingLevelsSchema}. */
export type ClusterConfigLoggingLevels = z.infer<
  typeof ClusterConfigLoggingLevelsSchema
>

/**
 * Log-file format. `jsonl` (one JSON object per line) is grep-/`jq`-friendly;
 * `text` is the human-readable console-style form. THE one declaration;
 * `cluster-tool`'s `LogFileAppender.Format` aliases it
 * (`export import Format = ClusterConfigLoggingFileFormat`).
 */
export enum ClusterConfigLoggingFileFormat {
  text = "text",
  jsonl = "jsonl"
}

/** Resolved logging configuration as persisted. */
export const ClusterConfigLoggingSchema = z.object({
  /** Per-sink log levels. */
  levels: ClusterConfigLoggingLevelsSchema,
  /** File-appender output format. */
  fileFormat: z.enum(ClusterConfigLoggingFileFormat)
})
/** Resolved logging configuration — the shape of {@link ClusterConfigLoggingSchema}. */
export type ClusterConfigLogging = z.infer<typeof ClusterConfigLoggingSchema>

/** Per-(chain,token) collateral minimum used by operator-eligibility config. */
export const CollateralRequirementSchema = z.object({
  /** SlugName / uint64 chain identifier. */
  chainCode: z.number(),
  /** SlugName / uint64 token identifier. */
  tokenCode: z.number(),
  /** Minimum bonded amount for eligibility, in the token's base units. */
  minimumBond: z.number()
})
/** Per-(chain,token) collateral minimum — the shape of {@link CollateralRequirementSchema}. */
export type CollateralRequirement = z.infer<typeof CollateralRequirementSchema>

/**
 * Each outpost chain's consensus epoch duration, seconds, keyed by its depot codename: the
 * `epoch_duration_sec` the bootstrap writes to that chain's `sysio.epoch::epochcfg` row
 * through its `setconfig`. The depot row is the source of truth once written; this is the
 * value the bootstrap seeds it with.
 */
export const OutpostEpochDurationsSchema = z
  .object(
    mapOutpostChains(chain =>
      z
        .number()
        .int()
        .positive()
        .describe(`The ${chain} outpost chain's consensus epoch duration, seconds`)
    )
  )
  .describe("Each outpost chain's consensus epoch duration, seconds, keyed by its depot codename")
/** Each outpost chain's consensus epoch duration — the shape of {@link OutpostEpochDurationsSchema}. */
export type OutpostEpochDurations = z.infer<typeof OutpostEpochDurationsSchema>

/**
 * Every outpost chain at one consensus epoch duration — the durations a config saved without
 * per-chain durations decodes with, and the ones a caller's `epochDurationSec` gives every
 * chain it names no duration of its own for.
 *
 * @param epochDurationSec - The duration every chain takes, seconds.
 * @returns Each outpost chain's duration.
 */
export function createUniformOutpostEpochDurations(
  epochDurationSec: number
): OutpostEpochDurations {
  return mapOutpostChains(() => epochDurationSec)
}

/** Absolute paths of the resolved binaries a cluster runs. */
export const ClusterExecutablePathsSchema = z.object({
  /** WIRE chain node. */
  nodeop: z.string(),
  /** Key daemon. */
  kiod: z.string(),
  /** WIRE CLI client. */
  clio: z.string(),
  /** Ethereum dev chain. */
  anvil: z.string(),
  /** Solana dev validator. */
  solanaTestValidator: z.string()
})
/** Absolute paths of the resolved binaries — the shape of {@link ClusterExecutablePathsSchema}. */
export type ClusterExecutablePaths = z.infer<
  typeof ClusterExecutablePathsSchema
>

/**
 * Which command produced this cluster tree — controls production-shaped
 * rendering (SHARED-25 AC#4). `local` is what `create` writes; `external` is
 * stamped by `create-external-config`'s Rebind, and is the ONLY kind whose
 * bios / producer nodes drop `sysio::trace_api_plugin`.
 */
export enum ClusterDeploymentKind {
  local = "local",
  external = "external"
}

/**
 * SHARED-31's mandated `--chain-state-db-size-mb` default (MiB); equals
 * nodeop's stock chain-state-db-size-mb (1 GiB), so the always-emitted flag is
 * a no-op until an operator overrides it — uniformity by construction.
 * Raising it raises every node's chainbase mapping, on both commands and in
 * every emitted `start.sh`.
 */
export const DefaultChainStateDbSizeMb = 1_024

/**
 * Default `solana-test-validator --slots-per-epoch`.
 *
 * agave's own default (432 000) keeps a fresh validator at Solana epoch 0 for
 * ~2 days of slot time, and wire-solana's
 * `initialize_pretoken_purchase_history_handler` seeds its history from
 * `current_epoch.checked_sub(1)` — which underflows (`Underflow`, 7418) for as
 * long as the epoch is 0. The liqsol surface therefore cannot be initialized at
 * all on a default-scheduled validator. 100 slots (~40 s) leaves epoch 0 within
 * the validator's first minute, and matches what wire-solana's own
 * `run-wire-postlaunch-local.sh` uses for the same reason.
 *
 * What DOES observe this value, and is therefore shaped by it on a test
 * cluster:
 *
 * - `liqsol_core::report_liq_yield` stamps `Clock::get()?.epoch` into every
 *   `LIQYield` attestation, so the epoch the depot receives ticks every ~40 s
 *   rather than every ~2 days. Nothing asserts on it today; a future depot-side
 *   LIQ_YIELD handler (or any harness expectation written against "the outpost
 *   epoch") would be reading a schedule no real deployment has.
 * - `GlobalConfig.min_late_epoch_slot_gate` defaults to 410 000 slots, so
 *   against a 100-slot epoch the stake-controller's late-epoch gate
 *   (`process_stake_orders` / `process_unstake_orders`) can NEVER open. No
 *   current flow touches those cranks; one that does will see `NotLateEpoch`
 *   and the reason is this default.
 * - `PretokenPurchaseHistory`'s per-epoch ring advances on the same clock.
 *
 * It is persisted (not re-derived per spawn) so `run` and every emitted
 * `start.sh` launch the validator on the SAME schedule `create` bootstrapped on.
 */
export const DefaultSolanaSlotsPerEpoch = 100

/**
 * Every member of a cluster config — the decoded side of {@link ClusterConfigSchema},
 * which validates a persisted config against it once a missing economic duration is filled.
 */
const ClusterConfigShape = z.object({
  /** wire-sysio build directory (binaries + contract artifacts). */
  buildPath: z.string(),
  /** Root directory of this cluster's on-disk state. */
  clusterPath: z.string(),
  /** `<clusterPath>/data` — node data dirs, outpost state, OPP debugging. */
  dataPath: z.string(),
  /** `<clusterPath>/wallet` — the kiod wallet directory. */
  walletPath: z.string(),
  /** Number of producer accounts. */
  producerCount: z.number(),
  /** Number of producer nodes the producers are scheduled across. */
  nodeCount: z.number(),
  /** Number of batch-operator nodes. */
  batchOperatorCount: z.number(),
  /** Number of underwriter nodes. */
  underwriterCount: z.number(),
  /**
   * Number of API nodes — non-producing nodeops that serve the chain HTTP API
   * and `/v1/query/execute` (`sysio::query_engine_plugin`) and join the
   * producing set's p2p mesh.
   */
  apiCount: z.number(),
  /**
   * The consensus epoch duration, seconds, the caller gave every outpost chain it named no
   * duration of its own for in `outpostEpochDurationSec`, or `null` when it gave none and each
   * such chain took its own default (`ClusterConfigProvider.DefaultOutpostEpochDurationSec`).
   * A config saved before per-chain epochs carries the one duration every chain ran at.
   * `null` (not absence) so the slot round-trips through JSON persistence.
   */
  epochDurationSec: z.number().nullable(),
  /**
   * Each outpost chain's consensus epoch duration, seconds — the `epoch_duration_sec` of
   * its `sysio.epoch::setconfig` (see the epoch-duration-per-chain rule). A config saved
   * without it decodes with every chain at `epochDurationSec`.
   */
  outpostEpochDurationSec: OutpostEpochDurationsSchema,
  /**
   * Economic epoch duration, seconds — the `sysio.epoch` clock emissions, collateral
   * withdrawals and producer pay run on, independent of consensus. A config saved without
   * it decodes with `epochDurationSec`, the duration its bootstrap gave the economic clock.
   */
  economicEpochDurationSec: z.number(),
  /**
   * Start of economic epoch 1 as the zone-less UTC stamp `YYYY-MM-DDTHH:MM:SS` that
   * `ClusterConfigProvider.resolve` normalizes it to, or `null` to anchor it at the chain
   * head when the bootstrap configures the clock. `null` (not absence) so the slot
   * round-trips through JSON persistence.
   */
  economicStartTime: z.string().nullable().default(null),
  /**
   * Syndication challenge window, seconds — the `sysio.synd::setconfig.window_sec`
   * the bootstrap writes for every shadow pair; a positive `uint32`, the contract
   * field's range. Schema-defaulted to 60 so a config saved before the window was
   * configurable loads with the value its bootstrap actually wrote.
   */
  syndicationChallengeWindowSec: Uint32Schema.positive().default(60),
  /**
   * `operators_per_epoch` (batch-op group SIZE) override, or `null` to derive
   * it from `batchOperatorCount` at bootstrap. `null` (not absence) so the slot
   * round-trips through JSON persistence.
   */
  operatorsPerEpoch: z.number().nullable().default(null),
  /**
   * `epoch_retention_envelope_log_count` override, or `null` for the bootstrap
   * default. `null` (not absence) so the slot round-trips through JSON.
   */
  epochRetentionEnvelopeLogCount: z.number().nullable().default(null),
  /** Staking warmup, in epochs. */
  warmupEpochs: z.number(),
  /** Staking cooldown, in epochs. */
  cooldownEpochs: z.number(),
  /**
   * `terminate_max_consecutive_misses` override, or `null` for the dev default.
   * `null` (not absence) so the slot round-trips through JSON persistence.
   */
  terminateMaxConsecutiveMisses: z.number().nullable().default(null),
  /**
   * `terminate_max_pct_misses_24h` override, or `null` for the dev default.
   * `null` (not absence) so the slot round-trips through JSON persistence.
   */
  terminateMaxPercentMisses24h: z.number().nullable().default(null),
  /**
   * `terminate_min_pct_samples` override, or `null` for the dev default.
   * `null` (not absence) so the slot round-trips through JSON persistence.
   */
  terminateMinimumPercentSamples: z.number().nullable().default(null),
  /**
   * `terminate_window_ms` override, or `null` for the dev default (24h).
   * `null` (not absence) so the slot round-trips through JSON persistence.
   */
  terminateWindowMs: z.number().nullable().default(null),
  /** wire-ethereum repo root. */
  ethereumPath: z.string(),
  /** wire-solana repo root. */
  solanaPath: z.string(),
  /** Resolved network binding for every daemon. */
  bind: BindConfigSchema,
  /** Resolved binary locations. */
  executables: ClusterExecutablePathsSchema,
  /** Report write target. */
  report: ClusterConfigReportSchema,
  /** Logging configuration. */
  logging: ClusterConfigLoggingSchema,
  /** Batch-operator eligibility minimums, per (chain, token). */
  requiredBatchOperatorCollateral: z.array(CollateralRequirementSchema),
  /** Underwriter eligibility minimums, per (chain, token). */
  requiredUnderwriterCollateral: z.array(CollateralRequirementSchema),
  /** Producer eligibility minimums, per (chain, token). */
  requiredProducerCollateral: z.array(CollateralRequirementSchema),
  /**
   * Per-underwriter collateral fan-out (one row per underwriter, one entry
   * per chain), or `null` for the resolver's defaults. `null` (not absence)
   * so the slot round-trips through JSON persistence.
   */
  underwriterCollateral: z.array(z.array(ChainTokenAmountSchema)).nullable(),
  /**
   * Genesis block-signing K1 public key (`genesis.json`'s `initial_key`) — the
   * bios node's authority. Under `KEY` / `KIOD` this is the well-known dev bios
   * key (byte-identical to every historical cluster); under `SSM` it is the
   * generated-or-adopted bios K1, which necessarily yields a DIFFERENT chain id.
   * Schema-defaulted to `null` so pre-existing configs stay loadable.
   */
  initialKey: z.string().nullable().default(null),
  /**
   * Genesis finalizer BLS public key, or `null` before key provisioning has
   * produced one. `null` (not absence) so the slot round-trips through JSON.
   */
  initialFinalizerKey: z.string().nullable(),
  /**
   * Cluster signature-provider config (how the cluster's own signing keys are
   * handled). Schema-defaulted to
   * `{ type: KEY, ssm: null, kms: null, batchOperatorKeyPolicy: adoptOrCreate }`
   * so pre-existing configs stay loadable.
   */
  signatureProvider: ClusterSignatureProviderConfigSchema,
  /**
   * The cluster's AWS placement — the account its nodes run in, every region its
   * secrets are replicated to, and the SSM publish settings — or `null` when the
   * cluster has none. REQUIRED when `signatureProvider.type` is `SSM`: it
   * sources the secret-id `{cluster}` segment and the region set. Schema-defaulted
   * to `null` so pre-existing configs stay loadable.
   */
  awsClusterNodeConfig: AWSClusterNodeConfigSchema.nullable().default(null),
  /**
   * Already-deployed outposts to run against (external-outpost mode), or `null`
   * for the standard local-anvil/local-solana bootstrap. Schema-defaulted to
   * `null` so pre-existing configs stay loadable.
   */
  externalOutposts: ExternalOutpostConfigSchema.nullable().default(null),
  /**
   * The public key on `bond.judge`'s `owner` and `active` (the `--judge-public-key`
   * create flag), or `null` for the cluster's `initialKey`. Never `null` against
   * external outposts, where the caller must name it.
   */
  judgePublicKey: z.string().nullable().default(null),
  /**
   * The public key on `andon.panic`'s `owner` and `active` (the `--panic-public-key`
   * create flag), or `null` for the cluster's `initialKey`. Never `null` against
   * external outposts, where the caller must name it.
   */
  panicPublicKey: z.string().nullable().default(null),
  /**
   * Whether operator daemons load the OPP-debugging sink plugin AND the cluster
   * starts the debugging server. Schema-defaulted `true`; persisted `false` by
   * `create-external-config --no-debugging-server` (run without a debugging server).
   */
  debuggingServerEnabled: z.boolean().default(true),
  /**
   * Whether the bootstrap seeds the 2 mock shadow-liq yield pools on
   * `sysio.swap` (the `--enable-mock-liq-pools` create flag). Schema-defaulted
   * `false` so pre-existing configs — and every real/external depot — mint no
   * unbacked shadow unless a caller (or a flow's scenario defaults) opts in.
   */
  enableMockLiqPools: z.boolean().default(false),
  /** Explicit local seed quantities, absent for the standard rapid-yield fixture. */
  mockLiqPoolSeed: MockLiqPoolSeedConfigSchema.optional(),
  /** Opt-in bootstrap import of mock bonder positions, with custody backing. */
  enableMockSyndicationImport: z.boolean().default(false),
  /**
   * The `batch_operator_plugin` underwriter role every batch-operator daemon runs
   * (`--enable-batch-operator-underwriting`), or `null` for relay-only operator nodes.
   * Schema-defaulted `null` so a cluster that does not opt in keeps relay-only nodes.
   */
  batchOperatorUnderwriting:
    BatchOperatorUnderwritingConfigSchema.nullable().default(null),
  /**
   * The launch-data (LCO) import the bootstrap runs during epoch zero — the frozen outpost
   * exports (`--ethereum-bootstrap-json-file` / `--solana-bootstrap-json-file`) and their
   * pricing — or `null` when no export was given. Real data, not mock data: allowed against
   * external outposts, where every value must be set rather than a placeholder.
   */
  lcoImport: LcoImportConfigSchema.nullable().default(null),
  /**
   * Which command produced this tree (SHARED-25 AC#4). Schema-defaulted
   * {@link ClusterDeploymentKind.local} so pre-existing configs — and every
   * `create`d cluster — keep `trace_api_plugin` on every role.
   */
  deploymentKind: z
    .enum(ClusterDeploymentKind)
    .default(ClusterDeploymentKind.local),
  /**
   * Uniform `--chain-state-db-size-mb` for EVERY nodeop node, both commands,
   * both phases (SHARED-31). Schema-defaulted to
   * {@link DefaultChainStateDbSizeMb} so pre-existing configs load as 1024 —
   * nodeop's own stock value, i.e. no behavior change until an operator
   * overrides it.
   */
  chainStateDbSizeMb: z.number().default(DefaultChainStateDbSizeMb),
  /**
   * The API nodes' query-engine config (`--query-engine-*`): the `read-mode`
   * and `query-*` limits rendered into every API node's `config.ini` — each
   * only when set. Cluster-wide, like `chainStateDbSizeMb`.
   */
  queryEngine: QueryEngineConfigSchema,
  /**
   * The read confirmation every operator daemon's Ethereum client reads what the
   * outpost emitted at (`--ethereum-read-*`), each member rendered only when set.
   * Cluster-wide, so every operator the harness starts reads alike.
   * Schema-defaulted to all-unset: a config that sets nothing leaves nodeop's
   * defaults in force.
   */
  ethereumRead: EthereumReadConfirmationConfigSchema.default(
    createUnsetEthereumReadConfirmationConfig
  ),
  /**
   * `solana-test-validator --slots-per-epoch` for this cluster, on every start
   * path — see {@link DefaultSolanaSlotsPerEpoch} for why the agave default is
   * unusable here and what observes this value.
   *
   * REQUIRED, with no schema default: `ClusterConfigProvider.resolve` always
   * writes it, so a config without it is not an older config, it is a
   * malformed one — and the value has to be the same on `create`, `run` and
   * `start.sh` or the epoch length silently changes between them.
   */
  solanaSlotsPerEpoch: z.number()
}).refine(
  config => config.mockLiqPoolSeed == null ||
    (config.enableMockLiqPools && config.externalOutposts == null && config.lcoImport == null),
  { message: "mockLiqPoolSeed requires local mock pools without a launch-data import" }
)

/**
 * The members of a persisted config that {@link ClusterConfigSchema} reads before
 * {@link ClusterConfigShape} validates the rest: the caller's consensus epoch duration, and
 * the economic and per-chain durations it stands in for when absent. Every other member
 * passes through untouched.
 */
const ClusterConfigEpochDurationsSchema = z.looseObject({
  /**
   * The caller's consensus epoch duration, seconds, or `null` — the default of a missing
   * economic or per-chain duration, which only a config saved before per-chain epochs lacks.
   */
  epochDurationSec: z.number().nullable(),
  /** Economic epoch duration, seconds — absent in a config saved before the economic clock. */
  economicEpochDurationSec: z.number().optional(),
  /** Each outpost chain's consensus epoch duration — absent in a config saved before per-chain epochs. */
  outpostEpochDurationSec: OutpostEpochDurationsSchema.optional()
})

/**
 * THE canonical cluster configuration — the plain JSON shape persisted to
 * `cluster-config.json` (`ClusterFiles.ConfigFilename`) and flowed through
 * the harness at runtime. `ClusterConfigProvider` (cluster-tool) resolves,
 * loads, and saves it (via {@link ClusterConfigSchemaCodec}); the debugging
 * server, TUI, and flows consume it read-only.
 *
 * Decoding defaults a missing `economicEpochDurationSec`, and a missing
 * `outpostEpochDurationSec` for every outpost chain, to the saved `epochDurationSec` — a
 * field default cannot read a sibling, so the codec fills them before
 * {@link ClusterConfigShape} validates. Only a config saved before those members existed
 * lacks them, and its bootstrap ran every chain and the economic clock at that one duration,
 * so the decode reads back what its depot holds. A config missing them with a `null`
 * `epochDurationSec` has no duration to decode and is refused. Encoding writes the config
 * as it is.
 */
export const ClusterConfigSchema = z.codec(
  ClusterConfigEpochDurationsSchema,
  ClusterConfigShape,
  {
    decode: (persisted): z.input<typeof ClusterConfigShape> =>
      ({
        ...persisted,
        economicEpochDurationSec:
          persisted.economicEpochDurationSec ?? persisted.epochDurationSec,
        outpostEpochDurationSec:
          persisted.outpostEpochDurationSec ??
          createUniformOutpostEpochDurations(persisted.epochDurationSec)
      }) as z.input<typeof ClusterConfigShape>,
    encode: identity
  }
)
/** THE canonical cluster configuration — the schema-inferred shape of {@link ClusterConfigSchema}. */
export type ClusterConfig = z.infer<typeof ClusterConfigSchema>

/** Validated codec for `cluster-config.json` (the single persistence surface). */
export const ClusterConfigSchemaCodec =
  SchemaCodec.create<ClusterConfig>(ClusterConfigSchema)
