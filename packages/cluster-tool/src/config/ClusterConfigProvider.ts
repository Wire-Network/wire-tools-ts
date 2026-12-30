import Assert from "node:assert"
import Fs from "node:fs"
import { promises as Fsp } from "node:fs"
import Path from "node:path"
import {
  BindConfigSchemaCodec,
  IAMRoleOrUserArnPattern,
  BindOptionsSchema,
  ClusterConfigSchemaCodec,
  ClusterDeploymentKind,
  ClusterFiles,
  createUniformOutpostEpochDurations,
  DefaultChainStateDbSizeMb,
  DefaultSolanaSlotsPerEpoch,
  ExternalOutpostConfigSchemaCodec,
  isKMSCustodiableKeyType,
  isKMSCustodied,
  KMSCustodiedKeyTypes,
  mapOutpostChains,
  MaximumUint32,
  MockLiqPoolSeedConfigSchema,
  OutpostChainCodename,
  OutpostChainCodenames,
  SignatureProviderKeyPolicy,
  SignatureProviderType,
  type AWSClusterNodeConfig,
  type AWSKMSSignatureProviderOptions,
  type AWSKMSSignatureProviderOptionsInput,
  type BatchOperatorUnderwritingConfig,
  type BindConfig,
  type BindOptions,
  type ClusterConfig,
  type ClusterConfigLogging,
  type ClusterExecutablePaths,
  type ClusterSignatureProviderConfig,
  type ClusterSignatureProviderOptions,
  type ClusterTopologyOptions,
  type CollateralRequirement,
  type ExternalOutpostConfig,
  type KeyCustodySettings,
  type LcoImportChainConfig,
  type LcoImportChainOptions,
  type LcoImportConfig,
  type OutpostEpochDurations,
  type QueryEngineOptions
} from "@wireio/cluster-tool-shared"
import { defaultsDeep } from "lodash"
import { asOption, Either } from "@3fv/prelude-ts"
import { Level, NestedError } from "@wireio/shared"
import { TokenAmount } from "@wireio/opp-typescript-models"
import { KeyType, PublicKey, SlugName } from "@wireio/sdk-core"
import { KeyGenerator } from "../clients/wire/KeyGenerator.js"
import { WireClient } from "../clients/wire/WireClient.js"
import {
  ListenAllAddress,
  Localhost,
  toDialAddress,
  toURL
} from "../utils/netUtils.js"
import { getLogger } from "../logging/Logger.js"
import { LogFileAppender } from "../logging/LogFileAppender.js"
import { Report } from "../report/Report.js"
import type { Renderer } from "../utils/Renderer.js"
import { which } from "../utils/fsUtils.js"
import {
  chainStringFromPublicKey,
  isSameSigningKey,
  keyPairFromPrivate,
  publicKeyFromChainString
} from "../utils/keyPairUtils.js"
import type {
  KeyPair,
  WireFinalizerKeyPair,
  WireKeyPair
} from "../types/KeyPair.js"
import { Constants } from "../Constants.js"
import { BatchOperatorSchedule } from "./BatchOperatorSchedule.js"
import { BindConfigProvider } from "./BindConfigProvider.js"
import type {
  ClusterBuildOptions,
  LoggingOptions
} from "./ClusterBuildOptions.js"
// Sibling-module cycle (NodeConfig → NodeConfigIniRenderer → here → NodeConfig):
// every reference on both sides is read inside a function body, never at
// module-init, so whichever module loads first the other is complete by the
// time a value is dereferenced.
import { NodeConfig } from "./NodeConfig.js"
import { EthereumReadConfirmationConfigProvider } from "./EthereumReadConfirmationConfigProvider.js"
import { QueryEngineConfigProvider } from "./QueryEngineConfigProvider.js"
import { KMSClientProvider } from "./KMSClientProvider.js"
import { SSMClientProvider } from "./SSMClientProvider.js"
import { ClusterConfigGenesisRenderer } from "./renderers/ClusterConfigGenesisRenderer.js"

const log = getLogger(__filename)

/** Throw if a required option is missing (fail-fast at the boundary). */
function assertOption<T>(value: T | null, name: string): T {
  Assert.ok(value != null, `ClusterBuildOptions.${name} is required`)
  return value
}

/**
 * Resolve + validate the batch-operator schedule for `options`, returning the
 * roster size. Delegates every invariant to {@link BatchOperatorSchedule.resolve}
 * — the ONE place the shape is derived — so this boundary and the
 * `epoch::setconfig` step can never disagree.
 *
 * Called before {@link ClusterConfigProvider.resolve} touches the binding, so an
 * illegal topology is rejected before a cluster's worth of ports is claimed
 * (and ~15 minutes before `sysio.epoch::schbatchgps` would have reverted).
 *
 * @param options - The caller's topology + epoch overrides.
 * @returns The validated roster size.
 */
function assertBatchOperatorSchedule(options: ClusterBuildOptions): number {
  const {
    batchOperatorCount = ClusterConfigProvider.DefaultBatchOperatorCount,
    operatorsPerEpoch
  } = options
  BatchOperatorSchedule.resolve({ batchOperatorCount, operatorsPerEpoch })
  return batchOperatorCount
}

/**
 * The API-node count — a non-negative safe integer, so `range()` cannot size the
 * bind arrays off a fraction and `peerCapacity` cannot go fractional or negative.
 *
 * @param options - The caller's options (its `apiCount`, if any).
 * @returns The count to plan.
 */
function assertApiCount(options: ClusterBuildOptions): number {
  const { apiCount = ClusterConfigProvider.DefaultApiCount } = options
  Assert.ok(
    Number.isSafeInteger(apiCount) && apiCount >= 0,
    `ClusterConfigProvider: apiCount must be a non-negative safe integer — got ${apiCount}`
  )
  return apiCount
}

/**
 * Each outpost chain's consensus epoch duration: the caller's value for the chain; else the
 * caller's `epochDurationSec`, which every chain it names no duration of its own for takes;
 * else the chain's own default ({@link ClusterConfigProvider.DefaultOutpostEpochDurationSec}).
 * Every duration must be a positive safe integer — the `uint32` the chain's
 * `sysio.epoch::setconfig` takes; the contract owns the floor and ceiling.
 *
 * @param options - The caller's options (its `outpostEpochDurationSec` and
 *   `epochDurationSec`, if any).
 * @returns Every outpost chain's duration.
 */
function resolveOutpostEpochDurations(
  options: ClusterBuildOptions
): OutpostEpochDurations {
  const { epochDurationSec, outpostEpochDurationSec = {} } = options,
    unnamedChainDurations: OutpostEpochDurations = asOption(epochDurationSec)
      .map(createUniformOutpostEpochDurations)
      .getOrElse(ClusterConfigProvider.DefaultOutpostEpochDurationSec),
    durations: OutpostEpochDurations = mapOutpostChains(
      chain => outpostEpochDurationSec[chain] ?? unnamedChainDurations[chain]
    )
  OutpostChainCodenames.forEach(chain =>
    Assert.ok(
      Number.isSafeInteger(durations[chain]) && durations[chain] > 0,
      `ClusterConfigProvider: the ${chain} consensus epoch duration must be a positive safe integer — got ${durations[chain]}`
    )
  )
  return durations
}

/**
 * The economic epoch duration: the caller's; else its `epochDurationSec` raised to the depot's
 * economic floor ({@link ClusterConfigProvider.MinimumEconomicEpochDurationSec}); else the
 * economic default ({@link ClusterConfigProvider.DefaultEconomicEpochDurationSec}), which no
 * per-chain consensus default reaches.
 *
 * @param options - The caller's options (its `economicEpochDurationSec` and
 *   `epochDurationSec`, if any).
 * @returns The economic epoch duration (s).
 */
function resolveEconomicEpochDurationSec(options: ClusterBuildOptions): number {
  const { economicEpochDurationSec, epochDurationSec } = options
  return (
    economicEpochDurationSec ??
    asOption(epochDurationSec)
      .map(durationSec =>
        Math.max(
          durationSec,
          ClusterConfigProvider.MinimumEconomicEpochDurationSec
        )
      )
      .getOrElse(ClusterConfigProvider.DefaultEconomicEpochDurationSec)
  )
}

/**
 * The economic clock's start, normalized by `WireClient.toChainSeconds` — the parser the
 * bootstrap's `seteconomy` step applies — to the zone-less UTC stamp the action takes, so a
 * start the step would refuse is refused here, and the step pushes exactly the value persisted.
 *
 * @param options - The caller's options (its `economicStartTime`, if any).
 * @returns The start as `YYYY-MM-DDTHH:MM:SS` (UTC), or `null` to anchor it at the chain head.
 * @throws NestedError when the start does not parse.
 */
function resolveEconomicStartTime(options: ClusterBuildOptions): string {
  const { economicStartTime = null } = options
  return economicStartTime == null
    ? null
    : Either.try(() => WireClient.toChainSeconds(economicStartTime))
        .ifLeft(error => {
          throw new NestedError(
            "ClusterConfigProvider: economicStartTime must be an ISO-8601 timestamp",
            { cause: error, context: { economicStartTime } }
          )
        })
        .getOrThrow()
}

/**
 * A query-engine setting with no API node to read it is a misconfiguration,
 * not a default: every member the CALLER set requires at least one planned API
 * node. The harness's own defaults
 * (`QueryEngineConfigProvider.createDefaultOptions`) are not caller settings,
 * so they never trip this on a cluster without API nodes.
 *
 * @param apiCount - The planned API-node count.
 * @param queryEngine - The caller's query-engine options.
 * @returns The caller's options, for resolution.
 */
function assertQueryEngineUse(
  apiCount: number,
  queryEngine: QueryEngineOptions = {}
): QueryEngineOptions {
  const setMembers = Object.entries(queryEngine)
    .filter(([, value]) => value != null)
    .map(([member]) => member)
  Assert.ok(
    apiCount > 0 || setMembers.length === 0,
    `ClusterConfigProvider: query-engine settings (${setMembers.join(", ")}) require at least one API node — set apiCount (--api-count)`
  )
  return queryEngine
}

