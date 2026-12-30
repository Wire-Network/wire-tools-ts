import Assert from "node:assert"
import {
  mapOutpostChains,
  OutpostChainCodenames,
  SignatureProviderKeyPolicy,
  SignatureProviderType,
  type ClusterConfig,
  type CollateralRequirement,
  type PerOutpostChain
} from "@wireio/cluster-tool-shared"
import { range } from "lodash"
import { LAMPORTS_PER_SOL } from "@solana/web3.js"
import { OperatorType } from "@wireio/opp-typescript-models"
import { getLogger, type Logger } from "../logging/Logger.js"
import { SlugName, SysioContracts } from "@wireio/sdk-core"
import { WireClient } from "../clients/wire/WireClient.js"
import { Constants, ProtocolTiming } from "../Constants.js"
import { EthereumWallet } from "../clients/ethereum/EthereumWallet.js"
import {
  BatchOperatorSchedule,
  FixedScheduleGroups
} from "../config/BatchOperatorSchedule.js"
import { ClusterConfigProvider } from "../config/ClusterConfigProvider.js"
import { DaemonConfig } from "../config/DaemonConfig.js"
import { NodeConfig, NodeRole, producerName } from "../config/NodeConfig.js"
import { WireLcoImportTool } from "../tools/wire/WireLcoImportTool.js"
import { formatWireAsset } from "../tools/wire/WireUserTool.js"
import { verifyStep } from "./StepTools.js"
import type { ClusterBuildOptions } from "../config/ClusterBuildOptions.js"

import { Report } from "../report/Report.js"
import { EthereumFundingTool } from "../tools/ethereum/EthereumFundingTool.js"
import { OperatorDaemonTool } from "../tools/wire/OperatorDaemonTool.js"
import { WireOperatorProvisioningTool } from "../tools/wire/WireOperatorProvisioningTool.js"
import { WireSysioContractTool } from "../tools/wire/WireSysioContractTool.js"
import { ClusterBuild } from "./ClusterBuild.js"
import { ClusterBuildContext } from "./ClusterBuildContext.js"
import { ClusterBuildPhase } from "./ClusterBuildPhase.js"
import type { ClusterBuildParent } from "./ClusterBuildPhaseBase.js"
import { ClusterBuildPhaseGroup } from "./ClusterBuildPhaseGroup.js"
import { SolanaOutpostBootstrapper } from "./solana/SolanaOutpostBootstrapper.js"
import type { ClusterBuildStep } from "./ClusterBuildStep.js"
import { Steps } from "./steps/index.js"
import { ContractSteps } from "./steps/ContractSteps.js"

const log = getLogger(__filename)

const { SysioContractName, SysioContractAccount } = SysioContracts
const { DeployMode } = ContractSteps
const { Actor } = Report

/** The initial SYS supply + per-producer grant (core resource token). */
const InitialSysSupply = "1000000000.0000 SYS"
const ProducerSysGrant = "1000000.0000 SYS"
/** The WIRE emissions token supply, as an asset. */
const WireSupply = formatWireAsset(Constants.WIRE_SUPPLY)
/** WIRE's ABI symbol — the system token every swap pair quotes its second leg in. */
const WireSymbol = "9,WIRE"
/**
 * WIRE the panic account is funded with: none. It only signs `sysio.andon::pull`
 * and `clear`, which move no funds and are billed to `sysio.andon`.
 */
const PanicAccountWireFunding = 0n
/**
 * RAM one `permission_link_object` row bills its account: wire-sysio's
 * `config::billable_size_v<permission_link_object>` (`libraries/chain/include/sysio/chain/permission_link_object.hpp`,
 * `sysio_contract.cpp` `linkauth`). The row is 40 bytes of fixed fields plus
 * `overhead_per_row_per_index_ram_bytes` (32, `config.hpp`) for each of its 3 indices
 * (id, action, permission): 40 + 3 × 32 = 136, rounded up to `billable_alignment` (16) = 144.
 */
const PermissionLinkRamBytes = 144
/**
 * WIRE the judge account is funded with: none. It only signs `sysio.bond::rslvvalid`
 * and `rslvinvalid`, which move no funds and are billed to `sysio.bond`.
 */
const JudgeAccountWireFunding = 0n
/**
 * RAM for the bond ruling child permissions and action links, beyond the deployment
 * gift: two permissions, two delegates each and two links.
 */
const BondPermissionRamBytes = 10_400
/**
 * RAM for the Andon child permissions and action links, beyond the deployment gift:
 * the two permissions, two delegates each and two links the cord carries
 * ({@link BondPermissionRamBytes}, the same shape) plus the two links of the
 * account-creation cord (`pullacct` and `clearacct`). Those add no permission, only
 * two more `permission_link_object` rows, so the grant rises by exactly
 * 2 × {@link PermissionLinkRamBytes} = 288: 10,400 + 288 = 10,688.
 */
const AndonPermissionRamBytes = BondPermissionRamBytes + 2 * PermissionLinkRamBytes
/**
 * Nodeop processes started concurrently within a node-start group.
 *
 * Node starts are bounded — NOT unbounded — because every node joins the same
 * p2p mesh and begins syncing the moment it comes up. Starting a whole wave at
 * once (43 nodes landed within 6ms at a 21-producer topology) starves the
 * producers' vote propagation: QCs stop forming, LIB freezes while head keeps
 * advancing, and the next `pushActionAndWait` at irreversible finality hangs
 * until its transaction expires. Raising this trades bootstrap wall-clock for
 * that risk.
 */
const NodeStartConcurrency = 4

/** Epoch envelope-log retention. */
const EnvelopeLogRetentionEpochs = 10
/** Dev-default `terminate_max_consecutive_misses` (per-flow overridable via ClusterConfig). */
const DefaultTerminateMaxConsecutiveMisses = 5
/**
 * Dev-default `terminate_max_pct_misses_24h` (per-flow overridable via ClusterConfig); at most
 * {@link ClusterBuildDefaults.MaxTerminateMaxPercentMisses24h}.
 */
const DefaultTerminateMaxPercentMisses24h = 5
/**
 * Dev-default `terminate_min_pct_samples` (per-flow overridable via ClusterConfig): the duty epochs
 * a chain membership holds before the percent rail applies — the contract's
 * `DEFAULT_TERMINATE_MIN_PCT_SAMPLES`, at which one early miss stays at the 5 % threshold rather
 * than above it. At most {@link ClusterBuildDefaults.MaxTerminateMinimumPercentSamples}.
 */
const DefaultTerminateMinimumPercentSamples = 20
/** Dev-default `terminate_window_ms` — 24h (per-flow overridable via ClusterConfig). */
const DefaultTerminateWindowMs = 24 * 60 * 60 * 1000
/**
 * Lamports airdropped to each bootstrapped batch operator's SOL keypair — their
 * daemons PAY the fees on every `epoch_in` delivery, every epoch, for the whole
 * run (an unfunded fee payer fails simulation with `AccountNotFound` and stalls
 * SOL-outpost consensus). Matches the old launcher's 100-SOL seed.
 */
const BatchOperatorAirdropLamports = 100n * BigInt(LAMPORTS_PER_SOL)

/** Agave 4.2.0 validator/src/cli.rs, default faucet_sol on a fresh ledger. */
const FaucetBalanceLamports = 1_000_000n * BigInt(LAMPORTS_PER_SOL)
/** Leave one SOL for the faucet's own signed transfers and rent exemption. */
const FaucetReserveLamports = BigInt(LAMPORTS_PER_SOL)

/** Wei per ether — the ETH counterpart of `LAMPORTS_PER_SOL`. */
const WeiPerEther = 10n ** 18n

/**
 * Wei each bootstrapped operator's ETH wallet is funded to — the exact ETH
 * analogue of {@link BatchOperatorAirdropLamports}: their daemons PAY the gas
 * on every outbound delivery to the Ethereum outpost, every epoch, for the whole
 * run.
 *
 * Needed on every local cluster. Every operator EM key is a fresh random key
 * anvil has never heard of, so every wallet starts at ZERO; the funding is one
 * `anvil_setBalance` per operator (`WireOperatorProvisioningTool.planEthereumFunding`).
 *
 * An unfunded fee payer does not fail loudly — the daemon's outbound tx is rejected
 * by the RPC with `-32003 'Out of gas: gas required exceeds allowance: 0'`, the ETH
 * outpost's `latestOutboundEnvelope` is never written, the depot reads back
 * `epoch_=0` forever, and the epoch stalls at 1 with SOL circulating normally
 * (measured 2026-08-04: 98 such rejections, all EVM, zero SVM).
 *
 * Sized as a GAS budget, never collateral — the bootstrap performs no ETH
 * collateral deposits for these operators.
 */
const BatchOperatorEthereumFundingWei = 10n * WeiPerEther

/**
 * Builds a {@link ClusterBuild} pre-loaded with the full bootstrap, organized into
 * two top-level phase groups: **Cluster Prerequisites** (processes, keys, system +
 * OPP contracts, registry, outposts, and PRODUCER operators) and **Cluster Post
 * Contract Deployment** (batch operators + underwriters, API nodes when planned,
 * operator nodes, first epoch). Every operator — producer, batch, underwriter — is
 * provisioned through the ONE
 * {@link WireOperatorProvisioningTool.planOperatorAccountProvisioning} mechanism
 * into per-account {@link OperatorAccount}s. Composed entirely from the
 * {@link Steps} palette. The CLI `create` command and every flow compose it
 * through {@link create}.
 */
export namespace ClusterBuildDefaults {
  /**
   * The highest `terminate_max_pct_misses_24h` `sysio.opreg::setconfig` accepts — the
   * contract's `MAX_TERMINATE_MAX_PCT_MISSES_24H`. A flow that observes membership rather than
   * eviction sets it, so a missed seat while an operator's daemon syncs does not evict it; the
   * dev default is {@link DefaultTerminateMaxPercentMisses24h}. It mirrors the contract: a
   * higher value is refused by `setconfig`.
   */
  export const MaxTerminateMaxPercentMisses24h = 99

  /**
   * The highest `terminate_min_pct_samples` `sysio.opreg::setconfig` accepts — the contract's
   * `MAX_TERMINATE_MIN_PCT_SAMPLES`. A flow that must not evict an operator by its miss rate
   * sets it, so the percent rail waits for the longest sample; the dev default is
   * {@link DefaultTerminateMinimumPercentSamples}. It mirrors the contract: a higher value is
   * refused by `setconfig`.
   */
  export const MaxTerminateMinimumPercentSamples = 100