/**
 * Hydrates and persists the cluster configuration — the behavior half of the
 * plain-data `ClusterConfig` shape (`@wireio/cluster-tool-shared`). Plain
 * `ClusterConfig` values flow through the harness; this provider owns the
 * forward resolution ({@link ClusterConfigProvider.resolve}), the reload path
 * ({@link ClusterConfigProvider.load} / {@link ClusterConfigProvider.loadSync}),
 * persistence ({@link ClusterConfigProvider.save}), and every derived-path
 * helper.
 */
export namespace ClusterConfigProvider {
  export const DataSubpath = "data"

  /**
   * The cluster data directory `clusterPath` resolves to — the ONE derivation
   * {@link resolve} persists as `ClusterConfig.dataPath`, so a scenario's
   * pre-bootstrap stage (`FlowScenario.prepare`) writes its wallets and
   * exports exactly where `ctx.config.dataPath` later finds them.
   *
   * @param clusterPath - The cluster directory.
   * @returns `<clusterPath>/data`.
   */
  export function dataPath(clusterPath: string): string {
    return Path.join(clusterPath, DataSubpath)
  }
  /**
   * The `bin/` directory holding the wire-sysio executables, relative to an
   * install prefix (or a build dir). Shared by {@link resolveExecutables} and
   * the standalone API node's `start.sh` exec target, so the two cannot spell
   * the same directory differently.
   */
  export const BinSubpath = "bin"
  export const WalletSubpath = "wallet"
  export const ReportSubpath = "reports"
  export const ConfigFilename = ClusterFiles.ConfigFilename
  export const GenesisFilename = "genesis.json"
  export const DefaultReportBasename = "cluster-build"
  export const DefaultProducerCount = 21
  export const DefaultNodeCount = 1
  export const DefaultBatchOperatorCount = 3
  export const DefaultUnderwriterCount = 0
  /** The shadow token the default underwriting cap is held in. */
  export const DefaultBatchUnderwriterExposureToken = Constants.LIQSOL_CODENAME
  /**
   * The default LIQSOL exposure cap of an underwriting batch operator, in base units: well
   * above a flow's coverage and below the 100 LIQSOL mock import each funded operator holds.
   * Lowering it below a request's coverage leaves that request unbonded.
   */
  export const DefaultBatchUnderwriterMaxExposureUnits = 10_000_000_000n
  /** {@link DefaultBatchUnderwriterMaxExposureUnits} of {@link DefaultBatchUnderwriterExposureToken}. */
  export const DefaultBatchUnderwriterMaxExposure: TokenAmount =
    TokenAmount.create({
      tokenCode: BigInt(SlugName.from(DefaultBatchUnderwriterExposureToken)),
      amount: DefaultBatchUnderwriterMaxExposureUnits
    })

  /** Default outstanding coverage caps for both supported syndication shadows, at depot precision. */
  export const DefaultBatchUnderwriterMaxExposures: readonly TokenAmount[] = [
    DefaultBatchUnderwriterMaxExposure,
    TokenAmount.create({
      tokenCode: BigInt(SlugName.from("LIQETH")),
      amount: DefaultBatchUnderwriterMaxExposureUnits
    })
  ]

  /** The launch minimum LIQETH bond of a non-bootstrapped producer: 0.2 LIQETH, in depot base units. */
  export const DefaultProducerMinimumBondLiqEth = 200_000_000
  /** The launch minimum LIQSOL bond of a non-bootstrapped producer: 5 LIQSOL, in depot base units. */
  export const DefaultProducerMinimumBondLiqSol = 5_000_000_000

  /**
   * The default `requiredProducerCollateral`, written to `sysio.opreg::setconfig`'s
   * `req_prod_collat`: the launch minimum for a non-bootstrapped producer, BOTH shadow liq tokens
   * bonded on WIRE. Bootstrapped genesis producers are exempt. Governance can change it on chain,
   * and an explicit `requiredProducerCollateral` replaces it.
   */
  export const DefaultRequiredProducerCollateral: readonly CollateralRequirement[] = [
    {
      chainCode: Constants.WireChainCode,
      tokenCode: Number(
        SlugName.from(Constants.liqTokenCode(Constants.ETHEREUM_CHAIN_CODENAME))
      ),
      minimumBond: DefaultProducerMinimumBondLiqEth
    },
    {
      chainCode: Constants.WireChainCode,
      tokenCode: Number(
        SlugName.from(Constants.liqTokenCode(Constants.SOLANA_CHAIN_CODENAME))
      ),
      minimumBond: DefaultProducerMinimumBondLiqSol
    }
  ]

  /**
   * Resolve the underwriter role's configuration: `null` when
   * `enableBatchOperatorUnderwriting` is off, else every member defaulted — all bootstrap
   * batch operators funded, {@link DefaultBatchUnderwriterMaxExposures} as the caps — and
   * the pre-funded launch's native `stake` / `reserve` lists validated when the caller sets
   * them (each names every outpost native token exactly once; a stake is positive, a reserve
   * non-negative), as is its Ethereum `gasDriftMarginBps` (a non-negative integer). An unset
   * member is carried unset: the persisted schema defaults it
   * (`BatchOperatorUnderwritingConfig.DefaultStake` / `DefaultReserve` /
   * `DefaultGasDriftMarginBps`), and a cluster-less consumer (`fund-batch-operators`)
   * destructures the same defaults.
   *
   * @param options - The caller's options.
   * @param batchOperatorCount - The resolved batch-operator roster size.
   * @return The configuration, or `null` for relay-only operators.
   * @throws If underwriting options are set with the role off, more operators are funded
   *   than exist, `maxExposure` is empty, a native `stake` / `reserve` list is malformed, or
   *   `gasDriftMarginBps` is not a non-negative integer.
   */
  export function resolveBatchOperatorUnderwriting(
    options: ClusterBuildOptions,
    batchOperatorCount: number
  ): BatchOperatorUnderwritingConfig {
    if (options.enableBatchOperatorUnderwriting !== true) {
      Assert.ok(
        options.batchOperatorUnderwriting == null,
        "ClusterConfigProvider: batchOperatorUnderwriting is set but enableBatchOperatorUnderwriting is off"
      )
      return null
    }
    const fundedOperatorCount =
      options.batchOperatorUnderwriting?.fundedOperatorCount ??
      batchOperatorCount
    Assert.ok(
      Number.isInteger(fundedOperatorCount) &&
        fundedOperatorCount >= 0 &&
        fundedOperatorCount <= batchOperatorCount,
      `ClusterConfigProvider: batchOperatorUnderwriting.fundedOperatorCount ${fundedOperatorCount} must be 0..${batchOperatorCount}`
    )
    const maxExposure = options.batchOperatorUnderwriting?.maxExposure ?? [
      ...DefaultBatchUnderwriterMaxExposures
    ]
    Assert.ok(
      maxExposure.length > 0,
      "ClusterConfigProvider: batchOperatorUnderwriting.maxExposure must name at least one cap"
    )
    const stake = options.batchOperatorUnderwriting?.stake,
      reserve = options.batchOperatorUnderwriting?.reserve,
      gasDriftMarginBps = options.batchOperatorUnderwriting?.gasDriftMarginBps
    assertNativeTokenAmounts("stake", stake, true)
    assertNativeTokenAmounts("reserve", reserve, false)
    Assert.ok(
      gasDriftMarginBps == null ||
        (Number.isInteger(gasDriftMarginBps) && gasDriftMarginBps >= 0),
      `ClusterConfigProvider: batchOperatorUnderwriting.gasDriftMarginBps ${gasDriftMarginBps} must be a non-negative integer of basis points`
    )
    return {
      fundedOperatorCount,
      maxExposure,
      ...(stake != null ? { stake } : {}),
      ...(reserve != null ? { reserve } : {}),
      ...(gasDriftMarginBps != null ? { gasDriftMarginBps } : {})
    }
  }

  /**
   * Validate one native-amount list of `batchOperatorUnderwriting` (`stake` /
   * `reserve`) when the caller set it: it names each outpost native token
   * ({@link Constants.NATIVE_TOKEN_PAIRS}) exactly once, with a positive amount
   * for a stake and a non-negative one for a reserve. A list that is not set is
   * left to the schema default.
   *
   * @param member - Which list is being validated (the config member's name).
   * @param amounts - The list, or nothing when unset.
   * @param positive - Whether every amount must be strictly positive.
   */
  function assertNativeTokenAmounts(
    member: keyof BatchOperatorUnderwritingConfig,
    amounts: readonly TokenAmount[],
    positive: boolean
  ): void {
    if (amounts == null) return
    const nativeCodenames = Constants.NATIVE_TOKEN_PAIRS.map(
        ([, codename]) => codename
      ),
      nativeCodes = nativeCodenames.map(codename =>
        BigInt(SlugName.from(codename))
      ),
      namedOnce = nativeCodes.every(
        code => amounts.filter(amount => amount.tokenCode === code).length === 1
      )
    Assert.ok(
      amounts.length === nativeCodes.length && namedOnce,
      `ClusterConfigProvider: batchOperatorUnderwriting.${member} must name each outpost native token (${nativeCodenames.join(", ")}) exactly once`
    )
    amounts.forEach(amount =>
      Assert.ok(
        positive ? amount.amount > 0n : amount.amount >= 0n,
        `ClusterConfigProvider: batchOperatorUnderwriting.${member} amount for ${SlugName.toString(
          Number(amount.tokenCode)
        )} must be ${positive ? "positive" : "non-negative"} (got ${amount.amount})`
      )
    )
  }
  /**
   * Resolve the launch-data (LCO) import: `null` without an export file, else each exported
   * chain's absolute export path plus its pricing and pool tuning (`null` where unset — the
   * import then takes a placeholder), and the claim funding account.
   *
   * @param options - The caller's options.
   * @return The import configuration, or `null` when no export was given.
   * @throws If `lcoImport` sets a chain whose export file is missing, or is set with no
   *   export at all.
   */
  export function resolveLcoImport(
    options: ClusterBuildOptions
  ): LcoImportConfig {
    const {
      ethereumBootstrapJsonFile: ethereumFile,
      solanaBootstrapJsonFile: solanaFile,
      lcoImport = {}
    } = options
    Assert.ok(
      lcoImport.ethereum == null || ethereumFile != null,
      "ClusterConfigProvider: lcoImport.ethereum is set but ethereumBootstrapJsonFile is not"
    )
    Assert.ok(
      lcoImport.solana == null || solanaFile != null,
      "ClusterConfigProvider: lcoImport.solana is set but solanaBootstrapJsonFile is not"
    )
    if (ethereumFile == null && solanaFile == null) {
      Assert.ok(
        lcoImport.dclaimFundingAccount == null,
        "ClusterConfigProvider: lcoImport is set but no bootstrap JSON file is"
      )
      return null
    }
    return {
      ethereum: resolveLcoImportChain(ethereumFile, lcoImport.ethereum),
      solana: resolveLcoImportChain(solanaFile, lcoImport.solana),
      dclaimFundingAccount: lcoImport.dclaimFundingAccount ?? null
    }
  }

  /**
   * One chain's import: its export resolved absolute and its unset values `null` — explicit
   * `null` because the slot is persisted to `cluster-config.json`.
   */
  function resolveLcoImportChain(
    bootstrapJsonFile: string,
    options: LcoImportChainOptions = {}
  ): LcoImportChainConfig {
    if (bootstrapJsonFile == null) {
      return null
    }
    const {
      nativePriceUsd = null,
      highestTranchePriceUsd = null,
      pool = null
    } = options
    return {
      bootstrapJsonFile: Path.resolve(bootstrapJsonFile),
      nativePriceUsd,
      highestTranchePriceUsd,
      pool
    }
  }

  /** API nodes planned when a caller names no count — aliases the bind resolver's default. */
  export const DefaultApiCount = BindConfigProvider.DefaultApiCount
  /**
   * The Ethereum outpost chain's consensus epoch duration (s) — its
   * `sysio.epoch::epochcfg.epoch_duration_sec` — when a caller names neither the chain's own
   * duration nor an `epochDurationSec`: the cadence a deployed cluster runs its Ethereum
   * epochs at. Changing it changes the duration every such cluster's bootstrap writes for the
   * chain, its outpost's initial roster window, and its shadow pair's syndication refill.
   */
  export const DefaultEthereumEpochDurationSec = 60
  /**
   * The Solana outpost chain's consensus epoch duration (s) — its
   * `sysio.epoch::epochcfg.epoch_duration_sec` — when a caller names neither the chain's own
   * duration nor an `epochDurationSec`: the cadence a deployed cluster runs its Solana epochs
   * at. Changing it changes the duration every such cluster's bootstrap writes for the chain,
   * its outpost's `opp_bootstrap` window, and its shadow pair's syndication refill.
   */
  export const DefaultSolanaEpochDurationSec = 30
  /**
   * Each outpost chain's default consensus epoch duration (s), keyed by its depot codename:
   * the duration of every chain a caller names neither its own duration nor an
   * `epochDurationSec` for. Flows pin theirs in `Scenario.defaults`.
   */
  export const DefaultOutpostEpochDurationSec: Readonly<OutpostEpochDurations> = {
    [OutpostChainCodename.ETHEREUM]: DefaultEthereumEpochDurationSec,
    [OutpostChainCodename.SOLANA]: DefaultSolanaEpochDurationSec
  }
  /**
   * The economic epoch duration (s) — `sysio.epoch::seteconomy`'s `epoch_duration_sec` —
   * when a caller names neither it nor an `epochDurationSec`: the pay period a deployed
   * cluster's emissions, collateral withdrawals and producer pay run on. Independent of every
   * consensus default; changing it changes that period on every such cluster.
   */
  export const DefaultEconomicEpochDurationSec = 300
  /**
   * The shortest economic epoch duration (s) `sysio.epoch::seteconomy` accepts — the
   * contract's `MIN_ECONOMIC_EPOCH_DURATION_SEC`. An economic duration derived from a
   * caller's `epochDurationSec` is raised to it; it must track the contract's floor.
   */
  export const MinimumEconomicEpochDurationSec = 60

  /**
   * The challenge window (`sysio.synd::setconfig.window_sec`) of every shadow pair when a
   * caller names none — 15 minutes, the cadence a deployed cluster runs at. A flow pins
   * its own, shorter, window in its `Scenario.defaults`
   * (`ProtocolTiming.SyndicationChallengeWindowSec`).
   */
  export const DefaultSyndicationChallengeWindowSec = 900

  /**
   * The syndication challenge window — a positive `uint32`, the range of
   * `sysio.synd::setconfig.window_sec`. Exported so `ClusterManager.create`
   * rejects a bad window BEFORE `--force` removes an existing cluster directory;
   * {@link resolve} re-runs it for every other construction path.
   *
   * @param options - The caller's options (its `syndicationChallengeWindowSec`, if any).
   * @returns The window to configure, seconds.
   */
  export function assertSyndicationChallengeWindowSec(
    options: ClusterBuildOptions
  ): number {
    const {
      syndicationChallengeWindowSec = DefaultSyndicationChallengeWindowSec
    } = options
    Assert.ok(
      Number.isInteger(syndicationChallengeWindowSec) &&
        syndicationChallengeWindowSec > 0 &&
        syndicationChallengeWindowSec <= MaximumUint32,
      `ClusterConfigProvider: syndicationChallengeWindowSec must be a positive uint32 — got ${syndicationChallengeWindowSec}`
    )
    return syndicationChallengeWindowSec
  }

  /**
   * Validate and snapshot an explicit seed before any filesystem or port changes.
   *
   * @param options - Build options after applying any automatic local underwriting.
   * @returns The validated quantities, absent for the standard fixture.
   */
  export function assertMockLiqPoolSeed(
    options: ClusterBuildOptions
  ): ClusterConfig["mockLiqPoolSeed"] {
    if (options.mockLiqPoolSeed === undefined) return undefined
    Assert.ok(
      options.externalOutpostConfig == null,
      "mockLiqPoolSeed requires local outposts"
    )
    Assert.ok(
      options.enableMockLiqPools === true,
      "mockLiqPoolSeed requires enableMockLiqPools"
    )
    Assert.ok(
      options.ethereumBootstrapJsonFile == null &&
        options.solanaBootstrapJsonFile == null &&
        options.lcoImport == null,
      "mockLiqPoolSeed cannot be combined with a launch-data import"
    )
    return MockLiqPoolSeedConfigSchema.parse(options.mockLiqPoolSeed)
  }

  /**
   * Resolve the funding inputs before binding ports or replacing a local cluster.
   *
   * @param options - Effective options including the caller's underwriting policy.
   * @returns The roster, funded subset and mock switches used in the custody plan.
   */
  export function resolveMockFunding(options: ClusterBuildOptions) {
    const batchOperatorCount = assertBatchOperatorSchedule(options)
    return {
      batchOperatorCount,
      enableMockLiqPools: options.enableMockLiqPools ?? false,
      enableMockSyndicationImport: options.enableMockSyndicationImport ?? false,
      batchOperatorUnderwriting: resolveBatchOperatorUnderwriting(
        options,
        batchOperatorCount
      )
    } satisfies Partial<ClusterConfig>
  }