  /**
   * How a caller composes the bootstrap: the run's context, which create-only
   * phases join it, and which create-only options are merged into the caller's
   * before the config resolves.
   *
   * @typeParam C - The build's context type.
   */
  export interface CreateOptions<
    C extends ClusterBuildContext = ClusterBuildContext
  > {
    /** Build the run's context from the resolved config (a flow's own context). */
    createContext?: (config: ClusterConfig, log: Logger) => C
    /**
     * Take a LOCAL Solana outpost out of pre-launch (Launching, then
     * PostLaunch) right after its deploy, before any operator daemon starts the
     * OPP exchange. Set by the `wire-cluster-tool create` command only: flows
     * start from a PreLaunch outpost and drive that transition in their own
     * phases. External outposts are never flipped.
     */
    launchSolanaOutpost?: boolean
    /**
     * Bootstrap backed automatic underwriting against LOCAL outposts: merge
     * {@link AutomaticUnderwritingOverrides} over the caller's options before the
     * config resolves. Every batch operator then runs the underwriter role, the
     * funded operators get their epoch-zero LIQ credit, the mock LIQ yield pools
     * are seeded, and the bootstrap backs all of that shadow with verified
     * custody on the outposts it just deployed. Set by the `wire-cluster-tool
     * create` command only, with no opt-out. An `externalOutpostConfig` build
     * keeps the caller's options. Flows declare these options in their
     * scenario defaults.
     */
    enableAutomaticUnderwriting?: boolean
  }

  /**
   * The {@link ClusterBuildOptions} members
   * {@link CreateOptions.enableAutomaticUnderwriting} forces on. Changing this set
   * changes what every local `wire-cluster-tool create` bootstraps.
   */
  export const AutomaticUnderwritingOverrides = {
    enableBatchOperatorUnderwriting: true,
    enableMockSyndicationImport: true,
    enableMockLiqPools: true
  } as const satisfies ClusterBuildOptions

  /**
   * Resolve config + context, compose the bootstrap phases, return the build.
   *
   * @param options - The cluster build options.
   * @param createOptions - How the caller composes the bootstrap.
   * @returns The composed build, not yet run.
   */
  export async function create<
    C extends ClusterBuildContext = ClusterBuildContext
  >(
    options: ClusterBuildOptions = {},
    createOptions: CreateOptions<C> = {}
  ): Promise<ClusterBuild<C>> {
    const {
        createContext,
        launchSolanaOutpost = false,
        enableAutomaticUnderwriting = false
      } = createOptions,
      cluster = await ClusterBuild.create<C>(
        mergeAutomaticUnderwriting(options, enableAutomaticUnderwriting),
        [],
        createContext
      )
    compose(cluster, launchSolanaOutpost)
    return cluster
  }

  /**
   * Merge {@link AutomaticUnderwritingOverrides} over `options` when automatic
   * underwriting is requested and the outposts are local (no
   * `externalOutpostConfig`, whether passed as a flag or in an options file).
   *
   * @param options - The caller's cluster build options.
   * @param enableAutomaticUnderwriting - {@link CreateOptions.enableAutomaticUnderwriting}.
   * @return The merged options, or `options` itself when nothing applies.
   */
  export function mergeAutomaticUnderwriting(
    options: ClusterBuildOptions,
    enableAutomaticUnderwriting: CreateOptions["enableAutomaticUnderwriting"]
  ): ClusterBuildOptions {
    if (!enableAutomaticUnderwriting || options.externalOutpostConfig != null)
      return options
    log.info(
      `local outposts: automatic underwriting on (${Object.keys(AutomaticUnderwritingOverrides).join(", ")})`
    )
    return { ...options, ...AutomaticUnderwritingOverrides }
  }

  /**
   * Check an explicit sandbox seed before a local create may replace any files.
   * The caller supplies the effective options after applying CLI overrides.
   *
   * @param options - Local create options before automatic underwriting.
   * @throws For incompatible options or an unfundable fresh-validator plan.
   */
  export function assertCreateMockLiqPoolSeed(options: ClusterBuildOptions): void {
    if (options.mockLiqPoolSeed === undefined) return
    const local = mergeAutomaticUnderwriting(options, true),
      seed = ClusterConfigProvider.assertMockLiqPoolSeed(local),
      funding = ClusterConfigProvider.resolveMockFunding(local),
      obligations = mockShadowObligations(
        funding,
        null,
        Steps.registry.resolveMockLiqPoolRegistrations(seed)
      )
    assertSolanaFaucetBudget(funding.batchOperatorCount, obligations)
  }

  /** Reserve even a deployer retry whose previous transfer landed before its confirmation failed. */
  function assertSolanaFaucetBudget(
    batchOperatorCount: number,
    obligations: PerOutpostChain<bigint>
  ): void {
    const deployerRetries =
        BigInt(SolanaOutpostBootstrapper.DefaultAirdropSol) *
        BigInt(SolanaOutpostBootstrapper.AirdropRetryAttempts) *
        BigInt(LAMPORTS_PER_SOL),
      backing = Steps.mockShadowBacking.solanaFundingFloor(
        obligations[Constants.SOLANA_CHAIN_CODENAME]
      ),
      required =
        Steps.solanaLiqsolSurface.DeployerFloorLamports +
        Steps.solanaLiqsolSurface.PanicFloorLamports +
        deployerRetries +
        BigInt(batchOperatorCount) * BatchOperatorAirdropLamports +
        backing +
        FaucetReserveLamports
    Assert.ok(
      required <= FaucetBalanceLamports,
      `Solana mock bootstrap needs ${required} lamports including ${backing} for backing. ` +
        `The local faucet has ${FaucetBalanceLamports}. Reduce SOLANA.initialChainAmount.`
    )
  }