  /**
   * Resolve defaults → validate → return a ready config (the only forward
   * construction path; reload uses {@link ClusterConfigProvider.load}).
   *
   * @param options - Caller options.
   * @returns The fully-resolved, validated config.
   */
  export async function resolve(
    options: ClusterBuildOptions
  ): Promise<ClusterConfig> {
    // Pure validation first — the roster shape, the API-node count, and the
    // query-engine settings are arithmetic over the options, and rejecting here
    // means an illegal topology never claims a cluster's worth of ports (nor
    // holds the host-global bind lock) on its way to failing.
    const mockLiqPoolSeed = assertMockLiqPoolSeed(options)
    assertExternalOutpostMockData(options)
    const awsClusterNodeConfig = resolveAWSClusterNodeConfig(
        options.awsClusterNodeConfig
      ),
      signatureProvider = resolveSignatureProvider(
        options.signatureProvider,
        awsClusterNodeConfig
      ),
      judgePublicKey = resolveDelegatePublicKey(
        options,
        "judgePublicKey",
        signatureProvider
      ),
      panicPublicKey = resolveDelegatePublicKey(
        options,
        "panicPublicKey",
        signatureProvider
      ),
      lcoImport = resolveLcoImport(options),
      funding = resolveMockFunding(options),
      apiCount = assertApiCount(options),
      economicStartTime = resolveEconomicStartTime(options),
      syndicationChallengeWindowSec = assertSyndicationChallengeWindowSec(options),
      { epochDurationSec = null } = options,
      queryEngine = QueryEngineConfigProvider.resolve(
        assertQueryEngineUse(apiCount, options.queryEngine)
      ),
      ethereumRead = EthereumReadConfirmationConfigProvider.resolve(
        options.ethereumRead
      ),
      buildPath = assertOption(options.buildPath, "buildPath"),
      clusterPath = assertOption(options.clusterPath, "clusterPath"),
      bind = await resolveBind(options),
      executables = await resolveExecutables(buildPath),
      report = resolveReport(options.report, clusterPath),
      logging = resolveLogging(options.logging),
      externalOutposts = await loadExternalOutposts(
        options.externalOutpostConfig
      )
    assertExternalOutpostTopology(options, externalOutposts)

    return {
      buildPath,
      clusterPath,
      dataPath: dataPath(clusterPath),
      walletPath: Path.join(clusterPath, WalletSubpath),
      producerCount: options.producerCount ?? DefaultProducerCount,
      nodeCount: options.nodeCount ?? DefaultNodeCount,
      ...funding,
      underwriterCount: options.underwriterCount ?? DefaultUnderwriterCount,
      apiCount,
      epochDurationSec,
      outpostEpochDurationSec: resolveOutpostEpochDurations(options),
      economicEpochDurationSec: resolveEconomicEpochDurationSec(options),
      economicStartTime,
      syndicationChallengeWindowSec,
      operatorsPerEpoch: options.operatorsPerEpoch ?? null,
      epochRetentionEnvelopeLogCount:
        options.epochRetentionEnvelopeLogCount ?? null,
      warmupEpochs: options.warmupEpochs ?? 1,
      cooldownEpochs: options.cooldownEpochs ?? 1,
      terminateMaxConsecutiveMisses:
        options.terminateMaxConsecutiveMisses ?? null,
      terminateMaxPercentMisses24h:
        options.terminateMaxPercentMisses24h ?? null,
      terminateMinimumPercentSamples:
        options.terminateMinimumPercentSamples ?? null,
      terminateWindowMs: options.terminateWindowMs ?? null,
      ethereumPath: assertOption(options.ethereumPath, "ethereumPath"),
      solanaPath: assertOption(options.solanaPath, "solanaPath"),
      bind,
      executables,
      report,
      logging,
      requiredBatchOperatorCollateral:
        options.requiredBatchOperatorCollateral ?? [],
      requiredUnderwriterCollateral:
        options.requiredUnderwriterCollateral ?? [],
      requiredProducerCollateral: options.requiredProducerCollateral ?? [
        ...DefaultRequiredProducerCollateral
      ],
      underwriterCollateral: options.underwriterCollateral ?? null,
      // Genesis authority = the well-known dev BIOS key pair, matching the
      // long-green bootstrap (the real finalizer policy is set later via
      // bios::setfinalizer). An SSM cluster REPLACES both of these in
      // `resolveWithBiosKeys` — plain `resolve` is the config-only facade and
      // never performs key generation or SSM I/O.
      initialKey: KeyGenerator.BiosK1Key.publicKey,
      initialFinalizerKey: KeyGenerator.BiosBLSKey.publicKey,
      signatureProvider,
      awsClusterNodeConfig,
      externalOutposts,
      judgePublicKey,
      panicPublicKey,
      debuggingServerEnabled: true,
      ...(mockLiqPoolSeed == null ? {} : { mockLiqPoolSeed }),
      lcoImport,
      // `resolve` is the CREATE path, so the tree it describes is always local;
      // `create-external-config`'s Rebind re-stamps its merged config `external`.
      deploymentKind: ClusterDeploymentKind.local,
      chainStateDbSizeMb:
        options.chainStateDbSizeMb ?? DefaultChainStateDbSizeMb,
      queryEngine,
      ethereumRead,
      solanaSlotsPerEpoch:
        options.solanaSlotsPerEpoch ?? DefaultSolanaSlotsPerEpoch
    }
  }

  /**
   * A resolved config PLUS the genesis-time private key material a build needs
   * before ANY step runs. Deliberately NOT a zod/persisted shape: it carries
   * PRIVATE keys and must never reach `cluster-config.json` (only the publics
   * do, as `config.initialKey` / `config.initialFinalizerKey`).
   */
  export interface ClusterConfigWithBiosKeys {
    /** The resolved config; its `initialKey` / `initialFinalizerKey` ARE these keys' publics. */
    config: ClusterConfig
    /** The bios node's block-signing (K1) key — genesis `initial_key`. */
    biosWire: WireKeyPair
    /** The bios node's finality (BLS) key — genesis `initial_finalizer_key`. */
    biosFinalizer: WireFinalizerKeyPair
  }

  /**
   * Resolve a config together with its genesis-time key material — the ONE
   * entry point `ClusterBuild.create` uses. The bios keys are GENESIS material:
   * `ClusterManager.launch` writes `genesis.json` (and every node's
   * `config.ini`) BEFORE `build.build()` runs, and both renderers see only a
   * `ClusterConfig` — so the keys have to exist at CONFIG-RESOLUTION time, not
   * in a build phase.
   *
   * - `KEY` / `KIOD` → the well-known dev bios keys, byte-identical to every
   *   historical cluster: same `genesis.json`, same chain id, same wallet
   *   imports. No generation, no SSM I/O.
   * - `SSM` → each key is ADOPTED from its SSM parameter when one already
   *   exists (so re-creating a cluster keeps its identity), otherwise generated.
   *   A generated `initial_key` changes `genesis.json`, and therefore the CHAIN
   *   ID, versus a dev-key cluster — expected and unavoidable: the genesis
   *   authority is part of the chain's identity.
   *
   * @param options - Caller options.
   * @returns The resolved config plus the bios key material.
   */
  export async function resolveWithBiosKeys(
    options: ClusterBuildOptions
  ): Promise<ClusterConfigWithBiosKeys> {
    const config = await resolve(options)
    if (config.signatureProvider.type !== SignatureProviderType.SSM) {
      return {
        config,
        biosWire: KeyGenerator.BiosK1Key,
        biosFinalizer: KeyGenerator.BiosBLSKey
      }
    }
    const keyContext = KeyGenerator.context(config.buildPath),
      [biosWire, biosFinalizer] = await Promise.all([
        adoptOrCreateKey(
          config,
          KeyType.K1,
          NodeConfig.BiosName,
          keyContext,
          "bios node block signing (K1) — genesis initial_key"
        ),
        adoptOrCreateKey(
          config,
          KeyType.BLS,
          NodeConfig.BiosName,
          keyContext,
          "bios node finality (BLS) — genesis initial_finalizer_key"
        )
      ])
    return {
      config: {
        ...config,
        initialKey: biosWire.publicKey,
        initialFinalizerKey: biosFinalizer.publicKey
      },
      biosWire,
      biosFinalizer
    }
  }

  /**
   * Adopt an EXISTING SSM key when the AWS account already owns its parameter,
   * else generate a fresh one — the config-time twin of
   * `KeySteps.adoptOrCreateSignatureProviderKey` (D21), which cannot be used
   * here: it lives in the orchestration layer, and these keys are needed BEFORE
   * any step exists. The secret id comes from the ONE renderer
   * ({@link signatureProviderSource}) and the read spans every replication
   * region, so a divergent parameter fails loudly instead of being adopted.
   * The parameter VALUE is never logged.
   *
   * @param config - The resolved cluster config (SSM signature provider).
   * @param keyType - The curve to resolve.
   * @param account - The key's DURABLE handle — the secret-id `{account}` segment.
   * @param keyContext - Binaries the generation backends need.
   * @param purpose - What the key is for (lands in the keygen `extra` record).
   * @returns The adopted or generated key pair.
   */
  async function adoptOrCreateKey<T extends KeyType>(
    config: ClusterConfig,
    keyType: T,
    account: string,
    keyContext: KeyGenerator.Context,
    purpose: string
  ): Promise<KeyPair<T>> {
    const { awsSecretId } = signatureProviderSource(config)(account, keyType),
      // `resolve` derives `ssm.awsRegions` from `awsClusterNodeConfig.regions`,
      // so a resolved SSM config always names its replication set.
      existing = await SSMClientProvider.getParameterAcrossRegions(
        config.signatureProvider.ssm.awsRegions,
        awsSecretId
      )
    if (existing != null) {
      log.info(
        `ClusterConfigProvider: adopting the existing SSM key ${awsSecretId} (${purpose}) — NOT regenerating`
      )
      return keyPairFromPrivate(keyType, existing)
    }
    log.info(
      `ClusterConfigProvider: no SSM key at ${awsSecretId} — generating ${purpose}`
    )
    return KeyGenerator.create(keyType, keyContext, { purpose })
  }

  /**
   * `clusterPath` has exactly ONE author. A `--cluster-build-options-file`
   * document that carries `clusterPath` AND an EXPLICIT `--cluster-path` / `-d`
   * on the command line is a conflict — the operator has said it twice, and
   * silently letting the flag win hides a stale path in the document.
   *
   * A `WIRE_CLUSTER_PATH` environment value is deliberately NOT a conflict: the
   * document outranks ambient env (that is the whole precedence chain —
   * explicit flags > file > env > defaults), so a shell export can never be the
   * "second author".
   *
   * Called by the CLI, which is the only layer that can see whether the flag was
   * EXPLICIT (a yargs `default` seeded from the very document under test is
   * indistinguishable from an operator-supplied value once parsed). It lives
   * here, beside {@link resolve}'s other option-source invariants, so both
   * exclusions have one home.
   *
   * @param fileOptions - The loaded build-options document (`null` when no file was given).
   * @param explicitClusterPath - Whether `--cluster-path` / `-d` appeared on the raw command line.
   * @throws When both sources author `clusterPath`.
   */
  export function assertClusterPathSource(
    fileOptions: ClusterBuildOptions,
    explicitClusterPath: boolean
  ): void {
    Assert.ok(
      fileOptions?.clusterPath == null || !explicitClusterPath,
      `clusterPath is authored twice: the --cluster-build-options-file document sets "clusterPath" (${fileOptions?.clusterPath}) AND an explicit --cluster-path/-d was passed. Drop one. ` +
        "(A WIRE_CLUSTER_PATH environment value is NOT a conflict — the document outranks ambient env.)"
    )
  }