  /**
   * Compose every bootstrap phase onto `cluster` (order = the top-level sequence).
   *
   * @param cluster - The build to compose onto.
   * @param launchSolanaOutpost - Whether a local Solana outpost leaves pre-launch
   *   at bootstrap ({@link CreateOptions.launchSolanaOutpost}).
   */
  function compose<C extends ClusterBuildContext>(
    cluster: ClusterBuild<C>,
    launchSolanaOutpost: CreateOptions<C>["launchSolanaOutpost"]
  ): void {
    const config = cluster.context.config,
      // The caller's delegate keys; each account's step resolves its key when it runs.
      { judgePublicKey, panicPublicKey } = config,
      producers = range(config.producerCount).map(index => producerName(index)),
      batchOperators = Constants.batchOperatorLabels(config.batchOperatorCount),
      plannedNodes = NodeConfig.plan(config),
      producerNodes = plannedNodes.filter(
        node => node.role === NodeRole.producer
      ),
      apiNodes = plannedNodes.filter(node => node.role === NodeRole.api),
      operatorNodes = plannedNodes.filter(node =>
        NodeConfig.isOperatorRole(node.role)
      ),
      // External-outpost mode: the ETH + SOL outposts already run on real chains
      // (`config.externalOutposts`, trusted), so skip the local anvil/validator
      // starts + outpost deploys, record the config's deployed values instead,
      // and never contact either outpost.
      isExternalOutpost = config.externalOutposts != null,
      // The launch-data import's plan, read from each outpost's export now so a bad export or
      // (against external outposts) a placeholder or another outpost's export fails the
      // build before anything runs.
      lcoImportPlan = WireLcoImportTool.createPlan(config.lcoImport),
      lcoPoolTokenCodes =
        lcoImportPlan == null
          ? []
          : WireLcoImportTool.chainPlans(lcoImportPlan).map(
              chainPlan => chainPlan.pool.tokenCode
            ),
      // A shadow has one pool: the launch-data import's replaces its mock one.
      mockLiqPools = Steps.registry
        .resolveMockLiqPoolRegistrations(config.mockLiqPoolSeed)
        .filter(
          registration => !lcoPoolTokenCodes.includes(registration.token_code)
        ),
      obligations = mockShadowObligations(config, lcoImportPlan, mockLiqPools),
      // The T5 DEX earmark: the WIRE side of every pool this bootstrap seeds.
      dexEarmark =
        (lcoImportPlan == null
          ? 0n
          : WireLcoImportTool.dexEarmark(lcoImportPlan)) +
        (config.enableMockLiqPools
          ? mockLiqPools.reduce(
              (sum, registration) =>
                sum + BigInt(registration.initial_wire_amount),
              0n
            )
          : 0n),
      // Local outposts were deployed empty, so the imported shadow is backed like mock shadow.
      backLcoImport = lcoImportPlan != null && !isExternalOutpost
    if (config.mockLiqPoolSeed != null)
      assertSolanaFaucetBudget(config.batchOperatorCount, obligations)
    // Before anything runs: `verify-lco-funding` later checks what the treasury holds, but
    // only after the bootstrap has already issued WIRE and deployed the contracts.
    assertWireBudget(
      lcoImportPlan == null
        ? 0n
        : WireLcoImportTool.planClaimTotal(lcoImportPlan),
      dexEarmark
    )
    // Before anything runs: `configure-opreg` would refuse the pair only after the cluster is up.
    assertTerminationWindow(config)
    if (lcoImportPlan != null && isExternalOutpost) {
      WireLcoImportTool.assertRealData(lcoImportPlan)
      WireLcoImportTool.assertExportOutposts(
        lcoImportPlan,
        config.externalOutposts
      )
    }

    // ═══ Cluster Prerequisites — processes, keys, contracts, registry, producers ═══
    const prerequisites = ClusterBuildPhaseGroup.create<C>(
      cluster,
      "Cluster Prerequisites",
      "Processes, keys, system + OPP contracts, registry, outposts, and producer operators"
    )

    // ── processes + keys + producing nodes ──
    ClusterBuildPhase.create<C>(
      prerequisites,
      "Kiod",
      "Start the kiod wallet daemon"
    ).push(
      Steps.processes.kiod.planStart<C>(
        Actor.Sysio,
        "start-kiod",
        "start kiod",
        {}
      )
    )
    ClusterBuildPhase.create<C>(
      prerequisites,
      "WalletAndKeys",
      "Generate producer node keys + open the wallet"
    ).push(
      Steps.keys.planGenerateNodeKeys<C>(
        Actor.Sysio,
        "generate-keys",
        "generate producer node keys",
        {}
      ),
      Steps.keys.planCreateWallet<C>(
        Actor.Sysio,
        "create-wallet",
        "open wallet + import BIOS/node keys",
        {}
      )
    )
    // Producer ACCOUNT identities are materialized HERE, before any node starts and before the
    // SSM publication below, because a producing node renders one `--signature-provider` per
    // hosted account at launch — those keys must exist (and, under SSM, be published) first.
    // This is pure key work; the matching chain WRITE (`newaccount`) waits for `sysio.system`
    // and lands in the `Producers` group far below.
    const producerSpecs = producerNodes.flatMap(node =>
      node.producers.map(label => ({
        label,
        type: OperatorType.PRODUCER,
        // The hosting node comes from `NodeConfig.plan` — the ONE author of the producer→node
        // assignment. Re-deriving `index % producerNodeCount` here made a second copy that had
        // to agree with it by hand.
        producerNodeIndex: node.index,
        // Decided at PLAN time so the Report records it: the node's name when the node hosts
        // this producer alone (it signs and votes with the node's own keys), else its own label.
        publicationLabel: NodeConfig.producerPublicationLabel(node, label)
      }))
    )
    WireOperatorProvisioningTool.planProducerIdentityPhase<C>(
      prerequisites,
      "ProducerIdentities",
      "Materialize genesis producer identities (the hosting node's keys; a finalizer key per account on a shared node)",
      {},
      producerSpecs
    )
    // Batch-operator IDENTITIES are materialized HERE too, for the same reason: pure key work
    // that must precede the Ethereum outpost deploy, because `OPPInbound.initialize` seats a
    // provisional roster of the operators' ETH addresses and no address exists ahead of its
    // random key (`EthereumOutpostSteps.resolveInitialRoster` reads `ctx.keyStore`). Their
    // accounts, links and registration are chain WRITES that wait for the contracts and
    // land in the post-deployment group with `identityMaterialized: true`.
    WireOperatorProvisioningTool.planOperatorIdentityPhase<C>(
      prerequisites,
      "OperatorKeys",
      "Materialize the bootstrapped batch operators' WIRE + ETH + SOL identities",
      {},
      batchOperators.map(label => ({ label, type: OperatorType.BATCH }))
    )
    // SSM mode: publish the node signing keys BEFORE any node consumes them — a
    // node's `--signature-provider ...SSM:` spec fetches its private key from
    // SSM at nodeop startup, so publication must precede the BiosNode AND
    // ProducerNodes starts. Under SSM the bios node is NOT exempt: its genesis
    // keys are generated (or adopted) at config resolution like any other node
    // key and its specs render `SSM:` too — only KEY / KIOD keep the inline
    // dev-key spec. The operator keys publish right behind them, as soon as
    // they exist: their daemons' `SSM:` specs resolve the same way at startup.
    if (config.signatureProvider.type === SignatureProviderType.SSM) {
      Steps.keys.planSignatureProviderKeyPublications<C>(
        prerequisites,
        "PublishNodeSignatureProviderKeys",
        "Publish the genesis + producer-node signing keys to AWS SSM",
        {},
        config,
        Steps.keys.SignatureKeyPublishPhase.beforeNodes
      )
      Steps.keys.planSignatureProviderKeyPublications<C>(
        prerequisites,
        "PublishOperatorSignatureProviderKeys",
        "Publish each operator signing key to AWS SSM",
        {},
        config,
        Steps.keys.SignatureKeyPublishPhase.afterOperators
      )
    }
    ClusterBuildPhase.create<C>(
      prerequisites,
      "BiosNode",
      "Start the bios node"
    ).push(
      Steps.processes.nodeop.planStart<C>(
        Actor.Sysio,
        "start-bios",
        "start bios node",
        {},
        NodeConfig.BiosName
      )
    )
    planNodeStartGroup<C>(
      prerequisites,
      "ProducerNodes",
      "Start producer nodes",
      producerNodes,
      () => Actor.Producer
    )

    // ── bios contract + features + finality ──
    ClusterBuildPhase.create<C>(
      prerequisites,
      "BiosContract",
      "Deploy sysio.bios (raw)"
    ).push(
      Steps.contract.planDeploy<C>(
        Actor.Sysio,
        "deploy-bios",
        "set contract sysio.bios",
        {},
        SysioContractName.bios,
        DeployMode.raw
      )
    )
    ClusterBuildPhase.create<C>(
      prerequisites,
      "Features",
      "Activate protocol features"
    ).push(
      Steps.protocol.planActivateFeatures<C>(
        Actor.Sysio,
        "activate-features",
        "activate all supported protocol features",
        {}
      )
    )
    // ── bring-up accounts + system + roa ──
    // `bios::setfinalizer` is a BIOS-ABI action, so it can only run while `sysio.bios` is the
    // code on `sysio` — `SystemContract` below replaces it, and afterwards the action does not
    // exist. The policy is nonetheless built from the producer ACCOUNTS' finalizer keys, which is
    // possible this early only because `ProducerIdentities` materialized them before any node
    // started. Account-keyed is required: `update_ranked_producers` rebuilds the policy from
    // exactly those keys the first time ranking publishes, so a node-keyed genesis policy would
    // be replaced by one the running node holds no key for — LIB freezes, and a pending producer
    // schedule can then never become final.
    ClusterBuildPhase.create<C>(
      prerequisites,
      "Finality",
      "Activate BLS instant finality"
    ).push(
      Steps.consensus.planSetFinalizer<C>(
        Actor.Sysio,
        "set-finalizer",
        "set the BLS finalizer policy from the provisioned producer accounts",
        {}
      )
    )

    ClusterBuildPhase.create<C>(
      prerequisites,
      "BringUpAccounts",
      "Create sysio.roa + sysio.acct"
    ).push(
      Steps.account.planCreateSystem<C>(
        Actor.Sysio,
        "create-roa",
        "create sysio.roa",
        {},
        "sysio.roa"
      ),
      Steps.account.planCreateSystem<C>(
        Actor.Sysio,
        "create-acct",
        "create sysio.acct",
        {},
        "sysio.acct"
      )
    )
    ClusterBuildPhase.create<C>(
      prerequisites,
      "SystemContract",
      "Deploy sysio.system (raw)"
    ).push(
      Steps.contract.planDeploy<C>(
        Actor.Sysio,
        "deploy-system",
        "set contract sysio.system",
        {},
        SysioContractName.system,
        DeployMode.raw
      )
    )
    ClusterBuildPhase.create<C>(
      prerequisites,
      "Roa",
      "Deploy sysio.roa + setpriv + activateroa"
    ).push(
      Steps.contract.planDeploy<C>(
        Actor.Sysio,
        "deploy-roa",
        "set contract sysio.roa",
        {},
        SysioContractName.roa,
        DeployMode.raw
      ),
      Steps.contracts.sysio.system.planSetpriv<C>(
        Actor.Sysio,
        "setpriv-roa",
        "mark sysio.roa privileged",
        {},
        {
          account: "sysio.roa",
          is_priv: 1
        }
      ),
      Steps.contracts.sysio.roa.planActivateroa<C>(
        Actor.Sysio,
        "activate-roa",
        "activate ROA (finite RAM gifting)",
        {},
        {
          total_sys: Constants.ROA_TOTAL_SYS,
          bytes_per_unit: Constants.ROA_BYTES_PER_UNIT
        }
      )
    )

    // ── producer accounts + remaining system accounts + handoff ──
    // Producers are operators: provisioned through the ONE mechanism. Their identities were
    // materialized in `ProducerIdentities` above; this is the chain write that could not run
    // until `sysio.system` existed.
    WireOperatorProvisioningTool.planOperatorAccountProvisioning<C>(
      prerequisites,
      "Producers",
      "Create the genesis producer accounts",
      {},
      producerSpecs
    )
    ClusterBuildPhase.create<C>(
      prerequisites,
      "RemainingSystemAccounts",
      "Create remaining sysio.* accounts"
    ).push(
      ...Constants.SYSTEM_ACCOUNTS.filter(
        account =>
          account !== "sysio.roa" &&
          account !== "sysio.acct" &&
          !Constants.isGovernanceAuthorityAccount(account)
      ).map(account =>
        Steps.account.planCreateSystem<C>(
          Actor.Sysio,
          `create-${account}`,
          `create ${account}`,
          {},
          account
        )
      )
    )
    // The two accounts `sysio` can later be handed to. `sysio.councl` writes their `active`
    // (`syncnodes`; an election's last seat), so each starts unsatisfiable and gets the RAM a
    // full authority of members adds — a creation step and a RAM step per account.
    ClusterBuildPhase.create<C>(
      prerequisites,
      "GovernanceAuthorities",
      "Create sysio.nodes + sysio.cncl with an unsatisfiable active and room for 21 members"
    ).push(
      ...Constants.GOVERNANCE_AUTHORITY_ACCOUNTS.flatMap(account => [
        Steps.account.planCreateSystem<C>(
          Actor.Sysio,
          `create-${account}`,
          `create ${account} (owner sysio@active, active ${Constants.NULL_ACCOUNT}@active)`,
          {},
          account,
          WireSysioContractTool.sysioNullActiveAuthority()
        ),
        Steps.account.planRamGrant<C>(
          Actor.Sysio,
          `fund-${account}-authority-ram`,
          `raise ${account}'s RAM limit by ${Constants.GOVERNANCE_AUTHORITY_RAM_BYTES} bytes for its members`,
          {},
          account,
          Constants.GOVERNANCE_AUTHORITY_RAM_BYTES
        )
      ])
    )
    ClusterBuildPhase.create<C>(
      prerequisites,
      "ProducerHandoff",
      "Set producers + hand off from sysio"
    ).push(
      Steps.consensus.planSetProducerKeys<C>(
        Actor.Sysio,
        "set-producer-keys",
        "set producer schedule + await handoff",
        { timeoutMs: 300_000 }
      )
    )

    // ── token (SYS) + authex/msig/wrap ──
    ClusterBuildPhase.create<C>(
      prerequisites,
      "TokenContract",
      "Deploy sysio.token (system) + distribute SYS"
    ).push(
      Steps.contract.planDeploy<C>(
        Actor.Sysio,
        "deploy-token",
        "setsyscode sysio.token",
        {},
        SysioContractName.token,
        DeployMode.system
      ),
      Steps.contracts.sysio.token.planCreate<C>(
        Actor.Sysio,
        "create-sys",
        "create the SYS token",
        {},
        { issuer: "sysio", maximum_supply: InitialSysSupply }
      ),
      Steps.contracts.sysio.token.planIssue<C>(
        Actor.Sysio,
        "issue-sys",
        "issue SYS to sysio",
        {},
        { to: "sysio", quantity: InitialSysSupply, memo: "initial issue" }
      ),
      ...producers.map(account =>
        Steps.contracts.sysio.token.planTransfer<C>(
          Actor.Sysio,
          `grant-${account}`,
          `grant SYS to ${account}`,
          {},
          {
            from: "sysio",
            to: account,
            quantity: ProducerSysGrant,
            memo: "init"
          }
        )
      )
    )
    ClusterBuildPhase.create<C>(
      prerequisites,
      "AuthexMsigWrap",
      "Deploy sysio.authex + sysio.msig + sysio.wrap"
    ).push(
      Steps.contract.planDeploy<C>(
        Actor.Sysio,
        "deploy-authex",
        "setsyscode sysio.authex",
        {},
        SysioContractName.authex,
        DeployMode.system
      ),
      Steps.contract.planDeploy<C>(
        Actor.Sysio,
        "deploy-msig",
        "setsyscode sysio.msig",
        {},
        SysioContractName.msig,
        DeployMode.system
      ),
      Steps.contract.planDeploy<C>(
        Actor.Sysio,
        "deploy-wrap",
        "setsyscode sysio.wrap",
        {},
        SysioContractName.wrap,
        DeployMode.system
      )
    )

    // ── OPP contracts + sysio.code grants ──
    // In the order `docs/contract-upgrade-order.md` gives: `sysio.andon` before the
    // four contracts that read its cord (swap, liq, bond, synd), `sysio.bond` before
    // or with `sysio.synd`, and `sysio.synd` before any liq token is registered (the
    // `Registry` phase below). Every one deploys privileged through `setsyscode`,
    // which `sysio.andon` and `sysio.synd` need: both bill their rows to the `sysio`
    // RAM pool.
    const oppContracts = [
      SysioContractName.chains,
      SysioContractName.tokens,
      SysioContractName.epoch,
      SysioContractName.opreg,
      SysioContractName.msgch,
      SysioContractName.chalg,
      SysioContractName.dclaim,
      SysioContractName.andon,
      SysioContractName.swap,
      SysioContractName.liq,
      SysioContractName.bond,
      SysioContractName.synd,
      SysioContractName.councl
    ]
    ClusterBuildPhase.create<C>(
      prerequisites,
      "OPPContracts",
      "Deploy the OPP system contracts"
    ).push(
      ...oppContracts.map(contract =>
        Steps.contract.planDeploy<C>(
          Actor.Sysio,
          `deploy-${contract}`,
          `setsyscode sysio.${contract}`,
          {},
          contract,
          DeployMode.system
        )
      )
    )
    ClusterBuildPhase.create<C>(
      prerequisites,
      "OPPCodeGrants",
      "Grant sysio.code on the OPP contract authorities"
    ).push(
      ...Constants.OPP_SYSTEM_ACCOUNTS.map(account =>
        Steps.contract.planGrantSysioCode<C>(
          Actor.Sysio,
          `grant-${account}`,
          `grant @sysio.code to ${account}`,
          {},
          account
        )
      )
    )

    // ── OPP config + emissions + snapshot attestation + dclaim ──
    ClusterBuildPhase.create<C>(
      prerequisites,
      "OPPConfig",
      "Configure sysio.epoch + sysio.opreg"
    ).push(
      ...OutpostChainCodenames.map(chain =>
        Steps.contracts.sysio.epoch.planSetconfig<C>(
          Actor.Sysio,
          `configure-epoch-${chain.toLowerCase()}`,
          `set the ${chain} consensus epoch config: ${config.outpostEpochDurationSec[chain]}s epochs`,
          {},
          epochConfig(config, chain)
        )
      ),
      // Before `init-t5` and `msgch::bootstrap`, which both read the economic clock.
      Steps.contracts.sysio.epoch.planSeteconomy<C>(
        Actor.Sysio,
        "configure-economy",
        `set the economic clock: ${config.economicEpochDurationSec}s epochs from ${config.economicStartTime ?? "the chain head"}`,
        {},
        config.economicEpochDurationSec,
        config.economicStartTime
      ),
      Steps.contracts.sysio.opreg.planSetconfig<C>(
        Actor.Sysio,
        "configure-opreg",
        "set the operator-registry config",
        {},
        operatorRegistryConfig(config)
      )
    )
    // The opreg half of genesis-producer registration — deferred to here because sysio.opreg is
    // only deployed by `OPPContracts` and configured by `OPPConfig` above. Bootstrapped by fiat:
    // genesis producers post no collateral, and `meets_role_min` exempts a bootstrapped operator
    // from `req_prod_collat` (by default the launch minimum a non-bootstrapped producer must
    // bond). They are also exempt from `termcheck`, which is what a genesis backstop is for.
    ClusterBuildPhase.create<C>(
      prerequisites,
      "GenesisProducerOperators",
      "Register genesis producers as bootstrapped PRODUCER operators"
    ).push(
      ...producerNodes.flatMap(node =>
        node.producers.map(label =>
          Steps.contracts.sysio.opreg.planRegoperator<C>(
            Actor.Producer,
            `regoperator-${label}`,
            `register ${label} as a bootstrapped producer operator`,
            {},
            {
              account: label,
              type: SysioContracts.SysioOpregOperatortype
                .OPERATOR_TYPE_PRODUCER,
              is_bootstrapped: true
            }
          )
        )
      )
    )
    // Genesis producers have to REGISTER, not merely exist. Registration follows the privileged
    // bootstrapped operator rows above because sysio.system admits creation only for an ACTIVE
    // PRODUCER operator. `regfinkey` then requires the producer row and activates the first key by
    // itself. The producer, finalizer-key, and finalizer rows are billed to sysio.system, so
    // producers receive no test-only RAM grant.
    ClusterBuildPhase.create<C>(
      prerequisites,
      "GenesisProducerRegistration",
      "Register genesis producers + their finalizer keys"
    ).push(
      ...producerNodes.flatMap(node =>
        node.producers.flatMap(label => [
          Steps.consensus.planRegisterProducer<C>(
            Actor.Producer,
            `regproducer-${label}`,
            `register producer ${label}`,
            {},
            label
          ),
          Steps.consensus.planRegisterFinalizerKey<C>(
            Actor.Producer,
            `regfinkey-${label}`,
            `register ${label}'s finalizer key`,
            {},
            label
          )
        ])
      )
    )
    ClusterBuildPhase.create<C>(
      prerequisites,
      "Emissions",
      "Seed WIRE + configure emissions"
    ).push(
      Steps.contracts.sysio.token.planCreate<C>(
        Actor.Sysio,
        "create-wire",
        "create the WIRE token",
        {},
        { issuer: "sysio", maximum_supply: WireSupply }
      ),
      Steps.contracts.sysio.token.planIssue<C>(
        Actor.Sysio,
        "issue-wire",
        "issue WIRE to sysio",
        {},
        {
          to: "sysio",
          quantity: WireSupply,
          memo: "initial WIRE for emissions"
        }
      ),
      Steps.contracts.sysio.system.planSetemitcfg<C>(
        Actor.Sysio,
        "set-emit-config",
        "set the emission config, the pools' WIRE outside the T5 distributable",
        {},
        emissionConfig(dexEarmark)
      ),
      // Anchors node-owner vesting. Without it every `claimnodedis` aborts with
      // "emission state not initialized", so node owners register successfully but can
      // never claim. Reads the emission config, so it must follow `set-emit-config`.
      Steps.contracts.sysio.system.planSetinittime<C>(
        Actor.Sysio,
        "set-node-rewards-start",
        "anchor node-owner vesting at chain head time",
        {}
      ),
      Steps.contracts.sysio.system.planInitt5<C>(
        Actor.Sysio,
        "init-t5",
        "seed t5_state from the economic clock",
        {}
      )
    )
    // `votesnaphash` refuses every vote until a quorum is set; harmless with no provider nodes.
    ClusterBuildPhase.create<C>(
      prerequisites,
      "SnapshotAttestation",
      "Configure sysio.system snapshot attestation"
    ).push(
      Steps.contracts.sysio.system.planSetsnpcfg<C>(
        Actor.Sysio,
        "configure-snapshot-attestation",
        `attest a snapshot on ${Constants.SNAPSHOT_ATTESTATION_MIN_PROVIDERS} matching provider votes every ${Constants.SNAPSHOT_ATTESTATION_BLOCK_SPACING} blocks`,
        {},
        {
          min_providers: Constants.SNAPSHOT_ATTESTATION_MIN_PROVIDERS,
          block_spacing: Constants.SNAPSHOT_ATTESTATION_BLOCK_SPACING
        }
      )
    )
    ClusterBuildPhase.create<C>(
      prerequisites,
      "DistributionClaims",
      "Initialize sysio.dclaim"
    ).push(
      Steps.contracts.sysio.dclaim.planSetconfig<C>(
        Actor.Sysio,
        "init-dclaim",
        "initialize the dclaim cap_config",
        {}
      )
    )

    // ── delegate accounts ──
    // Each delegate holds a key of its own and sits under a bare name outside `sysio.*`.
    // Take those names first, so no node owner can register one, nor mint tier-1
    // `<name>.<generated>` accounts under it.
    ClusterBuildPhase.create<C>(
      prerequisites,
      "DelegateNamePrefixes",
      `Reserve ${Constants.DELEGATE_NAME_PREFIXES.join(" + ")}, the names the delegate accounts sit under`
    ).push(
      ...Constants.DELEGATE_NAME_PREFIXES.map(prefix =>
        Steps.account.planCreateSystem<C>(
          Actor.Sysio,
          `reserve-${prefix}`,
          `create ${prefix} (owner sysio@active, active ${Constants.NULL_ACCOUNT}@active)`,
          {},
          prefix,
          WireSysioContractTool.sysioNullActiveAuthority()
        )
      )
    )

    // ── the delegate accounts' KMS keys ──
    // Adopted or created in KMS, each in its own reported step, for every delegate the
    // caller named no key for on a cluster with KMS settings; the account steps below
    // read them from the key store.
    const custodiedDelegates = ClusterConfigProvider.custodiedDelegateAccounts(config)
    if (custodiedDelegates.length > 0) {
      ClusterBuildPhase.create<C>(
        prerequisites,
        "DelegateKeys",
        "Adopt or create the delegate accounts' K1 keys in KMS"
      ).push(
        ...custodiedDelegates.map(account =>
          Steps.keys.planAdoptOrCreateDelegateKey<C>(
            Actor.Sysio,
            `adopt-or-create-${account}-key`,
            `adopt or create ${account}'s K1 key in KMS, signed only by its configured signer`,
            {},
            account
          )
        )
      )
    }

    // ── the depot's emergency stop ──
    // Provision the panic delegate, under the configured key, before referencing it in
    // native authorities. Arm both action links before traffic; privileged sysio.synd
    // needs no registry.
    ClusterBuildPhase.create<C>(
      prerequisites,
      "PanicAccount",
      "Create the sysio.andon panic account"
    ).push(
      Steps.user.planProvisionDelegate<C>(
        Actor.Sysio,
        "create-panic-account",
        `create ${Constants.PANIC_ACCOUNT}, the account that may pull and clear the cord`,
        {},
        Constants.PANIC_ACCOUNT,
        PanicAccountWireFunding,
        panicPublicKey
      )
    )
    ClusterBuildPhase.create<C>(
      prerequisites,
      "EmergencyStop",
      "Arm sysio.andon with native pull and clear permissions, linked to the cord and account-creation actions"
    ).push(
      Steps.account.planRamGrant<C>(
        Actor.Sysio,
        "fund-andon-permission-ram",
        "fund RAM for sysio.andon native permissions and action links",
        {},
        SysioContractAccount[SysioContractName.andon],
        AndonPermissionRamBytes
      ),
      ...[
        Steps.contracts.sysio.andon.Permission.pull,
        Steps.contracts.sysio.andon.Permission.clear
      ].flatMap(permission =>
        planDelegatedAction<C>(
          SysioContractName.andon,
          permission,
          Constants.PANIC_ACCOUNT
        )
      ),
      ...Object.values(Steps.contracts.sysio.andon.AccountCreationAction).map(
        action =>
          planLinkedAction<C>(
            SysioContractName.andon,
            action,
            Steps.contracts.sysio.andon.AccountCreationActionPermission[action]
          )
      )
    )

    // ── the bond rulings ──
    // Same shape as the emergency stop: the judge delegate under the configured key, then
    // a native permission and an action link per ruling. Either delegate satisfies it; under the native rules the
    // judge can also rewrite its own permission, which governance reverts through `active`.
    ClusterBuildPhase.create<C>(
      prerequisites,
      "JudgeAccount",
      "Create the sysio.bond judge account"
    ).push(
      Steps.user.planProvisionDelegate<C>(
        Actor.Sysio,
        "create-judge-account",
        `create ${Constants.JUDGE_ACCOUNT}, the account that may rule a bond request`,
        {},
        Constants.JUDGE_ACCOUNT,
        JudgeAccountWireFunding,
        judgePublicKey
      )
    )
    ClusterBuildPhase.create<C>(
      prerequisites,
      "BondRulings",
      "Arm sysio.bond with native rslvvalid and rslvinvalid permissions"
    ).push(
      Steps.account.planRamGrant<C>(
        Actor.Sysio,
        "fund-bond-permission-ram",
        "fund RAM for sysio.bond native permissions and action links",
        {},
        SysioContractAccount[SysioContractName.bond],
        BondPermissionRamBytes
      ),
      ...[
        Steps.contracts.sysio.bond.Permission.rslvvalid,
        Steps.contracts.sysio.bond.Permission.rslvinvalid
      ].flatMap(permission =>
        planDelegatedAction<C>(
          SysioContractName.bond,
          permission,
          Constants.JUDGE_ACCOUNT
        )
      )
    )

    // ── outpost deploys (own the run anvil + validator) — OR, in external mode,
    //    record the trusted deployed values; the outposts are never contacted ──
    if (isExternalOutpost) {
      ClusterBuildPhase.create<C>(
        prerequisites,
        "MaterializeExternalOutposts",
        "Record the external outposts' deployed addresses (trusted, never contacted)"
      ).push(
        // REPLACES the omitted ETH/SOL deploy phases: write the config's deployed
        // values into the canonical deploy records so every downstream reader is unchanged.
        Steps.externalOutpost.planMaterialize<C>(
          Actor.Sysio,
          "materialize-external-outposts",
          "write the external-outpost config's deployed addresses into the canonical deploy records",
          {}
        )
      )
    } else {
      ClusterBuildPhase.create<C>(
        prerequisites,
        "EthereumOutpost",
        "Deploy the Ethereum outpost"
      ).push(
        Steps.processes.anvil.planStart<C>(
          Actor.EthereumOutpost,
          "start-anvil",
          "start the run-time anvil (instamine)",
          {}
        ),
        // The deploy signs as a random, persisted deployer wallet and names a
        // random panic account — both created here and funded through the
        // anvil faucet, never drawn from an anvil genesis account.
        EthereumFundingTool.planCreateWallet<C>(
          Actor.EthereumOutpost,
          "create-ethereum-deployer",
          "generate the outpost deployer wallet",
          {},
          EthereumWallet.DeployerWalletName,
          "ethereum outpost deployer — OutpostManager admin"
        ),
        EthereumFundingTool.planSetBalance<C>(
          Actor.EthereumOutpost,
          "fund-ethereum-deployer",
          "fund the deployer for every deploy and admin write",
          {},
          EthereumWallet.DeployerWalletName,
          EthereumFundingTool.DeployerBalanceWei
        ),
        EthereumFundingTool.planCreateWallet<C>(
          Actor.EthereumOutpost,
          "create-ethereum-panic-account",
          "generate the emergency-stop panic account",
          {},
          EthereumWallet.PanicWalletName,
          "emergency-stop panic account — pause / unpause"
        ),
        EthereumFundingTool.planSetBalance<C>(
          Actor.EthereumOutpost,
          "fund-ethereum-panic-account",
          "fund the panic account for its pause and unpause calls",
          {},
          EthereumWallet.PanicWalletName,
          EthereumFundingTool.PanicBalanceWei
        ),
        Steps.ethereumOutpost.planDeploy<C>(
          Actor.EthereumOutpost,
          "deploy-ethereum",
          "deploy + seed the Ethereum outpost",
          { timeoutMs: 900_000 },
          obligations[Constants.ETHEREUM_CHAIN_CODENAME]
        ),
        verifyStep<C>(
          Actor.EthereumOutpost,
          "verify-syndication-pool",
          "SyndicationPool carries the deploy config's maximum, deadband and liq token, " +
            "and the panic account may pause and unpause it",
          Steps.ethereumOutpost.assertSyndicationPoolConfigured
        ),
        // The depot's handlers of the correlated attestation are already
        // deployed (`Roa`, `OPPContracts`), as the go-live runbook requires.
        Steps.ethereumOutpost.planEnableTrackedNodeCommits<C>(
          Actor.EthereumOutpost,
          "enable-tracked-node-commits",
          "settle each BAR node commitment by its own depot result",
          {}
        ),
        Steps.processes.anvil.planEnableIntervalMining<C>(
          Actor.EthereumOutpost,
          "enable-interval-mining",
          "switch anvil to interval mining",
          {}
        )
      )
      ClusterBuildPhase.create<C>(
        prerequisites,
        "SolanaValidator",
        "Start the Solana validator with every wire-solana program at genesis"
      ).push(
        Steps.processes.solanaValidator.planStart<C>(
          Actor.SolanaOutpost,
          "start-validator",
          "start solana-test-validator + the four wire-solana programs",
          {}
        )
      )
      // The liqsol surface (mint, transfer hook, distribution/stake state,
      // leaderboard, wire config, reserve pool) comes from wire-solana's own
      // `init-*` scripts and must exist BEFORE the OPP bootstrap: that is where
      // `global_config` is created, and `SolanaOutpostBootstrapper` expects to
      // find it already gating every OPP admin op.
      Steps.solanaLiqsolSurface.planLiqsolSurface<C>(
        prerequisites,
        "SolanaLiqsolSurface",
        "Stand up the wire-solana liqsol surface (anchor run init-*)",
        {}
      )
      ClusterBuildPhase.create<C>(
        prerequisites,
        "SolanaOutpost",
        "Deploy the Solana outpost"
      ).push(
        Steps.solanaOutpost.planDeploy<C>(
          Actor.SolanaOutpost,
          "deploy-solana",
          "init PDAs + provision SPL reserves",
          { timeoutMs: 900_000 }
        )
      )
      // `create` only: the fresh outpost holds no pre-launch positions, so it
      // goes PostLaunch here, before the operator daemons start OPP.
      if (launchSolanaOutpost)
        Steps.solanaOutpost.planLaunch<C>(
          prerequisites,
          "SolanaOutpostLaunch",
          "Take the Solana outpost out of pre-launch (Launching, then PostLaunch)",
          { timeoutMs: ProtocolTiming.OutpostWriteBudgetMs }
        )
    }

    // ── registry + syndication configuration ──
    ClusterBuildPhase.create<C>(
      prerequisites,
      "Registry",
      "Initialize the depot identity and seed chains and tokens"
    ).push(
      Steps.registry.planInitializeDepotIdentity<C>(
        Actor.Sysio,
        "initialize-depot-identity",
        "verify and record the WIRE chain ID",
        {}
      ),
      Steps.registry.planSeedRegistry<C>(
        Actor.Sysio,
        "seed-registry",
        "register chains, tokens, chain-tokens",
        {}
      )
    )
    // The shadow-liq system, in the order sysio.liq's README gives a deployment:
    // the swap's governance + system token, one shadow symbol per registered liq
    // token. Registry setup a real depot performs too — unconditional.
    ClusterBuildPhase.create<C>(
      prerequisites,
      "SwapConfig",
      "Configure sysio.swap"
    ).push(
      Steps.contracts.sysio.swap.planSetconfig<C>(
        Actor.Sysio,
        "configure-swap",
        "set the swap's fee authority and system token",
        {},
        {
          fee_authority: SysioContractAccount[SysioContractName.system],
          system_token: {
            sym: WireSymbol,
            contract: SysioContractAccount[SysioContractName.token]
          }
        }
      )
    )
    Steps.registry.planShadowLiqTokens<C>(
      prerequisites,
      "ShadowLiqTokens",
      "Open the shadow liq symbols on sysio.liq",
      {}
    )
    // Underwriting and syndication: sysio.bond's hold bond, each shadow pair's
    // sysio.synd rules, and the verify of the syndication preconditions. A pair with
    // no syndconfig row releases nothing, so a real depot configures it too —
    // unconditional. A pair's buckets refill one burst per consensus epoch of its chain.
    Steps.registry.planSyndicationConfig<C>(
      prerequisites,
      "SyndicationConfig",
      "Configure sysio.bond + each shadow pair on sysio.synd",
      {},
      config.outpostEpochDurationSec,
      config.syndicationChallengeWindowSec
    )
    // The launch-data import of each outpost's frozen export: positions, WIRE claims and the
    // LCO pool. Epoch-zero only (importsynd, regliqpool) and the first mint of each imported
    // shadow; it seals sysio.synd's import unless the mock import follows and seals it.
    if (lcoImportPlan != null) {
      Steps.lcoImport.planImport<C>(
        prerequisites,
        "LcoImport",
        "Import each outpost's frozen launch data during epoch zero",
        {},
        lcoImportPlan,
        !config.enableMockSyndicationImport
      )
    }
    // Only local create and opted-in flows use mock pools. Register before
    // EpochBootstrap so regliqpool mints the shadow and uses the T5 earmark.
    if (config.enableMockLiqPools && mockLiqPools.length > 0) {
      const phase = Steps.registry.planMockLiqPools<C>(
        prerequisites,
        "MockLiqPools",
        `Seed the ${mockLiqPools.length} mock shadow-liq yield pools on sysio.swap`,
        {},
        mockLiqPools
      )
      if (config.mockLiqPoolSeed != null)
        phase.push(
          Steps.registry.planVerifyMockLiqPools<C>(
            Actor.Sysio,
            "verify-mock-liq-pools",
            "verify both epoch-zero pools and the swap account's actual balances",
            {},
            mockLiqPools
          )
        )
    }
    // The LIQ kicker, in the order `docs/platform-bootstrap-config.md` gives a
    // deployment: deployed privileged and configured after the emission config
    // (`Emissions`) and every `regliqpool`, then one `addpool` per LIQ token.
    // Deploy + budget are registry setup a real depot performs too —
    // unconditional; `addpool` needs the token's yield pool, so it rides
    // exactly the bootstraps that seed the pools.
    Steps.registry.planKicker<C>(
      prerequisites,
      "Kicker",
      "Deploy sysio.kicker privileged and set its budget",
      {}
    )
    if (config.enableMockLiqPools) {
      Steps.registry.planKickerPools<C>(
        prerequisites,
        "KickerPools",
        "Start each LIQ token's kicker accrual",
        {}
      )
    }
    // Underwriting batch operators are funded by the same epoch-zero import, to their own
    // ED keys — which exist only once the operators are provisioned. The import (and the
    // backing that must follow ALL mock shadow) then moves after that provisioning, still
    // before `EpochBootstrap` closes the bootstrap window; every other cluster keeps it here.
    const underwritingImport = isUnderwritingImport(config)
    if (!underwritingImport)
      planMockImportAndBacking<C>(
        prerequisites,
        config,
        batchOperators,
        obligations,
        backLcoImport
      )

    // ═══ Cluster Post Contract Deployment — batch/uw operators, nodes, first epoch ═══
    const postContractDeployment = ClusterBuildPhaseGroup.create<C>(
      cluster,
      "Cluster Post Contract Deployment",
      "Provision batch operators, start API and operator nodes, bootstrap the first epoch"
    )

    // The operator daemons' shared prerequisites: the in-process OPP debugging
    // sink (external_debugging_plugin posts every envelope there) + the deploy
    // artifacts (ETH ABIs with addresses, SOL program id + IDL) their args
    // reference — built from source in both modes, over the deployed values.
    ClusterBuildPhase.create<C>(
      postContractDeployment,
      "OperatorDaemonPrerequisites",
      "Start the OPP debugging server + prepare daemon artifacts"
    ).push(
      Steps.processes.debuggingServer.planStart<C>(
        Actor.Sysio,
        "start-debugging-server",
        "start the in-process OPP debugging server",
        {}
      ),
      OperatorDaemonTool.planArtifactPreparation<C>(
        Actor.Sysio,
        "prepare-daemon-artifacts",
        "write ETH ABI + SOL IDL artifacts for operator daemons",
        {}
      ),
      // Must follow the artifact step (it reads the published SOL program id)
      // and precede any daemon start: an operator skips a chain whose remote
      // addresses are still unset.
      Steps.registry.planSeedOutpostAddresses<C>(
        Actor.Sysio,
        "seed-outpost-addresses",
        "write each outpost chain's remote contract addresses onto its sysio.chains row",
        {}
      )
    )

    // Bootstrapped batch operators use the shared provisioning mechanism. Their
    // identities were materialized (and, under SSM, published) in Cluster
    // Prerequisites' `OperatorKeys`. Fee-payer funding only — deposit flows
    // provision their own non-bootstrapped ops with collateral funding on top.
    WireOperatorProvisioningTool.planOperatorAccountProvisioning<C>(
      postContractDeployment,
      "Create batchops & uws",
      "Provision the bootstrapped batch operators",
      {},
      [
        ...batchOperators.map(label => ({
          label,
          type: OperatorType.BATCH,
          identityMaterialized: true,
          isBootstrapped: true,
          // Fee-payer funding for the daemon's per-epoch deliveries on BOTH
          // chains — every EM key is random and starts at zero on the run
          // anvil. See BatchOperatorEthereumFundingWei.
          airdropSolanaLamports: BatchOperatorAirdropLamports,
          fundEthereumWei: BatchOperatorEthereumFundingWei
        }))
      ]
    )

    if (underwritingImport)
      planMockImportAndBacking<C>(
        postContractDeployment,
        config,
        batchOperators,
        obligations,
        backLcoImport
      )

    // A pre-funded launch: the batch operators' keys were pre-created
    // (`adoptOnly`) and their positions frozen into the launch-data export, so
    // once their links have swept the import each one holds its credit. The
    // verify is the Report checkpoint of that pre-funding — composed only when
    // both conditions hold; an adopt-or-create cluster's fresh operators have
    // no positions to find.
    if (
      lcoImportPlan != null &&
      config.signatureProvider.batchOperatorKeyPolicy ===
        SignatureProviderKeyPolicy.adoptOnly
    ) {
      Steps.lcoImport.planVerifyBatchOperatorCredits<C>(
        postContractDeployment,
        "LcoImportOperatorCredit",
        "Verify each pre-funded batch operator holds its imported shadow credit",
        {},
        batchOperators
      )
    }

    // API nodes are mesh members that no bootstrap step reads, so they start
    // outside the bootstrap's finality-sensitive window, right before the
    // operators. Composed ONLY when planned, so a cluster without API nodes
    // gains no empty "ApiNodes" group in its Report (the same gating the SSM
    // key-publication phases use).
    if (apiNodes.length > 0) {
      planNodeStartGroup<C>(
        postContractDeployment,
        "ApiNodes",
        "Start API nodes",
        apiNodes,
        () => Actor.Sysio
      )
    }
    // Under an external-outpost config these start SYNC-ONLY — no
    // batch_operator_plugin, no outpost client (NodeopProcessSteps.resolveStartArgs).
    planNodeStartGroup<C>(
      postContractDeployment,
      "OperatorNodes",
      "Start operator nodes",
      operatorNodes,
      () => Actor.BatchOperator
    )

    // ── first epoch ──
    // Step ORDER is load-bearing: each roster seed reads the schedule its
    // chain's `schbatchgps` just materialized from the operators that joined the
    // chain in their provisioning phase, and must land before `msgch::bootstrap`
    // delivers the first envelope.
    const epochBootstrap = ClusterBuildPhase.create<C>(
      postContractDeployment,
      "EpochBootstrap",
      "Schedule each chain's groups, emit the opreg bootstrap roster, bootstrap every chain's epoch 0 → 1"
    ).push(
      ...OutpostChainCodenames.map(chain =>
        Steps.contracts.sysio.epoch.planSchbatchgps<C>(
          Actor.Sysio,
          `schedule-batch-groups-${chain.toLowerCase()}`,
          `build the ${chain} initial batch-operator schedule`,
          {},
          { chain_code: chain }
        )
      ),
      // Every mode: wire-opreg-bootstrap.json — the bootstrapped roster + each
      // chain's one group schbatchgps just seated, emitted at the earliest
      // point the schedules exist.
      Steps.wireOpregBootstrap.planEmit<C>(
        Actor.Sysio,
        "emit-wire-opreg-bootstrap",
        "write wire-opreg-bootstrap.json (bootstrapped operator roster + initial batch-operator schedule)",
        {}
      ),
      Steps.wireOpregBootstrap.planVerify<C>(
        Actor.Sysio,
        "verify-wire-opreg-bootstrap",
        "wire-opreg-bootstrap.json names exactly the depot's bootstrapped operators",
        {}
      )
    )
    // Seed BOTH local outposts with the depot's schedule (just materialized by
    // schbatchgps) BEFORE the first envelope is delivered. External outposts
    // are seeded by their own operators, out of band.
    //
    // Ethereum: `OPPInbound.initialize` ran in Cluster Prerequisites with a
    // PROVISIONAL roster — the depot's window did not exist yet, and its
    // membership is ordered by account names generated later — while under
    // WNE-27 epoch 1 is deliverable only by the group mapped to it.
    // `installInitialRoster` (the SOL-376 shape) replaces the provisional
    // roster with the depot's window; it refuses once an epoch-1 delivery has
    // been counted, which is why it sits before `bootstrap-epoch`.
    //
    // Solana (SOL-376): the outpost's operator registry starts empty and
    // `epoch_in` refuses to finalize until `opp_bootstrap` seeds the depot's
    // epoch-1 group.
    if (!isExternalOutpost)
      epochBootstrap.push(
        Steps.ethereumOutpost.planOppBootstrap<C>(
          Actor.EthereumOutpost,
          "seed-ethereum-roster",
          "seed the Ethereum outpost batch-operator roster from the depot schedule (installInitialRoster)",
          {}
        ),
        Steps.solanaOutpost.planOppBootstrap<C>(
          Actor.SolanaOutpost,
          "seed-solana-roster",
          "seed the Solana outpost operator registry (opp_bootstrap)",
          {}
        )
      )
    epochBootstrap.push(
      Steps.contracts.sysio.msgch.planBootstrap<C>(
        Actor.Sysio,
        "bootstrap-epoch",
        "bootstrap every outpost chain's first epoch",
        { timeoutMs: 300_000 }
      )
    )

    // Bootstrap success gate. LOCAL mode watches each outpost chain's genesis
    // epoch become decided: the outpost answered the bootstrap envelope and the
    // depot accepted its reply, a full OPP round trip that needs no traffic (a
    // depot-paced chain with none stays in epoch 1). EXTERNAL mode has no local
    // outpost to answer, so it proves the depot is producing blocks (head
    // advance) AND that the bootstrap actually queued an outbound envelope for
    // every registered outpost.
    if (isExternalOutpost) {
      ClusterBuildPhase.create<C>(
        postContractDeployment,
        "HeadBlockAdvance",
        "Verify the depot head block advances (external-outpost success gate)"
      ).push(
        Steps.externalOutpost.planHeadBlockAdvance<C>(
          Actor.Sysio,
          "verify-head-advance",
          "the depot head block advances (external-outpost liveness)",
          {}
        )
      )
      ClusterBuildPhase.create<C>(
        postContractDeployment,
        "OutboundEnvelopesQueued",
        "Verify an outbound envelope is queued per registered outpost (external-outpost OPP gate)"
      ).push(
        Steps.externalOutpost.planOutboundEnvelopesQueued<C>(
          Actor.Sysio,
          "verify-outbound-envelopes",
          "every registered outpost has a queued outbound envelope",
          { timeoutMs: Steps.externalOutpost.OutboundEnvelopesTimeoutMs }
        )
      )
      // The batch-operator nodes ran sync-only. Each must hold the whole
      // bootstrap chain before create stops it: its start.sh is the relaunch
      // form, which adds the OPP daemon to the chain synced here.
      ClusterBuildPhase.create<C>(
        postContractDeployment,
        "OperatorNodesSynced",
        "Verify every batch-operator node synced the depot chain (started without its OPP daemon)"
      ).push(
        ...operatorNodes.map(node =>
          Steps.processes.nodeop.planVerifySynced<C>(
            Actor.BatchOperator,
            `verify-${node.name}-synced`,
            `${node.name} synced to the depot head`,
            {},
            node.name
          )
        )
      )
    } else {
      ClusterBuildPhase.create<C>(
        postContractDeployment,
        "EpochDecided",
        "Verify every outpost chain's genesis epoch is decided (an OPP round trip)"
      ).push(
        ...OutpostChainCodenames.map(chain =>
          Steps.epochAdvance.planAwaitEpochDecided<C>(
            Actor.Sysio,
            `verify-epoch-decided-${chain.toLowerCase()}`,
            `the ${chain} epoch ${Steps.epochAdvance.BootstrapDecidedEpochIndex} is decided`,
            {},
            chain
          )
        )
      )
    }

    planStartScripts<C>(postContractDeployment, config)
  }