  /**
   * External-outpost mode and underwriters are mutually exclusive: an external
   * cluster's ETH + SOL outposts already run on real chains, so there is no
   * local outpost for an underwriter to bond collateral on or to underwrite
   * against — a non-zero underwriter count would provision accounts and start
   * daemons that can never reach ACTIVE.
   *
   * The check is on the EFFECTIVE count, not on whether the option was passed:
   * an OMITTED `underwriterCount` resolves to {@link DefaultUnderwriterCount}
   * (and the CLI seeds its own default of 1), so external mode requires an
   * EXPLICIT `--underwriter-count 0`. The message distinguishes the two causes
   * because their remedies read differently — "you asked for N" vs "you omitted
   * it and got the default".
   *
   * @param options - The caller's options (its `underwriterCount`, if any).
   * @param externalOutposts - The loaded external-outpost config, or `null` for local mode.
   * @throws When external mode is combined with a non-zero effective underwriter count.
   */
  function assertExternalOutpostTopology(
    options: ClusterBuildOptions,
    _externalOutposts: ExternalOutpostConfig
  ): void {
    const { underwriterCount = DefaultUnderwriterCount } = options,
      cause =
        options.underwriterCount == null
          ? `underwriterCount was omitted, which defaults to ${DefaultUnderwriterCount}`
          : `underwriterCount was set to ${options.underwriterCount}`
    Assert.ok(
      underwriterCount === 0,
      `Swap-underwriter daemons have been removed; underwriterCount must be 0, but ${cause}.`
    )
  }

  /**
   * The {@link ClusterBuildOptions} members that seed mock shadow — refused
   * against external outposts by {@link assertExternalOutpostMockData}.
   */
  export const MockDataOptionKeys = [
    "enableMockLiqPools",
    "enableMockSyndicationImport"
  ] as const satisfies ReadonlyArray<keyof ClusterBuildOptions>

  /**
   * Refuse mock data against EXTERNAL outposts. The mock LIQ pools and the mock
   * syndication import mint shadow that the bootstrap backs with custody on the
   * outposts, and the harness cannot fund or verify custody on outposts it did
   * not deploy. Batch-operator underwriting stays the caller's choice: it is the
   * real role, not mock data.
   *
   * @param options - The caller's options (its `externalOutpostConfig` and mock flags).
   * @throws When external mode is combined with any {@link MockDataOptionKeys} member.
   */
  function assertExternalOutpostMockData(options: ClusterBuildOptions): void {
    const requested = MockDataOptionKeys.filter(key => options[key] === true)
    Assert.ok(
      options.externalOutpostConfig == null || requested.length === 0,
      `Mock data cannot be seeded against external outposts (${requested.join(", ")} set with externalOutpostConfig): the harness cannot back its shadow there.`
    )
  }

  /** What a delegate account's key holder can do, as {@link resolveDelegatePublicKey}'s refusals word it. */
  interface DelegateReach {
    /** The delegate account. */
    readonly account: Constants.DelegateAccount
    /** The KMS settings member naming the principal that may sign with its KMS key. */
    readonly signerArn: DelegateSignerArnOption
    /** What the account does — why a deployed cluster must name the key. */
    readonly holds: string
    /** What the account could never do under a key that cannot sign. */
    readonly acts: string
    /** What anyone could do on a deployed cluster under the development key. */
    readonly exposes: string
  }

  /**
   * The {@link ClusterBuildOptions} members naming the key a delegate account
   * ({@link Constants.DELEGATE_ACCOUNTS}) is created under, each with its account's reach.
   */
  const DelegateReaches = {
    judgePublicKey: {
      account: Constants.JUDGE_ACCOUNT,
      signerArn: "judgeSignerArn",
      holds: "rules every sysio.bond request",
      acts: "rule",
      exposes: "rule a sysio.bond request"
    },
    panicPublicKey: {
      account: Constants.PANIC_ACCOUNT,
      signerArn: "panicSignerArn",
      holds: "pulls and clears the depot emergency stop",
      acts: "pull or clear the depot emergency stop",
      exposes: "pull or clear the depot emergency stop"
    }
  } as const satisfies Partial<Record<keyof ClusterBuildOptions, DelegateReach>>

  /** A {@link ClusterBuildOptions} member naming a delegate account's key (`judgePublicKey`, `panicPublicKey`). */
  export type DelegatePublicKeyOption = keyof typeof DelegateReaches

  /** The KMS settings members naming a delegate key's signer. */
  const DelegateSignerArnOptions = [
    "judgeSignerArn",
    "panicSignerArn"
  ] as const satisfies ReadonlyArray<keyof AWSKMSSignatureProviderOptions>

  /** A KMS settings member naming a delegate key's signer (`judgeSignerArn`, `panicSignerArn`). */
  type DelegateSignerArnOption = (typeof DelegateSignerArnOptions)[number]

  /** The KMS settings member naming the delegate keys' administrator. */
  const DelegateKeyAdminArnOption = "delegateKeyAdminArn" satisfies keyof AWSKMSSignatureProviderOptions

  /** Every KMS settings member naming a delegate key principal. */
  const DelegateKeyArnOptions = [...DelegateSignerArnOptions, DelegateKeyAdminArnOption]

  /** Every {@link DelegatePublicKeyOption}. */
  const DelegatePublicKeyOptions = Object.keys(
    DelegateReaches
  ) as DelegatePublicKeyOption[]

  /**
   * The delegate accounts ({@link Constants.DELEGATE_ACCOUNTS}) whose key KMS
   * custodies: with KMS settings ({@link isKMSCustodiedKey}), each one the caller named
   * no key for. The bootstrap adopts or creates each K1 key by its alias
   * (`KeySteps.adoptOrCreateDelegateKeys`). Without KMS settings none: an unnamed
   * delegate takes the initial key.
   *
   * @param config - The resolved cluster config.
   * @returns The custodied delegate accounts.
   */
  export function custodiedDelegateAccounts(
    config: ClusterConfig
  ): Constants.DelegateAccount[] {
    return DelegatePublicKeyOptions.filter(optionKey => config[optionKey] == null)
      .map(optionKey => DelegateReaches[optionKey].account)
      .filter(account => isKMSCustodiedKey(config, account, KeyType.K1))
  }

  /**
   * The KMS settings member naming the signer of `account`'s key.
   *
   * @param account - A delegate account.
   * @returns `judgeSignerArn` or `panicSignerArn`.
   */
  function delegateSignerArnOption(
    account: Constants.DelegateAccount
  ): DelegateSignerArnOption {
    return DelegateReaches[delegatePublicKeyOption(account)].signerArn
  }

  /**
   * The IAM principal ARN the KMS settings name as the signer of `account`'s key —
   * the one principal its key policy lets sign ({@link delegateSignerArnOption}).
   *
   * @param settings - The key-custody settings (a `ClusterConfig` is one).
   * @param account - A delegate account.
   * @returns The signer's ARN.
   * @throws When the KMS settings name none.
   */
  export function assertDelegateSignerArn(
    settings: KeyCustodySettings,
    account: Constants.DelegateAccount
  ): string {
    const option = delegateSignerArnOption(account),
      signerArn = settings.signatureProvider.kms?.[option]
    Assert.ok(
      signerArn != null,
      `${account}'s KMS key needs signatureProvider.kms.${option}: its key policy lets that principal alone sign with it`
    )
    return signerArn
  }

  /**
   * The IAM role or user the KMS settings name as the delegate keys' administrator —
   * the one principal their key policy lets administer them.
   *
   * @param settings - The key-custody settings (a `ClusterConfig` is one).
   * @returns The administrator's ARN.
   * @throws When the KMS settings name none.
   */
  export function assertDelegateKeyAdminArn(settings: KeyCustodySettings): string {
    const adminArn = settings.signatureProvider.kms?.[DelegateKeyAdminArnOption]
    Assert.ok(
      adminArn != null,
      `a delegate account's KMS key needs signatureProvider.kms.${DelegateKeyAdminArnOption}: its key policy lets that principal alone administer it`
    )
    return adminArn
  }

  /**
   * Refuse a custodied delegate's key adopted from KMS that is the development key
   * against external outposts, as a named one is ({@link resolveDelegatePublicKey}).
   *
   * @param config - The resolved cluster config.
   * @param account - The custodied delegate account.
   * @param publicKey - Its adopted or created key.
   * @throws When the cluster bootstraps against external outposts and the key is the
   *   development key.
   */
  export function assertCustodiedDelegateKey(
    config: ClusterConfig,
    account: Constants.DelegateAccount,
    publicKey: string
  ): void {
    const optionKey = delegatePublicKeyOption(account)
    assertNotDevelopmentKey(
      config.externalOutposts != null,
      optionKey,
      publicKeyFromChainString(publicKey),
      `${optionKey} names no key, and the ${account} key in KMS`
    )
  }

  /**
   * The option naming `account`'s key.
   *
   * @param account - A delegate account.
   * @returns Its {@link DelegatePublicKeyOption}.
   */
  export function delegatePublicKeyOption(
    account: Constants.DelegateAccount
  ): DelegatePublicKeyOption {
    return DelegatePublicKeyOptions.find(
      optionKey => DelegateReaches[optionKey].account === account
    )
  }

  /**
   * The key a delegate account (`bond.judge`, `andon.panic`) is created under, or
   * `null` when none is named: a cluster with KMS settings then custodies one in KMS
   * ({@link custodiedDelegateAccounts}), any other takes the initial key. Whoever
   * holds it keeps the account's reach after `sysio` is handed to governance, so a
   * build against EXTERNAL outposts must name it or custody it in KMS, and may not
   * name the well-known development key.
   *
   * @param options - The caller's options (the named key and `externalOutpostConfig`).
   * @param optionKey - Which delegate's key to resolve.
   * @param signatureProvider - The cluster's resolved signature provider.
   * @returns The key in its canonical `PUB_` spelling, the one `clio create account`
   *   parses whatever spelling the caller used, or `null` when none was named.
   * @throws When the key is not a public key or is a BLS key, which cannot sign a
   *   transaction, or when external mode names the development key (under either
   *   type its private key signs for), or names none without KMS settings or without
   *   the delegate's KMS signer and admin ARNs.
   */
  function resolveDelegatePublicKey(
    options: ClusterBuildOptions,
    optionKey: DelegatePublicKeyOption,
    signatureProvider: ClusterSignatureProviderConfig
  ): string {
    const { [optionKey]: publicKey = null, externalOutpostConfig } = options,
      { account, holds, acts, signerArn } = DelegateReaches[optionKey]
    if (publicKey == null) {
      Assert.ok(
        externalOutpostConfig == null || signatureProvider.kms != null,
        `${optionKey} is required with externalOutpostConfig without signatureProvider.kms: ${account} ${holds}, so a deployed cluster must name the key that holds it or custody one in KMS.`
      )
      ;[signerArn, DelegateKeyAdminArnOption].forEach(option =>
        Assert.ok(
          externalOutpostConfig == null || signatureProvider.kms?.[option] != null,
          `signatureProvider.kms.${option} is required with externalOutpostConfig when ${optionKey} names no key: ${account} ${holds}, so its KMS key policy must name the one principal that signs with it and the one that administers it.`
        )
      )
      return null
    }
    const key = Either.try(() => publicKeyFromChainString(publicKey))
      .ifLeft(error => {
        throw new NestedError(`${optionKey} is not a public key`, {
          cause: error,
          context: { [optionKey]: publicKey }
        })
      })
      .getOrThrow()
    Assert.ok(
      key.type !== KeyType.BLS,
      `${optionKey} is a ${KeyType.BLS} key, which cannot sign a transaction: ${account} could never ${acts}.`
    )
    assertNotDevelopmentKey(externalOutpostConfig != null, optionKey, key, optionKey)
    return chainStringFromPublicKey(key)
  }

  /**
   * Refuse the well-known development key for a delegate account against external
   * outposts, where anyone could sign with it. Checks a named key
   * ({@link resolveDelegatePublicKey}) and a key adopted from KMS
   * ({@link assertCustodiedDelegateKey}) alike.
   *
   * @param external - Whether the cluster bootstraps against external outposts.
   * @param optionKey - The delegate's option, for its reach.
   * @param key - The delegate's key.
   * @param subject - What the refusal calls the key.
   * @throws When `external` and `key` is the development key, under either type its
   *   private key signs for.
   */
  function assertNotDevelopmentKey(
    external: boolean,
    optionKey: DelegatePublicKeyOption,
    key: PublicKey,
    subject: string
  ): void {
    Assert.ok(
      !external || !isSameSigningKey(key, PublicKey.from(Constants.DEV_K1_PUBLIC_KEY)),
      `${subject} is the development key, which externalOutpostConfig refuses: anyone could ${DelegateReaches[optionKey].exposes} on the deployed cluster.`
    )
  }

  /**
   * Normalize + validate the caller's AWS placement: `null` when unset,
   * otherwise a config whose `regions` names at least one region (every secret
   * is replicated to EVERY region — there is no primary).
   *
   * @param options - The caller's AWS cluster-node config (may be omitted).
   * @returns The validated config, or `null`.
   */
  function resolveAWSClusterNodeConfig(
    options: AWSClusterNodeConfig
  ): AWSClusterNodeConfig {
    if (options == null) {
      return null
    }
    Assert.ok(
      options.regions?.length > 0,
      "awsClusterNodeConfig.regions must name at least one AWS region (every secret is replicated to all of them)"
    )
    // Explicit `null` (not absence): the slots are persisted to cluster-config.json,
    // where an `undefined` would DROP the key on serialize.
    return { ...options, ssm: options.ssm ?? null, kms: options.kms ?? null }
  }

  /**
   * The placeholders a KMS alias pattern MUST render: one alias per identity
   * per custodied curve, so a pattern without either would bind two keys to
   * one alias.
   */
  export const KMSAliasRequiredPlaceholders = ["{account}", "{keyType}"] as const

  /**
   * Resolve the KMS custody settings a caller authored: `keyTypes` defaults to
   * every curve KMS can custody ({@link KMSCustodiedKeyTypes} — K1 + EM + ED)
   * and must otherwise be a non-empty, duplicate-free subset of them. (A K1
   * in the roster reaches the batch operators' account keys only — see
   * {@link isKMSCustodiedKey}.)
   *
   * @param kms - The authored settings.
   * @returns The resolved settings.
   */
  function resolveKMSCustody(
    kms: AWSKMSSignatureProviderOptionsInput
  ): AWSKMSSignatureProviderOptions {
    const { keyTypes = [...KMSCustodiedKeyTypes] } = kms
    Assert.ok(
      keyTypes.length > 0,
      `signatureProvider.kms.keyTypes must name at least one curve (${KMSCustodiedKeyTypes.join(", ")})`
    )
    Assert.ok(
      new Set(keyTypes).size === keyTypes.length,
      `signatureProvider.kms.keyTypes must not repeat a curve (got ${keyTypes.join(", ")})`
    )
    keyTypes.forEach(keyType =>
      Assert.ok(
        isKMSCustodiableKeyType(keyType),
        `signatureProvider.kms.keyTypes: KMS custodies ${KMSCustodiedKeyTypes.join(", ")} keys only (got ${keyType})`
      )
    )
    Assert.ok(
      KMSAliasRequiredPlaceholders.every(placeholder =>
        kms.awsKeyAliasPattern.includes(placeholder)
      ),
      `signatureProvider.kms.awsKeyAliasPattern must carry ${KMSAliasRequiredPlaceholders.join(" and ")} — one alias per operator per custodied curve (got "${kms.awsKeyAliasPattern}")`
    )
    DelegateKeyArnOptions.forEach(
      option =>
        Assert.ok(
          kms[option] == null || IAMRoleOrUserArnPattern.test(kms[option]),
          `signatureProvider.kms.${option} must be an IAM role or user ARN (arn:<partition>:iam::<account>:role/… or user/…) — got "${kms[option]}"`
        )
    )
    return { ...kms, keyTypes }
  }

  /**
   * Resolve the cluster signature-provider config: default {@link
   * SignatureProviderType.KEY}, validate that SSM settings are present iff the
   * type is `SSM`, DERIVE the SSM replication regions from
   * `awsClusterNodeConfig.regions` (its one author), validate the optional KMS
   * custody settings (SSM-only; the ONE key region must be a replication
   * region; `keyTypes` resolved per {@link resolveKMSCustody}; the alias
   * pattern must render a KMS alias name for every custodied curve), and
   * default the batch-operator key policy to
   * {@link SignatureProviderKeyPolicy.adoptOrCreate}.
   *
   * @param options - Caller signature-provider options (may be omitted).
   * @param awsClusterNodeConfig - The resolved AWS placement (required under SSM).
   * @returns The resolved, validated config.
   */
  function resolveSignatureProvider(
    options: ClusterSignatureProviderOptions,
    awsClusterNodeConfig: AWSClusterNodeConfig
  ): ClusterSignatureProviderConfig {
    const {
        type = SignatureProviderType.KEY,
        ssm = null,
        kms: authoredKms = null,
        batchOperatorKeyPolicy = SignatureProviderKeyPolicy.adoptOrCreate
      } = options ?? {},
      kms = authoredKms == null ? null : resolveKMSCustody(authoredKms)
    Assert.ok(
      type !== SignatureProviderType.SSM || ssm != null,
      "signatureProvider.ssm (awsSecretIdPattern) is required when type is SSM"
    )
    Assert.ok(
      ssm == null || type === SignatureProviderType.SSM,
      "signatureProvider.ssm is only valid when type is SSM"
    )
    Assert.ok(
      type !== SignatureProviderType.SSM || awsClusterNodeConfig != null,
      "awsClusterNodeConfig is required when signatureProvider.type is SSM (it sources the secret-id {cluster} segment and the replication regions)"
    )
    // The region set has exactly ONE author — name BOTH sources so the operator
    // knows which one to delete.
    Assert.ok(
      ssm?.awsRegions == null || awsClusterNodeConfig == null,
      "signatureProvider.ssm.awsRegions and awsClusterNodeConfig.regions both author the SSM region set — author awsClusterNodeConfig.regions ONLY (signatureProvider.ssm.awsRegions is derived from it)"
    )
    Assert.ok(
      kms == null || type === SignatureProviderType.SSM,
      "signatureProvider.kms is only valid when type is SSM (KMS custodies the K1 / EM / ED keys of an SSM cluster)"
    )
    Assert.ok(
      kms == null || awsClusterNodeConfig.regions.includes(kms.awsRegion),
      `signatureProvider.kms.awsRegion must be one of awsClusterNodeConfig.regions (${awsClusterNodeConfig?.regions?.join(", ")})`
    )
    // Render the pattern once per custodied curve at resolve time so an alias
    // the KMS grammar refuses fails here, not at the first key the bootstrap
    // materializes.
    kms?.keyTypes.forEach(keyType =>
      KMSClientProvider.assertAliasName(
        toSecretId(kms.awsKeyAliasPattern, {
          cluster: awsClusterNodeConfig.account,
          account: KMSClientProvider.aliasAccountSegment(
            Constants.batchOperatorLabel(0)
          ),
          keyType: KeyType[keyType],
          version: kms.version
        })
      )
    )
    Assert.ok(
      batchOperatorKeyPolicy !== SignatureProviderKeyPolicy.adoptOnly ||
        type !== SignatureProviderType.KIOD,
      "signatureProvider.batchOperatorKeyPolicy adoptOnly has no custody store to adopt from under KIOD"
    )
    return {
      type,
      ssm:
        ssm == null
          ? null
          : { ...ssm, awsRegions: awsClusterNodeConfig.regions },
      kms,
      batchOperatorKeyPolicy
    }
  }