  /** The same custody inputs are available before path replacement and after full resolution. */
  type MockFundingConfig = ReturnType<
    typeof ClusterConfigProvider.resolveMockFunding
  >

  /**
   * Whether the epoch-zero mock import also funds the batch operators, which moves it after
   * their provisioning: both the import and batch-operator underwriting are on.
   *
   * @param config - The resolved cluster config.
   * @return Whether the import funds the operators.
   */
  function isUnderwritingImport(config: MockFundingConfig): boolean {
    return (
      config.enableMockSyndicationImport &&
      config.batchOperatorUnderwriting != null
    )
  }

  /**
   * Book each local outpost's entire shadow obligation before funding either one.
   * LCO custody already includes its positions and pool; mock pools replaced by LCO are excluded.
   * The later backing phase compares this seed against measured depot outstanding before funding.
   *
   * @param config - The resolved cluster options controlling mock imports and underwriting.
   * @param lcoImportPlan - The launch-data import, whose custody already includes its positions.
   * @param mockLiqPools - Mock pools remaining after launch-data pool replacement.
   * @returns Each planned shadow obligation in depot units.
   */
  function mockShadowObligations(
    config: MockFundingConfig,
    lcoImportPlan: WireLcoImportTool.Plan,
    mockLiqPools: readonly SysioContracts.SysioLiqRegliqpoolAction[]
  ): PerOutpostChain<bigint> {
    const fundedOperators = isUnderwritingImport(config)
        ? Constants.batchOperatorLabels(config.batchOperatorCount).slice(
            0,
            config.batchOperatorUnderwriting.fundedOperatorCount
          ).length
        : 0,
      imports =
        lcoImportPlan == null ? [] : WireLcoImportTool.chainPlans(lcoImportPlan)
    return mapOutpostChains(chain => {
      const launch =
          imports.find(plan => plan.pool.chainCode === chain)?.pool
            .custodyTotal ?? 0n,
        credits = config.enableMockSyndicationImport
          ? Steps.registry.MockSyndicationImportCredits.filter(
              credit => credit.chain_code === chain
            ).reduce((sum, credit) => sum + BigInt(credit.amount), 0n) *
            BigInt(1 + fundedOperators)
          : 0n,
        pools = config.enableMockLiqPools
          ? mockLiqPools
              .filter(pool => pool.chain_code === chain)
              .reduce(
                (sum, pool) => sum + BigInt(pool.initial_chain_amount),
                0n
              )
          : 0n
      return launch + credits + pools
    })
  }