  /**
   * Resolve the cluster's network binding. Without `--bind-config` the resolver
   * picks free ports (current behavior). WITH `--bind-config`, the file is
   * classified via {@link BindConfigSchemaCodec}'s `check`:
   * - COMPLETE `BindConfig` → cross-validated against the topology counts, with
   *   any CLI `--bind-*` overrides layered on top (CLI > file). The Solana
   *   port window must be valid and local ports must be compatible with Node
   *   Fetch. No ports are probed or registered.
   * - PARTIAL override → validated via {@link BindOptionsSchema} and merged over
   *   the resolver's picked defaults (CLI > file > resolver).
   *
   * @param options - The caller options (carries `bind`, `bindConfig`, counts).
   * @returns The resolved bind config.
   */
  async function resolveBind(
    options: ClusterBuildOptions
  ): Promise<BindConfig> {
    const { bind: cliBind = {} } = options,
      topology: ClusterTopologyOptions = {
        producerCount: options.nodeCount,
        batchOperatorCount: options.batchOperatorCount,
        underwriterCount: options.underwriterCount,
        apiCount: options.apiCount,
        adHocCount: options.adHocCount,
        bindAll: options.bindAll
      },
      bind =
        options.bindConfig == null
          ? await BindConfigProvider.resolve(cliBind, topology)
          : await resolveBindFromFile(options.bindConfig, cliBind, topology)
    assertRemoteOutpostRequiresExternalConfig(bind, options)
    return bind
  }

  /** Resolve a complete `--bind-config` or merge a partial file over defaults. */
  async function resolveBindFromFile(
    bindConfigFile: string,
    cliBind: BindOptions,
    topology: ClusterTopologyOptions
  ): Promise<BindConfig> {
    const parsed: unknown = JSON.parse(
      await Fsp.readFile(Path.resolve(bindConfigFile), "utf-8")
    )
    if (BindConfigSchemaCodec.check(parsed)) {
      assertBindCardinality(parsed, topology)
      const bind = defaultsDeep({ ...cliBind }, parsed) as BindConfig
      BindConfigProvider.assertValidPortRange(
        bind.solana.ports.dynamicRange,
        "--bind-config solana.dynamicRange"
      )
      const fetchBlocked = BindConfigProvider.locallyBoundPorts(bind).filter(
        port => BindConfigProvider.FetchBlockedPorts.has(port)
      )
      Assert.ok(
        fetchBlocked.length === 0,
        `--bind-config: locally bound ports blocked by Node Fetch: ${fetchBlocked.join(", ")}`
      )
      return bind
    }
    // PARTIAL: validate the override shape, then merge over resolver defaults.
    const fileBind = BindOptionsSchema.parse(parsed) as BindOptions
    return BindConfigProvider.resolve(
      defaultsDeep({ ...cliBind }, fileBind),
      topology
    )
  }

  /** Fail fast when a COMPLETE `--bind-config`'s node counts mismatch the topology. */
  function assertBindCardinality(
    bind: BindConfig,
    topology: ClusterTopologyOptions
  ): void {
    const expect = (label: string, actual: number, want: number): void =>
      Assert.ok(
        actual === want,
        `--bind-config: nodeop.ports.${label} has ${actual} entries but the cluster topology expects ${want}`
      )
    expect(
      "producers",
      bind.nodeop.ports.producers.length,
      topology.producerCount ?? DefaultNodeCount
    )
    expect(
      "batch",
      bind.nodeop.ports.batch.length,
      topology.batchOperatorCount ?? DefaultBatchOperatorCount
    )
    expect(
      "underwriters",
      bind.nodeop.ports.underwriters.length,
      topology.underwriterCount ?? DefaultUnderwriterCount
    )
    expect(
      "api",
      bind.nodeop.ports.api.length,
      topology.apiCount ?? DefaultApiCount
    )
    expect(
      "adHoc",
      bind.nodeop.ports.adHoc.length,
      topology.adHocCount ?? BindConfigProvider.DefaultAdHocCount
    )
  }

  /**
   * A remote `anvil`/`solana` bind address requires `--external-outpost-config`
   * — there is no local outpost chain to bootstrap against a remote endpoint.
   *
   * @param bind - The resolved bind config.
   * @param options - The caller options (for `externalOutpostConfig`).
   */
  function assertRemoteOutpostRequiresExternalConfig(
    bind: BindConfig,
    options: ClusterBuildOptions
  ): void {
    const isRemote = (address: string): boolean =>
      address !== Localhost && address !== ListenAllAddress
    const remotes = [
      isRemote(bind.anvil.address) ? "anvil (Ethereum)" : null,
      isRemote(bind.solana.address) ? "solana" : null
    ].filter((entry): entry is string => entry != null)
    Assert.ok(
      remotes.length === 0 || options.externalOutpostConfig != null,
      `--bind-config binds ${remotes.join(" + ")} to a remote address, which requires ` +
        "--external-outpost-config (no local outpost chain is started for a remote endpoint)"
    )
  }

  /**
   * Load + validate an `--external-outpost-config` file (external-outpost mode).
   * The file is trusted and carries values only, so the decoded config is
   * returned as-is — every field, `rpcUrl` included. Returns `null` for the
   * standard local bootstrap.
   *
   * @param file - Path to the `ExternalOutpostConfig` JSON (may be omitted).
   * @returns The decoded config, or `null`.
   */
  async function loadExternalOutposts(
    file: string
  ): Promise<ExternalOutpostConfig> {
    if (file == null) {
      return null
    }
    return ExternalOutpostConfigSchemaCodec.deserialize(
      await Fsp.readFile(Path.resolve(file), "utf-8")
    )
  }

  /** Resolve + validate every binary path (the build-dir bins + PATH lookups). */
  async function resolveExecutables(
    buildPath: string
  ): Promise<ClusterExecutablePaths> {
    const toBin = (name: string) => Path.join(buildPath, BinSubpath, name)
    const paths: ClusterExecutablePaths = {
      nodeop: toBin("nodeop"),
      kiod: toBin("kiod"),
      clio: toBin("clio"),
      anvil: assertOption(await which("anvil"), "anvil (on PATH)"),
      solanaTestValidator: assertOption(
        await which("solana-test-validator"),
        "solana-test-validator (on PATH)"
      )
    }
    ;[paths.nodeop, paths.kiod, paths.clio].forEach(p =>
      Assert.ok(Fs.existsSync(p), `binary not found at ${p}`)
    )
    return paths
  }

  /** Build the resolved `Report.Config` from the optional caller leaf. */
  function resolveReport(
    options: Report.Options | null,
    clusterPath: string
  ): Report.Config {
    return {
      path: options?.path ?? Path.join(clusterPath, ReportSubpath),
      basename: options?.basename ?? DefaultReportBasename,
      formats: options?.formats ?? [
        Report.Format.csv,
        Report.Format.md,
        Report.Format.html
      ]
    }
  }

  /** Build the resolved `ClusterConfigLogging` from the optional caller leaf. */
  function resolveLogging(
    options: LoggingOptions | null
  ): ClusterConfigLogging {
    return {
      levels: {
        console: options?.levels?.console ?? Level.info,
        file: options?.levels?.file ?? Level.debug
      },
      fileFormat: options?.fileFormat ?? LogFileAppender.Format.jsonl
    }
  }

  /**
   * The genesis.json renderer for a config.
   *
   * @param config - The cluster configuration.
   * @returns A renderer producing the cluster's shared genesis document.
   */
  export function genesisRenderer(config: ClusterConfig): Renderer {
    return new ClusterConfigGenesisRenderer(config)
  }

  /**
   * Absolute path of the persisted config file.
   *
   * @param config - The cluster configuration.
   * @returns `<clusterPath>/cluster-config.json`.
   */
  export function configFilePath(config: ClusterConfig): string {
    return Path.join(config.clusterPath, ConfigFilename)
  }

  /**
   * Absolute path of the shared cluster genesis (every nodeop points
   * `--genesis-json` here).
   *
   * @param config - The cluster configuration.
   * @returns `<clusterPath>/genesis.json`.
   */
  export function genesisFile(config: ClusterConfig): string {
    return Path.join(config.clusterPath, GenesisFilename)
  }

  /**
   * THIS cluster's Ethereum deploy-artifact dir (deploy configs +
   * `outpost-addrs.json` / `liqeth-addrs.json` outputs). Per-cluster BY
   * DESIGN: the pre-rewrite location — `<wire-ethereum>/.local/deployments/`,
   * shared repo state — made parallel flows clobber each other's deploy
   * configs and address files mid-deploy (2026-07-02 pair-1 incident). The
   * harness points `deployLocal.ts` here via `WIRE_ETH_DEPLOYMENTS_PATH`.
   *
   * @param config - The cluster configuration.
   * @returns `<dataPath>/ethereum-deployments`.
   */
  export function ethereumDeploymentsPath(config: ClusterConfig): string {
    return Path.join(config.dataPath, "ethereum-deployments")
  }

  /**
   * Clone `config` with a different report basename — `run` writes
   * `cluster-run.*` beside (never over) `create`'s `cluster-build.*`.
   *
   * @param config - The source configuration (not mutated).
   * @param basename - The report basename for the clone.
   * @returns The cloned configuration.
   */
  export function withReportBasename(
    config: ClusterConfig,
    basename: string
  ): ClusterConfig {
    return { ...config, report: { ...config.report, basename } }
  }

  // ── persistence ──

  /**
   * Serialise `config` to `cluster-config.json` (projecting
   * `underwriterCollateral` bigints).
   *
   * @param config - The config to persist.
   * @returns The persisted config, for chaining.
   */
  export async function save(config: ClusterConfig): Promise<ClusterConfig> {
    await Fsp.writeFile(configFilePath(config), serialize(config))
    return config
  }

  /**
   * Read + rehydrate a config from `path` (async).
   *
   * @param path - Absolute path of a persisted `cluster-config.json`.
   * @returns The rehydrated config.
   */
  export async function load(path: string): Promise<ClusterConfig> {
    return deserialize(await Fsp.readFile(path, "utf-8"))
  }

  /**
   * Read + rehydrate a config from `path` (sync).
   *
   * @param path - Absolute path of a persisted `cluster-config.json`.
   * @returns The rehydrated config.
   */
  export function loadSync(path: string): ClusterConfig {
    return deserialize(Fs.readFileSync(path, "utf-8"))
  }

  /**
   * Serialise `config` to pretty JSON via {@link ClusterConfigSchemaCodec} —
   * zod ENCODE (the `underwriterCollateral` `TokenAmount` bigints project to
   * string int64 inside the schema codec) + `JSON.stringify`.
   *
   * @param config - The config to serialise.
   * @returns The JSON string.
   */
  export function serialize(config: ClusterConfig): string {
    return ClusterConfigSchemaCodec.serialize(config)
  }

  /**
   * Parse + rehydrate a persisted config via {@link ClusterConfigSchemaCodec} —
   * zod DECODE (`underwriterCollateral.amount` restored to a `TokenAmount`;
   * missing `signatureProvider`/`externalOutposts` filled by schema defaults).
   * Does NOT re-claim ports (reload, not resolve) — `run` re-claims them via
   * `BindConfigProvider.claimResolved`.
   *
   * @param input - Raw JSON string.
   * @returns The rehydrated config.
   */
  export function deserialize(input: string): ClusterConfig {
    return ClusterConfigSchemaCodec.deserialize(input)
  }

  /** Substitutions for a signature-provider SSM secret-id pattern. */
  export interface SecretIdSubstitutions {
    /** The AWS account the cluster runs in (`awsClusterNodeConfig.account`). */
    cluster: string
    /** The key's DURABLE handle — an operator handle (`batchop.a`) or a node name (`node_00`). */
    account: string
    /** Key type (curve) name. */
    keyType: string
    /** The OPTIONAL `{version}` token's value — absent unless the pattern uses it. */
    version?: string
  }

  /**
   * Render an SSM secret id from a pattern with `{cluster}` / `{account}` /
   * `{keyType}` / `{version}` placeholders. A placeholder that is unknown — or
   * known but UNFILLED (the optional `{version}` with no value supplied) — fails
   * fast, so a pattern authoring `{version}` throws at plan time rather than
   * publishing to a half-rendered id.
   *
   * @param pattern - The secret-id pattern.
   * @param substitutions - The placeholder values.
   * @returns The rendered secret id.
   */
  export function toSecretId(
    pattern: string,
    substitutions: SecretIdSubstitutions
  ): string {
    return pattern.replace(/\{(\w+)\}/g, (_match, key: string) => {
      const value = substitutions[key as keyof SecretIdSubstitutions]
      Assert.ok(
        value != null,
        `toSecretId: unknown or unfilled placeholder {${key}} in pattern "${pattern}"`
      )
      return value
    })
  }

  /** Builds the {@link KeyGenerator.SignatureProviderSource} for an account's key. */
  export type SignatureProviderSourceFor = (
    account: string,
    keyType: KeyType
  ) => KeyGenerator.SignatureProviderSource

  /**
   * The cluster's AWS account name — the secret-id `{cluster}` value. Fails fast
   * when an SSM cluster carries no `awsClusterNodeConfig` ({@link resolve}
   * enforces it, but a hand-edited `cluster-config.json` can still omit it).
   *
   * @param settings - The key-custody settings.
   * @returns The AWS account name.
   */
  function assertAWSAccountName(
    settings: KeyCustodySettings
  ): AWSClusterNodeConfig["account"] {
    Assert.ok(
      settings.awsClusterNodeConfig != null,
      "ClusterConfigProvider: an SSM signature provider requires awsClusterNodeConfig (the secret-id {cluster} source)"
    )
    return settings.awsClusterNodeConfig.account
  }

  /**
   * Whether `account`'s `keyType` key lives in AWS KMS — the ACCOUNT-level
   * gate over the curve-level `isKMSCustodied`: an SSM cluster with KMS
   * settings custodies the curves its `kms.keyTypes` names there, EXCEPT that
   * a K1 is custodied for the BATCH OPERATORS' WIRE account keys only
   * (`Constants.isBatchOperatorLabel`, the same policy discriminator
   * `KeySteps.assertKeyCreatable` gates the key policy on). A producer / node
   * K1 signs blocks, and nodeop's `producer_plugin` requires a local private
   * key for every WIRE key on a node with producers configured (wire-sysio
   * #768 — `signature_provider_kms_plugin` suits an account key, not a
   * producer's), so those keys stay in Parameter Store whatever the roster
   * says; the genesis identity (`node_bios`) and a flow-provisioned operator's
   * handle are not batch-operator labels either, so theirs do too. Every
   * custody decision — the adopt read, the publish walker, the persisted ref,
   * the daemon spec, the emitted external config — goes through here.
   *
   * A delegate account's K1 (`Constants.DELEGATE_ACCOUNTS`) lives in KMS whenever the
   * cluster has KMS settings, whatever `kms.keyTypes` names: that list gates the keys
   * a daemon signs with, and no daemon signs for a delegate.
   *
   * @param settings - The key-custody settings (a `ClusterConfig` is one).
   * @param account - The key's DURABLE handle (the `{account}` placeholder).
   * @param keyType - The key's curve.
   * @returns `true` when the key is KMS-custodied.
   */
  export function isKMSCustodiedKey(
    settings: KeyCustodySettings,
    account: string,
    keyType: KeyType
  ): boolean {
    return keyType === KeyType.K1 && Constants.isDelegateAccount(account)
      ? settings.signatureProvider.type === SignatureProviderType.SSM &&
          settings.signatureProvider.kms != null
      : isKMSCustodied(settings.signatureProvider, keyType) &&
          (keyType !== KeyType.K1 || Constants.isBatchOperatorLabel(account))
  }

  /**
   * Where an SSM cluster custodies `account`'s `keyType` key — the ONE renderer
   * of every custody id: the `SSM` source carrying the per-key secret id (via
   * {@link toSecretId}; REGION-LESS — the depot plugin resolves the region from
   * the AWS environment), or, for a key the cluster custodies in KMS
   * ({@link isKMSCustodiedKey}), the `KMS` source: the ONE key region plus the
   * alias rendered from the KMS pattern (same placeholders, `{account}` dots
   * mapped per `KMSClientProvider.aliasAccountSegment`). Nothing under KEY /
   * KIOD — those have no custody store to adopt from or publish to. The adopt
   * read, the publish write, the persisted ref and the daemon spec all render
   * through here, so none of them can disagree on an id.
   *
   * @param settings - The key-custody settings (a `ClusterConfig` is one).
   * @param account - The key's DURABLE handle (the `{account}` placeholder).
   * @param keyType - The key's curve.
   * @returns The custody source, or nothing when the key has no custody store.
   */
  export function custodySource(
    settings: KeyCustodySettings,
    account: string,
    keyType: KeyType
  ): KeyGenerator.SignatureProviderSource {
    const provider = settings.signatureProvider
    if (provider.type !== SignatureProviderType.SSM) return null
    return isKMSCustodiedKey(settings, account, keyType)
      ? {
          type: SignatureProviderType.KMS,
          awsKmsRegion: provider.kms.awsRegion,
          awsKmsKeyId: KMSClientProvider.assertAliasName(
            toSecretId(provider.kms.awsKeyAliasPattern, {
              cluster: assertAWSAccountName(settings),
              account: KMSClientProvider.aliasAccountSegment(account),
              keyType: KeyType[keyType],
              version: provider.kms.version
            })
          )
        }
      : {
          type: SignatureProviderType.SSM,
          awsSecretId: toSecretId(provider.ssm.awsSecretIdPattern, {
            cluster: assertAWSAccountName(settings),
            account,
            keyType: KeyType[keyType],
            version: provider.ssm.version
          })
        }
  }

  /**
   * Build the per-key signature-provider source for a cluster's provider config —
   * `KEY` → inline (byte-identical), `KIOD` → the kiod wallet URL, and under
   * `SSM` the custody source {@link custodySource} renders (`SSM:<secretId>` or
   * `KMS:<region>:<alias>`). Threaded into the node / operator-daemon
   * `--signature-provider` args so an SSM/KIOD/KMS cluster's daemons obtain
   * their keys accordingly. The bios genesis dev key is NOT SSM/KIOD-managed —
   * callers that render it force {@link KeyGenerator.DefaultKeySource}.
   *
   * @param config - The resolved cluster config.
   * @returns A `(account, keyType) => source` builder.
   */
  export function signatureProviderSource(
    config: ClusterConfig
  ): SignatureProviderSourceFor {
    const provider = config.signatureProvider,
      kiodUrl = toURL(
        config.bind.kiod.port,
        toDialAddress(config.bind.kiod.address)
      )
    return (account, keyType) =>
      custodySource(config, account, keyType) ??
      KeyGenerator.keySource(provider, "", kiodUrl)
  }

  /**
   * Resolve the key-custody settings a CLUSTER-LESS command works with — the
   * same validation {@link resolve} applies to a cluster's `signatureProvider` +
   * `awsClusterNodeConfig` (SSM settings present iff the type is SSM, the region
   * set derived from the placement, the KMS settings checked), without
   * binaries, ports or a cluster directory.
   *
   * @param options - The caller's build options (the document + the merged
   *   `--aws-cluster-node-config` / `--signature-provider-*` sources).
   * @returns The validated settings.
   */
  export function resolveKeyCustody(
    options: ClusterBuildOptions
  ): KeyCustodySettings {
    const awsClusterNodeConfig = resolveAWSClusterNodeConfig(
      options.awsClusterNodeConfig
    )
    return {
      signatureProvider: resolveSignatureProvider(
        options.signatureProvider,
        awsClusterNodeConfig
      ),
      awsClusterNodeConfig
    }
  }
}