  /**
   * Ethereum deployment principal, in nine-decimal depot units.
   *
   * @param config - Resolved pool, import and operator settings.
   * @param lcoImportPlan - Optional launch-data custody.
   * @param mockLiqPools - Mock registrations remaining after launch-data replacement.
   * @returns The same obligation used by the Ethereum custody checkpoints.
   */
  export function ethereumMockPrincipal(
    config: ClusterConfig,
    lcoImportPlan: WireLcoImportTool.Plan,
    mockLiqPools: readonly SysioContracts.SysioLiqRegliqpoolAction[]
  ): bigint {
    return mockShadowObligations(config, lcoImportPlan, mockLiqPools)[
      Constants.ETHEREUM_CHAIN_CODENAME
    ]
  }

  /**
   * Plan the epoch-zero mock syndication import (with each FUNDED underwriting operator's
   * credit — the first `batchOperatorUnderwriting.fundedOperatorCount` — when
   * {@link isUnderwritingImport}) and the custody backing that must follow every shadow
   * mint: mock shadow, and the launch-data import's when local outposts hold its custody.
   * Each only when its option is on.
   *
   * @param parent - The PhaseGroup the phases join.
   * @param config - The resolved cluster config.
   * @param batchOperators - The bootstrap batch-operator labels.
   * @param obligations - Full planned custody per outpost in depot units.
   * @param backLcoImport - Whether the launch-data import's shadow needs local custody too.
   */
  function planMockImportAndBacking<C extends ClusterBuildContext>(
    parent: ClusterBuildParent<C>,
    config: ClusterConfig,
    batchOperators: readonly string[],
    obligations: PerOutpostChain<bigint>,
    backLcoImport: boolean
  ): void {
    const underwritingImport = isUnderwritingImport(config)
    if (config.enableMockSyndicationImport) {
      Steps.registry.planMockSyndicationImport<C>(
        parent,
        "MockSyndicationImport",
        underwritingImport
          ? "Import the mock bonder and batch-operator underwriting positions during epoch zero"
          : "Import the mock bonder positions during epoch zero",
        {},
        underwritingImport
          ? batchOperators.slice(
              0,
              config.batchOperatorUnderwriting.fundedOperatorCount
            )
          : []
      )
    }
    if (
      config.enableMockSyndicationImport ||
      config.enableMockLiqPools ||
      backLcoImport
    ) {
      Steps.mockShadowBacking.planSolana<C>(
        parent,
        obligations[Constants.SOLANA_CHAIN_CODENAME]
      )
      Steps.mockShadowBacking.planEthereum<C>(
        parent,
        obligations[Constants.ETHEREUM_CHAIN_CODENAME]
      )
    }
  }

  /**
   * Emit each daemon's `start.sh` — ONE step per daemon, never one step looping
   * over N, so the Report validates every script individually.
   *
   * Placed LAST in the bootstrap: an operator node's argv includes its OPP
   * daemon args, which resolve from `OperatorDaemonArtifactsKey` — asserting
   * that output before the outpost deploys have published it would throw.
   *
   * @param parent - The phase group to register the phase on.
   * @param config - The resolved cluster config (which daemons exist).
   */
  function planStartScripts<C extends ClusterBuildContext>(
    parent: ClusterBuildPhaseGroup<C>,
    config: ClusterConfig
  ): void {
    // The daemon SET comes from DaemonConfig — never re-derived here, or the
    // emit labels and the enumeration can drift. That includes the bundle
    // gate: it reads the LABELS, so "is a debugging-server start.sh emitted?"
    // and "is its bundle copied?" are one predicate. Re-deriving the flag
    // would let `plannedLabels` gain a condition the copy step never learns,
    // emitting a script that execs a binary nobody copied.
    const labels = DaemonConfig.plannedLabels(config),
      debuggingServerEnabled = labels.includes(
        DaemonConfig.DebuggingServerSubpath
      ),
      phase = ClusterBuildPhase.create<C>(
        parent,
        "StartScripts",
        "Bundle the debugging server + emit a start.sh for every daemon"
      )
    // The bundle copy precedes the scripts: the server's start.sh lives in the
    // directory this step creates. Skipped wholesale when the server is
    // disabled — shipping 15 MB for a server that never runs is waste.
    if (debuggingServerEnabled)
      phase.push(
        Steps.debuggingServerBundle.planCopy<C>(
          Actor.Sysio,
          "copy-debugging-server-bundle",
          "copy the bundled debugging server into the cluster tree",
          {}
        )
      )
    Steps.startScript.planPhase<C>(phase, labels)
  }

  /** An action the bootstrap delegates through a native permission of the same name. */
  type DelegatedAction =
    | Steps.contracts.sysio.andon.Permission
    | Steps.contracts.sysio.bond.Permission

  /**
   * The two steps that delegate one of a system contract's actions: an
   * `updateauth` creating the native child permission named after the action,
   * satisfied by `delegate@active` or `sysio@active`, then the `linkauth` that
   * requires that permission for the action. The contract's own `active`
   * authorizes both.
   *
   * @param contract - The contract whose action is delegated.
   * @param action - The action, which also names the permission.
   * @param delegate - The account delegated to beside `sysio`.
   * @returns The updateauth step, then the linkauth step.
   */
  function planDelegatedAction<C extends ClusterBuildContext>(
    contract: SysioContracts.SysioContractName,
    action: DelegatedAction,
    delegate: string
  ): ClusterBuildStep.Any<C>[] {
    const account = SysioContractAccount[contract],
      authorization = WireClient.activeAuthorization(account)
    return [
      Steps.contracts.sysio.system.planUpdateauth<C>(
        Actor.Sysio,
        `delegate-${contract}-${action}`,
        `delegate ${account}@${action} to ${delegate} and governance`,
        {},
        {
          account,
          permission: action,
          parent: WireClient.ActivePermission,
          auth: WireSysioContractTool.sysioActiveDelegateAuthority(delegate)
        },
        authorization
      ),
      planLinkedAction<C>(contract, action, action)
    ]
  }

  /**
   * The `linkauth` step requiring `permission` for one action of a system contract.
   * The contract's own `active` authorizes it.
   *
   * @param contract - The contract whose action is linked.
   * @param action - The action the link applies to.
   * @param permission - The native permission the action requires.
   * @returns The linkauth step.
   */
  function planLinkedAction<C extends ClusterBuildContext>(
    contract: SysioContracts.SysioContractName,
    action: DelegatedAction | Steps.contracts.sysio.andon.AccountCreationAction,
    permission: DelegatedAction
  ): ClusterBuildStep.Any<C> {
    const account = SysioContractAccount[contract]
    return Steps.contracts.sysio.system.planLinkauth<C>(
      Actor.Sysio,
      `link-${contract}-${action}`,
      `link ${account}::${action} to its ${permission} permission`,
      {},
      { account, code: account, type: action, requirement: permission },
      WireClient.activeAuthorization(account)
    )
  }

  /**
   * One parallel node-start group: a phase per node, each holding that node's
   * single start step — the shape every role's start group shares.
   *
   * @param parent - The phase group to register the group on.
   * @param name - Group name (the Report heading).
   * @param description - Group description.
   * @param nodes - The planned nodes to start.
   * @param actorFor - The Report actor of a node's start step.
   * @returns The registered group.
   */
  function planNodeStartGroup<C extends ClusterBuildContext>(
    parent: ClusterBuildPhaseGroup<C>,
    name: string,
    description: string,
    nodes: readonly NodeConfig[],
    actorFor: (node: NodeConfig) => Report.Actor
  ): ClusterBuildPhaseGroup<C> {
    const group = ClusterBuildPhaseGroup.create<C>(parent, name, description, {
      parallel: true,
      concurrency: NodeStartConcurrency
    })
    nodes.forEach(node =>
      ClusterBuildPhase.create<C>(group, node.name, `Start ${node.name}`).push(
        Steps.processes.nodeop.planStart<C>(
          actorFor(node),
          `start-${node.name}`,
          `start ${node.name}`,
          {},
          node.name
        )
      )
    )
    return group
  }

  /**
   * The bootstrap's emission config with the T5 DEX earmark carved out of `t5_distributable`
   * (`t5_floor` unchanged). Every launch pool's WIRE side leaves the `sysio` treasury, so it
   * must sit outside the distributable pool, or the epoch readiness gate later finds the
   * treasury short by it (wire-sysio `docs/platform-bootstrap-config.md`, "T5 DEX earmark").
   *
   * @param dexEarmark - The WIRE subunits every seeded pool drains: the import's and the
   *   mock ones that survive it.
   * @returns The `system::setemitcfg` config.
   * @throws If the earmark exceeds the T5 allotment.
   */
  export function emissionConfig(
    dexEarmark: bigint
  ): SysioContracts.SysioSystemEmissionConfigType {
    const allotment = BigInt(
      Constants.EMISSION_CONFIG_DEFAULTS.t5_distributable
    )
    Assert.ok(
      dexEarmark <= allotment,
      `ClusterBuildDefaults: the pools' ${dexEarmark} WIRE subunits exceed the T5 allotment ${allotment}`
    )
    return {
      ...Constants.EMISSION_CONFIG_DEFAULTS,
      // A string: the difference need not fit a double exactly.
      t5_distributable: (allotment - dexEarmark).toString()
    }
  }

  /**
   * Refuse a bootstrap whose WIRE commitments exceed the supply: the launch import's claims,
   * the T5 distributable left after the earmark, every seeded pool's WIRE side and the most
   * the node-owner tiers can vest.
   *
   * @param claims - The launch import's WIRE claims, in subunits.
   * @param dexEarmark - The WIRE subunits every seeded pool drains.
   * @throws If the commitments exceed {@link Constants.WIRE_SUPPLY}.
   */
  export function assertWireBudget(claims: bigint, dexEarmark: bigint): void {
    const distributable = BigInt(emissionConfig(dexEarmark).t5_distributable),
      nodeOwners = Constants.nodeOwnerCommitment(
        Constants.EMISSION_CONFIG_DEFAULTS
      ),
      committed = claims + distributable + dexEarmark + nodeOwners
    Assert.ok(
      committed <= Constants.WIRE_SUPPLY,
      `ClusterBuildDefaults: the bootstrap commits ${committed} WIRE subunits (claims ${claims}, T5 distributable ${distributable}, pools ${dexEarmark}, node owners ${nodeOwners}), beyond the ${Constants.WIRE_SUPPLY} supply`
    )
  }

  /**
   * One outpost chain's `sysio.epoch::setconfig` data: the chain's consensus epoch duration, its
   * traffic wait and late-delivery window at the contract default (half the minimum,
   * `EpochContractSteps.DefaultShareOfMinimumSec`), and the chain's one batch-operator group
   * ({@link FixedScheduleGroups}) sized from the batch-operator topology (every chain is sized
   * the same, since every bootstrapped batch operator serves every chain).
   * `batch_operator_minimum_active` is the group size, which `setconfig` requires.
   *
   * The size itself comes from {@link BatchOperatorSchedule.resolve} — the ONE
   * place it is derived and validated, shared with
   * `ClusterConfigProvider.resolve` so this step can never emit a shape the
   * CLI/flow boundary would have accepted differently (or vice versa).
   *
   * Exported (a pure value helper, not a Step) so the spec is unit-testable
   * without standing up a cluster.
   *
   * @param config - The resolved cluster config (topology + epoch overrides).
   * @param chain - The outpost chain the config is for.
   * @returns The chain's `epoch::setconfig` action data.
   * @throws If the resulting group shape violates the spec.
   */
  export function epochConfig(
    config: ClusterConfig,
    chain: Constants.OutpostChainCodename
  ): SysioContracts.SysioEpochSetconfigAction {
    const { operatorsPerEpoch } = BatchOperatorSchedule.resolve({
      batchOperatorCount: config.batchOperatorCount,
      operatorsPerEpoch: config.operatorsPerEpoch
    })
    return {
      chain_code: chain,
      epoch_duration_sec: config.outpostEpochDurationSec[chain],
      traffic_wait_sec: Steps.contracts.sysio.epoch.DefaultShareOfMinimumSec,
      late_window_sec: Steps.contracts.sysio.epoch.DefaultShareOfMinimumSec,
      operators_per_epoch: operatorsPerEpoch,
      batch_operator_minimum_active: operatorsPerEpoch,
      batch_op_groups: FixedScheduleGroups,
      epoch_retention_envelope_log_count:
        config.epochRetentionEnvelopeLogCount ?? EnvelopeLogRetentionEpochs
    }
  }

  /**
   * Assert the `sysio.opreg::setconfig` window this bootstrap installs holds the percent rail's sample
   * at every outpost chain's `sysio.epoch::setconfig` schedule, the rule both setters enforce. A
   * seated batch operator is on duty every epoch (a chain runs one group), each at least
   * `epoch_duration_sec` long, so the window holds at most `terminate_window_ms` over that duration
   * duties; they must reach `terminate_min_pct_samples`. The consecutive rail counts missed duty
   * epochs whatever their age, so it puts no bound on the window.
   *
   * Exported (a pure value helper, not a Step) so the rule is unit-testable without standing up a
   * cluster.
   *
   * @param config - The resolved cluster config (topology, epoch and termination overrides).
   * @throws If a chain's schedule leaves the window short of the percent rail's sample.
   */
  export function assertTerminationWindow(config: ClusterConfig): void {
    const {
      terminate_window_ms: windowMs,
      terminate_min_pct_samples: minimumPercentSamples
    } = operatorRegistryConfig(config)
    OutpostChainCodenames.forEach(chain => {
      const { epoch_duration_sec: epochDurationSec } = epochConfig(config, chain),
        dutyIntervalMs = epochDurationSec * ProtocolTiming.MsPerSecond,
        duties = Math.floor(Number(windowMs) / dutyIntervalMs),
        schedule = `the ${chain} schedule (${epochDurationSec} s epochs)`
      Assert.ok(
        duties >= minimumPercentSamples,
        `ClusterBuildDefaults: terminate_window_ms ${windowMs} holds ${duties} duty epochs of ${schedule}, fewer than terminate_min_pct_samples (${minimumPercentSamples})`
      )
    })
  }

  /**
   * Render a collateral code without losing packed bits or changing its identity.
   * Zero retains the contract's empty-code sentinel; malformed codes fail before
   * an action is planned instead of becoming a different valid code.
   * @param value - The configured packed collateral code.
   * @returns Its canonical ABI string.
   */
  function collateralCode(value: number): string {
    Assert.ok(
      Number.isSafeInteger(value) && value >= 0,
      "collateral code must be a canonical packed slug_name"
    )
    const code = SlugName.toString(value)
    Assert.ok(
      value === 0 || SlugName.from(code) === value,
      "collateral code must be a canonical packed slug_name"
    )
    return code
  }

  /**
   * The `sysio.opreg::setconfig` data — dev defaults + the config's per-type
   * collateral minimums (a flow's `defaults.requiredBatchOperatorCollateral` etc. flow through
   * here, gating `OPERATOR_STATUS_ACTIVE` on real deposits).
   */
  function operatorRegistryConfig(
    config: ClusterConfig
  ): SysioContracts.SysioOpregSetconfigAction {
    const toChainMinBond = (
      requirement: CollateralRequirement
    ): SysioContracts.SysioOpregChainMinBondType => ({
      chain_code: collateralCode(requirement.chainCode),
      token_code: collateralCode(requirement.tokenCode),
      min_bond: requirement.minimumBond,
      config_timestamp_ms: 0
    })
    return {
      terminate_prune_delay_ms: 600_000,
      terminate_max_consecutive_misses:
        config.terminateMaxConsecutiveMisses ??
        DefaultTerminateMaxConsecutiveMisses,
      terminate_max_pct_misses_24h:
        config.terminateMaxPercentMisses24h ??
        DefaultTerminateMaxPercentMisses24h,
      terminate_min_pct_samples:
        config.terminateMinimumPercentSamples ??
        DefaultTerminateMinimumPercentSamples,
      terminate_window_ms: config.terminateWindowMs ?? DefaultTerminateWindowMs,
      req_prod_collat: config.requiredProducerCollateral.map(toChainMinBond),
      req_batchop_collat:
        config.requiredBatchOperatorCollateral.map(toChainMinBond),
      req_uw_collat: config.requiredUnderwriterCollateral.map(toChainMinBond)
    }
  }
}
