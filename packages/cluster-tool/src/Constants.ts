import Assert from "node:assert"
import { Option } from "@3fv/prelude-ts"
import { Hash, KeyType, PrivateKey, SlugName, SysioContracts } from "@wireio/sdk-core"
import { range, uniq } from "lodash"

import {
  EthereumNativeTokenCodename,
  NativeTokenDepotPrecision,
  OutpostChainCodename as SharedOutpostChainCodename,
  OutpostChainCodenames,
  SolanaNativeTokenCodename,
  type OutpostEpochDurations,
  type QueryEngineLimitKey
} from "@wireio/cluster-tool-shared"

import type { ClusterBuildStepOptions } from "./orchestration/ClusterBuildStep.js"

/**
 * Cross-cutting harness constants — development keys, system-account names,
 * token / ROA parameters, contract paths, plugin sets, operator-account-handle
 * generators, and the emissions config defaults. Ported from the former
 * the former `cluster/constants.ts`; network ports are NOT here — they live on
 * `config/BindConfigProvider.ts`, which owns binding.
 */
export namespace Constants {
  /**
   * Basis points per whole: 1 bps = 1/10_000, so `bps` basis points of `x` is
   * `x × bps / BasisPoints`. A unit definition, not a tunable — every
   * basis-point computation divides by it.
   */
  export const BasisPoints = 10_000n
  /** Depot asset frame shared by native collateral and syndication. */
  export const DepotPrecisionCap = 9
  export const WireChainCode = Number(SlugName.from("WIRE"))
  export const WireTokenCode = WireChainCode
  /** Seed for the deterministic dev K1 key pair (matches the genesis bios key). */
  const DefaultK1KeyPairSeed = "nathan"

  /** The deterministic development K1 key pair (genesis bios key). */
  export const DefaultK1KeyPair = Option.try(() => {
    const privKeyDigest = Hash.sha256().update(DefaultK1KeyPairSeed).digest(),
      privateKey = PrivateKey.regenerate(KeyType.K1, privKeyDigest),
      publicKey = privateKey.toPublic()
    return {
      privateKey,
      publicKey,
      privateKeyWIF: privateKey.toWif(),
      publicKeyWIF: publicKey.toLegacyString()
    }
  }).getOrThrow(`Failed to create default key pair: ${DefaultK1KeyPairSeed}`)

  export type DefaultK1KeyPairType = typeof DefaultK1KeyPair

  /**
   * The Solana liq token's codename (`LIQSOL`): the shadow symbol code, the `sysio.tokens`
   * code and the token code every LIQSOL syndication carries. Renaming it renames the token
   * across the registry, the mock data and the flows.
   */
  export const LIQSOL_CODENAME = "LIQSOL"

  /** Default sysio development private key (WIF format). */
  export const DEV_K1_PRIVATE_KEY = DefaultK1KeyPair.privateKeyWIF
  /** Default sysio development public key (SYS prefix). */
  export const DEV_K1_PUBLIC_KEY = DefaultK1KeyPair.publicKeyWIF

  /** Seed for the deterministic dev BLS key pair. */
  const DefaultBLSKeyPairSeed = "wire"

  /** The deterministic development BLS key pair (genesis finalizer key). */
  export const DefaultBLSKeyPair = Option.try(() => {
    const privKeyDigest = Hash.sha256().update(DefaultBLSKeyPairSeed).digest(),
      privateKey = PrivateKey.regenerate(KeyType.BLS, privKeyDigest),
      publicKey = privateKey.toPublic()
    return {
      privateKey,
      publicKey,
      proofOfPossession: privateKey.proofOfPossessionSignature,
      privateKeyStr: privateKey.toString(),
      publicKeyStr: publicKey.toString(),
      proofOfPossessionStr: privateKey.proofOfPossessionString
    }
  }).getOrThrow(
    `Failed to create default BLS key pair: ${DefaultBLSKeyPairSeed}`
  )

  export type DefaultBLSKeyPairType = typeof DefaultBLSKeyPair

  /** Default sysio development BLS private key. */
  export const DEV_BLS_PRIVATE_KEY = DefaultBLSKeyPair.privateKeyStr
  /** Default sysio development BLS public key. */
  export const DEV_BLS_PUBLIC_KEY = DefaultBLSKeyPair.publicKeyStr
  /** Default sysio development BLS proof of possession. */
  export const DEV_BLS_PROOF_OF_POSSESSION =
    DefaultBLSKeyPair.proofOfPossessionStr

  /**
   * Format a nodeop signature-provider config value:
   * `<name>,<chain-kind>,<key-type>,<public-key>,KEY:<private-key>`.
   *
   * @param name - Provider name.
   * @param chainKind - Chain-kind string (`wire` / `ethereum` / `solana`).
   * @param keyType - Key-type string (`wire` / `wire_bls` / `ethereum` / `solana`).
   * @param publicKey - Public key string.
   * @param privateKey - Private key string.
   * @returns The formatted signature-provider spec.
   */
  export function formatSignatureProvider(
    name: string,
    chainKind: string,
    keyType: string,
    publicKey: string,
    privateKey: string
  ): string {
    return `${name},${chainKind},${keyType},${publicKey},KEY:${privateKey}`
  }

  /** The default dev WIRE signature-provider spec. */
  export function devSignatureProvider(): string {
    return formatSignatureProvider(
      `wire-${DEV_K1_PUBLIC_KEY}`,
      "wire",
      "wire",
      DEV_K1_PUBLIC_KEY,
      DEV_K1_PRIVATE_KEY
    )
  }

  /**
   * The governance authority `sysio.councl::syncnodes` writes: its `active` is a
   * supermajority of the `sysio.roa` tier-1 node owners. `sysio` can be handed to it.
   */
  export const NODE_OWNERS_AUTHORITY = "sysio.nodes"
  /**
   * The governance authority `sysio.councl` writes when an election seats its last
   * member: its `active` is a supermajority of the seated council.
   */
  export const COUNCIL_AUTHORITY = "sysio.cncl"
  /**
   * The accounts `sysio` can be delegated to. The bootstrap creates each with an
   * `owner` of `sysio@active` and an `active` nobody can satisfy until the contract
   * first writes it.
   */
  export const GOVERNANCE_AUTHORITY_ACCOUNTS = [
    NODE_OWNERS_AUTHORITY,
    COUNCIL_AUTHORITY
  ] as const

  /** One of {@link GOVERNANCE_AUTHORITY_ACCOUNTS}. */
  export type GovernanceAuthorityAccount =
    (typeof GOVERNANCE_AUTHORITY_ACCOUNTS)[number]

  /**
   * Whether `account` is one of the {@link GOVERNANCE_AUTHORITY_ACCOUNTS}.
   *
   * @param account - The account name.
   * @returns True for `sysio.nodes` and `sysio.cncl`.
   */
  export function isGovernanceAuthorityAccount(
    account: string
  ): account is GovernanceAuthorityAccount {
    return GOVERNANCE_AUTHORITY_ACCOUNTS.some(authority => authority === account)
  }

  /** The root account: every system account is governed by its `active`, and a handoff repoints it. */
  export const SYSIO_ACCOUNT =
    SysioContracts.SysioContractAccount[SysioContracts.SysioContractName.system]
  /** The genesis account nobody can authorize; an authority delegating to it is unsatisfiable. */
  export const NULL_ACCOUNT = "sysio.null"
  /** The genesis account whose permissions the chain keeps equal to the producer schedule. */
  export const PRODUCERS_ACCOUNT = "sysio.prods"

  /** System accounts created during bootstrap. */
  export const SYSTEM_ACCOUNTS = [
    "sysio.noop",
    "sysio.bpay",
    "sysio.msig",
    "sysio.names",
    "sysio.token",
    "sysio.vpay",
    "sysio.wrap",
    "sysio.roa",
    "sysio.acct",
    "sysio.authex",
    "sysio.chains",
    "sysio.tokens",
    "sysio.epoch",
    "sysio.opreg",
    "sysio.msgch",
    "sysio.chalg",
    "sysio.dclaim",
    "sysio.swap",
    "sysio.liq",
    "sysio.andon",
    "sysio.bond",
    "sysio.synd",
    "sysio.cust",
    "sysio.councl",
    NODE_OWNERS_AUTHORITY,
    COUNCIL_AUTHORITY,
    "sysio.kicker",
    "sysio.gov",
    "sysio.ops",
    "dev.owner1"
  ] as const

  export type SystemAccountName = (typeof SYSTEM_ACCOUNTS)[number]

  /** Maximum token supply: 1 billion. */
  export const TOKEN_MAX_SUPPLY = "1000000000.0000 SYS"
  /** Initial funds transferred to each producer account. */
  export const PRODUCER_INITIAL_FUNDS = "1000000.0000 SYS"
  /** Core symbol precision and name (e.g. "4,SYS"). */
  export const CORE_SYMBOL_SPECIFICATION = "4,SYS"
  /** Core symbol name only. */
  export const CORE_SYMBOL = "SYS"
  /** Core symbol decimal precision. */
  export const CORE_SYMBOL_PRECISION = 4
  /** Decimal precision of the WIRE token (`9,WIRE`): one WIRE is 10^9 subunits. */
  export const WIRE_PRECISION = 9
  /**
   * The WIRE supply, in subunits (1,000,000,000 WIRE): the token's maximum, all issued to
   * `sysio` at bootstrap. Every emission allotment, node-owner commitment and launch-import
   * claim draws on it.
   */
  export const WIRE_SUPPLY = 1_000_000_000n * 10n ** BigInt(WIRE_PRECISION)
  /**
   * Depot-frame precision every liq token is registered at, and so the precision of every
   * shadow symbol (`9,LIQSOL`). Changing it changes the registered tokens and every shadow
   * asset the harness renders.
   */
  export const LIQ_TOKEN_PRECISION = 9
  /**
   * The shadow symbol of a liq token codename at {@link LIQ_TOKEN_PRECISION}, in ABI form.
   *
   * @param codename - The token codename (`LIQSOL`).
   * @returns The symbol (`9,LIQSOL`).
   */
  export function liqSymbol(codename: string): string {
    return `${LIQ_TOKEN_PRECISION},${codename}`
  }

  /**
   * The `sysio.chains` codename of the Ethereum outpost. The registry, the operator daemons'
   * outpost client ids and every chain-keyed contract row use it — an ALIAS of the shared
   * declaration the persisted config schema keys per-chain values by.
   */
  export const ETHEREUM_CHAIN_CODENAME = SharedOutpostChainCodename.ETHEREUM
  /** The `sysio.chains` codename of the Solana outpost; see {@link ETHEREUM_CHAIN_CODENAME}. */
  export const SOLANA_CHAIN_CODENAME = SharedOutpostChainCodename.SOLANA

  /**
   * The shadow liq symbols the bootstrap opens on `sysio.liq` — `[chainCodename,
   * tokenCodename]`, one per liq token the registry registers. The shadow symbols, the
   * syndication pairs, the mock yield pools and the launch-data import all derive from it,
   * in this order.
   */
  export const SHADOW_LIQ_TOKEN_PAIRS = [
    [ETHEREUM_CHAIN_CODENAME, "LIQETH"],
    [SOLANA_CHAIN_CODENAME, LIQSOL_CODENAME]
  ] as const

  /**
   * The liq token a chain syndicates — its {@link SHADOW_LIQ_TOKEN_PAIRS} entry's token.
   *
   * @param chainCode - The depot chain code (`SOLANA`).
   * @returns The liq token codename (`LIQSOL`).
   * @throws When the chain has no shadow liq pair.
   */
  export function liqTokenCode(chainCode: string): string {
    const pair = SHADOW_LIQ_TOKEN_PAIRS.find(([chain]) => chain === chainCode)
    if (pair == null) {
      throw new Error(`Constants: chain ${chainCode} has no shadow liq token`)
    }
    return pair[1]
  }

  /**
   * The depot codename of the Ethereum outpost's native asset (`sysio.tokens`
   * code `ETH`) — an ALIAS of the shared declaration the persisted config
   * schemas default from, kept under the harness's codename spelling.
   */
  export const ETH_TOKEN_CODENAME = EthereumNativeTokenCodename
  /** The depot codename of the Solana outpost's native asset (`sysio.tokens` code `SOL`); see {@link ETH_TOKEN_CODENAME}. */
  export const SOL_TOKEN_CODENAME = SolanaNativeTokenCodename
  /**
   * The depot precision every native outpost token is registered at — the
   * frame a native stake / reserve `TokenAmount` is in (an alias of the shared
   * `NativeTokenDepotPrecision`).
   */
  export const NATIVE_TOKEN_PRECISION = NativeTokenDepotPrecision

  /**
   * Each outpost chain paired with its NATIVE asset's codename —
   * `[chainCodename, tokenCodename]`, in {@link SHADOW_LIQ_TOKEN_PAIRS} order.
   * The registry's native token rows, the chain-token bindings and a pre-funded
   * launch's per-outpost stake all derive from it.
   */
  export const NATIVE_TOKEN_PAIRS = [
    [ETHEREUM_CHAIN_CODENAME, ETH_TOKEN_CODENAME],
    [SOLANA_CHAIN_CODENAME, SOL_TOKEN_CODENAME]
  ] as const

  /** An outpost chain's codename — an alias of the shared enum, never re-spelled. */
  export import OutpostChainCodename = SharedOutpostChainCodename

  /**
   * The native asset codename of an outpost chain — its {@link NATIVE_TOKEN_PAIRS}
   * entry's token.
   *
   * @param chainCode - The depot chain code (`SOLANA`).
   * @returns The native token codename (`SOL`).
   * @throws When the chain has no native asset pair.
   */
  export function nativeTokenCode(chainCode: string): string {
    const pair = NATIVE_TOKEN_PAIRS.find(([chain]) => chain === chainCode)
    if (pair == null) {
      throw new Error(`Constants: chain ${chainCode} has no native asset`)
    }
    return pair[1]
  }

  /** Suffix on a shadow's token codename naming its yield pool's pair token (`LIQSOL` → `LIQSOLP`). */
  export const LIQ_POOL_PAIR_SUFFIX = "P"

  /**
   * The pair (LP) token code of a liq token's yield pool.
   *
   * @param codename - The liq token codename (`LIQSOL`).
   * @returns The pair code (`LIQSOLP`).
   */
  export function liqPoolPairCode(codename: string): string {
    return `${codename}${LIQ_POOL_PAIR_SUFFIX}`
  }

  /**
   * `total_sys` for `sysio.roa::activateroa` — the supply the ROA RAM pool is
   * sized from. Changing it resizes the RAM pool; see `docs/production-bootstrap.md`.
   */
  export const ROA_TOTAL_SYS = "75496.0000 SYS"
  /** `bytes_per_unit` for `activateroa`; must divide `newaccount_ram` (1144). */
  export const ROA_BYTES_PER_UNIT = 104

  /**
   * The `sysio.andon` panic account: besides `sysio`, the one account that may pull and
   * clear the depot's emergency stop. The bootstrap creates it (under `panicPublicKey`; when
   * none is named, under a key a KMS cluster adopts or creates in KMS, else the cluster's
   * initial key) and delegates the native `sysio.andon@pull` and `@clear` permissions to it.
   */
  export const PANIC_ACCOUNT = "andon.panic"

  /**
   * The `sysio.bond` judge account: besides `sysio`, the one account that may rule a
   * request VALID or INVALID. The bootstrap creates it (under `judgePublicKey`; when none
   * is named, under a key a KMS cluster adopts or creates in KMS, else the cluster's
   * initial key) and delegates the native `sysio.bond@rslvvalid` and `@rslvinvalid`
   * permissions to it.
   */
  export const JUDGE_ACCOUNT = "bond.judge"

  /**
   * The accounts a system contract's native permissions delegate to. Each holds a key
   * of its own, so each sits outside `sysio.*`, under a prefix of its own.
   */
  export const DELEGATE_ACCOUNTS = [PANIC_ACCOUNT, JUDGE_ACCOUNT] as const

  /** One of the {@link DELEGATE_ACCOUNTS}. */
  export type DelegateAccount = (typeof DELEGATE_ACCOUNTS)[number]

  /**
   * Whether `account` is one of the {@link DELEGATE_ACCOUNTS}.
   *
   * @param account - An account name or key handle.
   * @returns True for `andon.panic` and `bond.judge`.
   */
  export function isDelegateAccount(account: string): account is DelegateAccount {
    return (DELEGATE_ACCOUNTS as readonly string[]).includes(account)
  }

  /** The character between an account name's prefix and the rest of it. */
  export const ACCOUNT_NAME_SEPARATOR = "."

  /**
   * The bare name a delegate account sits under.
   *
   * @param account - The delegate account.
   * @returns Its name prefix.
   * @throws When the account has no prefix: reserving it would take the delegate's own name.
   */
  export function delegateNamePrefix(account: string): string {
    const [prefix, ...rest] = account.split(ACCOUNT_NAME_SEPARATOR)
    Assert.ok(
      prefix.length > 0 && rest.length > 0,
      `delegate account ${account} must sit under a name prefix`
    )
    return prefix
  }

  /**
   * The bare names the {@link DELEGATE_ACCOUNTS} sit under (`andon`, `bond`). The
   * bootstrap creates each as an account nobody can act for, so no node owner can
   * register the name itself, and no tier-1 owner can mint `<prefix>.<generated>`
   * accounts under it.
   */
  export const DELEGATE_NAME_PREFIXES = uniq(DELEGATE_ACCOUNTS.map(delegateNamePrefix))

  /** Name of the kiod wallet the bootstrap creates and helpers re-open. */
  export const DEFAULT_WALLET_NAME = "default"

  /** Producer-handoff timeout (seconds). */
  export const PRODUCER_HANDOFF_TIMEOUT_S = 90
  /** Maximum block CPU usage (microseconds). */
  export const MAX_BLOCK_CPU_USAGE = 200_000
  /** Maximum transaction CPU usage (microseconds). */
  export const MAX_TRANSACTION_CPU_USAGE = 150_000
  /**
   * Genesis `target_block_net_usage_pct` and `target_block_cpu_usage_pct`, in hundredths of a
   * percent (10 = 0.1%). Above the target the chain shrinks every account's NET or CPU limit
   * toward its share of the block maximum; one shared value prices NET the same way as CPU.
   */
  export const TARGET_BLOCK_USAGE_PCT = 10
  /**
   * Genesis `notify_cpu_stipend` (microseconds): the CPU of a notified contract
   * that whoever pays for the notifying action covers. Matches wire-sysio's
   * default; governance changes it through `setparams`.
   */
  export const NOTIFY_CPU_STIPEND = 100
  /**
   * The genesis `max_authority_depth`: how many delegations deep the chain follows
   * when it checks whether an authority is satisfied. A delegation past it counts as
   * unsatisfied, so raising it lets deeper delegation chains carry weight.
   */
  export const MAX_AUTHORITY_DEPTH = 10
  /** Maximum number of active block producers. */
  export const MAX_PRODUCERS = 21
  /**
   * `sysio.system::min_schedule_size` — the floor `update_ranked_producers`
   * publishes above. Below it the contract RETAINS the last good schedule rather
   * than publishing a shorter one, so a flow that takes a producer out of the
   * schedule needs one more schedulable producer than this to observe the exit.
   */
  export const MIN_SCHEDULE_SIZE = 4
  /**
   * `min_providers` for `sysio::setsnpcfg` — the matching snapshot-provider votes that
   * attest a snapshot: f + 1 for the {@link MAX_PRODUCERS}-finalizer set (f = 6), so every
   * attested snapshot carries an honest vote. Raising it demands more matching votes;
   * `setsnpcfg` accepts 1 through 30 (`max_snap_providers`).
   */
  export const SNAPSHOT_ATTESTATION_MIN_PROVIDERS = 7
  /**
   * `block_spacing` for `sysio::setsnpcfg` — blocks between attested snapshot heights, the
   * contract's `snapshot_attestation::default_block_spacing`. Changing it changes which
   * heights providers snapshot and vote on; nodes adopt a new value only on restart.
   */
  export const SNAPSHOT_ATTESTATION_BLOCK_SPACING = 25_000

  /**
   * Extra nodeop arguments applied to every node, in EVERY phase — the ini is
   * read via `--config-dir` by the bootstrap AND post-bootstrap launch forms
   * alike, so only phase-independent values may live here.
   *
   * The SHARED-25 deadlines (`max-transaction-time`,
   * `abi-serializer-max-time-ms`, `http-max-response-time-ms`) are phase- and
   * role-dependent and live solely in `NodeopProcess`'s companion constants:
   * an ini kv would resurrect a value the post-bootstrap argv deliberately
   * omits, since a CLI flag only wins when it is actually emitted.
   */
  export const NODEOP_EXTRA_ARGS = {
    voteThreads: 4,
    connectionCleanupPeriod: 15
  } as const

  /**
   * THE one spelling of the p2p plugin. It owns `p2p-peer-address` AND
   * `agent-name`, so any node that configures either must LOAD it — appbase
   * registers every compiled-in plugin's options regardless of which are
   * loaded, so the lines are otherwise accepted-and-ignored.
   */
  export const NET_PLUGIN = "sysio::net_plugin"
  /** THE one spelling of the chain HTTP-API plugin (`/v1/chain/*`). */
  export const CHAIN_API_PLUGIN = "sysio::chain_api_plugin"

  /**
   * Plugins loaded for every CLUSTER node.
   *
   * COMPOSED from {@link NET_PLUGIN} + {@link CHAIN_API_PLUGIN} so a standalone
   * artifact can name the two individually instead of spreading this array: a
   * future cluster-wide addition here must NOT silently reach
   * `ApiNodeIniRenderer.Plugins`, which is governed by the API-node baseline.
   */
  export const BASE_PLUGINS = [NET_PLUGIN, CHAIN_API_PLUGIN] as const

  /**
   * THE one spelling of the producer-api plugin — the `/v1/producer/*` control
   * endpoints. Loaded on every role but the API node
   * (`NodeConfig.runsProducerApiPlugin`); the standalone `create-api-node`
   * artifact omits it. Changing it changes the argv of every node that loads it
   * and the plugin list that carries it, together.
   */
  export const PRODUCER_API_PLUGIN = "sysio::producer_api_plugin"

  /** Additional plugins for producer / bios nodes. */
  export const PRODUCER_PLUGINS = [
    "sysio::producer_plugin",
    PRODUCER_API_PLUGIN
  ] as const

  /**
   * THE one spelling of the trace-api plugin, shared by the ini renderer and
   * the nodeop argv builder.
   *
   * trace_api is one of the role-gated plugins, each gated by its own
   * `NodeConfig` predicate: `runsTraceApiPlugin` (SHARED-25 AC#4) keeps it on
   * every role of a local cluster and on the operator and API nodes of an
   * external tree; `runsProducerApiPlugin` keeps {@link PRODUCER_API_PLUGIN}
   * on every role but the API node; `runsQueryEnginePlugin` loads
   * {@link QUERY_ENGINE_PLUGIN} on API nodes only. trace_api is NOT in
   * {@link PRODUCER_PLUGINS}, which bios / producer nodes load regardless of
   * deployment kind, because its gate drops it from an external tree's bios /
   * producer nodes. Two spellings would let the gate move in one surface only.
   */
  export const TRACE_API_PLUGIN = "sysio::trace_api_plugin"

  /**
   * THE one spelling of the query-engine plugin (`POST /v1/query/execute`),
   * read by the cluster ini renderer and the nodeop argv builder
   * (`NodeConfig.runsQueryEnginePlugin` gates both) and by the standalone
   * `ApiNodeIniRenderer`. Loaded on API-role cluster nodes — the cluster's
   * chain-read surface — and on every `create-api-node` artifact. The plugin
   * itself requires a node with no configured producer and a non-speculative
   * read mode.
   *
   * Changing it changes the plugin line of every API-node `config.ini`
   * (cluster and standalone) and the cluster API nodes' nodeop argv together.
   */
  export const QUERY_ENGINE_PLUGIN = "sysio::query_engine_plugin"

  /**
   * THE one spelling of nodeop's chain-state DB size option (SHARED-31), used
   * bare as an ini key / yargs flag name and as `--${…}` in a nodeop argv.
   *
   * Changing it changes the emitted `config.ini` key, the `create-api-node`
   * flag, and the cluster nodeop argv together — which is the point: three
   * spellings would let one surface drift.
   */
  export const CHAIN_STATE_DB_SIZE_MB_OPTION = "chain-state-db-size-mb"

  /**
   * THE one spelling of nodeop's read-mode option, used bare as an ini key and
   * as `--${…}` in a nodeop argv: the operator ini / daemon argv line
   * (`irreversible`) and the API-node query-engine block (`--query-engine-read-mode`).
   *
   * Changing it changes every emitted `config.ini` key and argv flag together.
   */
  export const READ_MODE_OPTION = "read-mode"

  /** One query-engine limit: its `QueryEngineLimits` member and the nodeop option it renders as. */
  export interface QueryEngineLimitOption {
    /** The camelCase member of `QueryEngineLimits` (the persisted / CLI-path key). */
    readonly member: QueryEngineLimitKey
    /** The plugin's own option name — the ini key. */
    readonly option: `query-${string}`
  }

  /**
   * THE one spelling of every `query-*` limit option, in the plugin's own
   * order. Read by `QueryEngineConfigProvider` (validation + ini lines for both
   * API-node renderers), the `--query-engine-*` flag registration of `create`
   * and `create-api-node`, and the external-config Verify mask — so a member,
   * its flag, and its ini key cannot drift apart.
   */
  export const QUERY_ENGINE_LIMIT_OPTIONS = [
    { member: "workerThreads", option: "query-worker-threads" },
    { member: "maxInFlight", option: "query-max-in-flight" },
    { member: "maxQueryBytes", option: "query-max-query-bytes" },
    { member: "timeoutMs", option: "query-timeout-ms" },
    { member: "maxCaptureMs", option: "query-max-capture-ms" },
    { member: "maxAbiBytes", option: "query-max-abi-bytes" },
    { member: "maxScanRows", option: "query-max-scan-rows" },
    { member: "maxRawBytes", option: "query-max-raw-bytes" },
    { member: "maxMemoryBytes", option: "query-max-memory-bytes" },
    { member: "maxGroups", option: "query-max-groups" },
    { member: "maxResultRows", option: "query-max-result-rows" },
    { member: "maxResponseBytes", option: "query-max-response-bytes" }
  ] as const satisfies readonly QueryEngineLimitOption[]

  /** Core system contract paths (relative to the build dir). */
  export const CONTRACT_PATHS = {
    "sysio.bios": "contracts/sysio.bios",
    "sysio.roa": "contracts/sysio.roa",
    "sysio.system": "contracts/sysio.system",
    "sysio.token": "contracts/sysio.token",
    "sysio.msig": "contracts/sysio.msig",
    "sysio.wrap": "contracts/sysio.wrap",
    noop: "unittests/test-contracts"
  } as const

  export type ContractName = keyof typeof CONTRACT_PATHS

  /** OPP contract paths (relative to the wire-sysio source dir, pre-built). */
  export const OPP_CONTRACT_PATHS = {
    "sysio.chains": "contracts/sysio.chains",
    "sysio.tokens": "contracts/sysio.tokens",
    "sysio.epoch": "contracts/sysio.epoch",
    "sysio.opreg": "contracts/sysio.opreg",
    "sysio.msgch": "contracts/sysio.msgch",
    "sysio.chalg": "contracts/sysio.chalg",
    "sysio.dclaim": "contracts/sysio.dclaim",
    "sysio.swap": "contracts/sysio.swap",
    "sysio.liq": "contracts/sysio.liq",
    "sysio.andon": "contracts/sysio.andon",
    "sysio.bond": "contracts/sysio.bond",
    "sysio.synd": "contracts/sysio.synd",
    "sysio.cust": "contracts/sysio.cust",
    "sysio.councl": "contracts/sysio.councl"
  } as const

  export type OppContractName = keyof typeof OPP_CONTRACT_PATHS

  /**
   * OPP system accounts granted `sysio.code` on their owner authority: every contract
   * that sends inline actions under its own authority. `sysio.andon` and
   * `sysio.councl` are absent — neither sends inline actions.
   */
  export const OPP_SYSTEM_ACCOUNTS = [
    "sysio.chains",
    "sysio.tokens",
    "sysio.epoch",
    "sysio.opreg",
    "sysio.msgch",
    "sysio.chalg",
    "sysio.dclaim",
    "sysio.swap",
    "sysio.liq",
    "sysio.bond",
    "sysio.synd",
    "sysio.cust"
  ] as const

  /** Plugins loaded on a batch-operator node. */
  export const BATCH_OPERATOR_PLUGINS = [
    "sysio::batch_operator_plugin",
    "sysio::external_debugging_plugin",
    "sysio::outpost_ethereum_client_plugin",
    "sysio::outpost_solana_client_plugin",
    "sysio::cron_plugin"
  ] as const

  /** Lowercase ASCII alphabet — single-character operator-account suffixes (wraps via modulo). */
  const LowercaseAlphabet = "abcdefghijklmnopqrstuvwxyz"

  /**
   * The prefix every bootstrap batch-operator label carries — the one
   * discriminator the batch-operator key policy
   * (`signatureProvider.batchOperatorKeyPolicy`) selects its identities by.
   */
  export const BatchOperatorLabelPrefix = "batchop."

  /**
   * Batch-operator durable harness LABEL for an index — `batchop.<letter>`.
   * The label is the operator's `ClusterKeyStore` key, its SSM secret-id
   * `{account}` segment, and the WIRE account name `sysio` creates for it
   * (`OperatorAccount.account`).
   *
   * @param index - Zero-based operator index.
   * @returns The label (e.g. `batchOperatorLabel(0)` → `"batchop.a"`).
   */
  export function batchOperatorLabel(index: number): string {
    return `${BatchOperatorLabelPrefix}${LowercaseAlphabet[index % LowercaseAlphabet.length]}`
  }

  /**
   * Whether `label` names a bootstrap batch operator ({@link batchOperatorLabel}).
   *
   * @param label - A durable harness label.
   * @returns `true` for `batchop.<letter>` labels.
   */
  export function isBatchOperatorLabel(label: string): boolean {
    return label.startsWith(BatchOperatorLabelPrefix)
  }

  /**
   * The labels of a cluster's bootstrap batch operators, in index order.
   *
   * @param count - The batch-operator roster size (`batchOperatorCount`).
   * @returns `batchOperatorLabel(0)` … `batchOperatorLabel(count - 1)`.
   */
  export function batchOperatorLabels(count: number): string[] {
    return range(count).map(batchOperatorLabel)
  }

  /**
   * Underwriter durable harness LABEL for an index — `uwrit.<letter>`. Same
   * label-vs-generated-`account` split as {@link batchOperatorLabel}.
   *
   * @param index - Zero-based underwriter index.
   * @returns The label (e.g. `underwriterLabel(1)` → `"uwrit.b"`).
   */
  export function underwriterLabel(index: number): string {
    return `uwrit.${LowercaseAlphabet[index % LowercaseAlphabet.length]}`
  }

  /**
   * Shape of the `sysio.system::setemitcfg` action payload. Mirrors the
   * on-chain `emission_config` struct (post wire-sysio PR #354 — no
   * `capital_bps`; the implicit capital reserve is the remainder).
   */
  export interface EmissionConfig {
    t1_allocation: number
    t2_allocation: number
    t3_allocation: number
    t1_duration: number
    t2_duration: number
    t3_duration: number
    min_claimable: number
    t5_distributable: number
    t5_floor: number
    target_annual_decay_bps: number
    annual_initial_emission: number
    annual_max_emission: number
    annual_min_emission: number
    compute_bps: number
    capex_bps: number
    governance_bps: number
    producer_bps: number
    batch_op_bps: number
    standby_end_rank: number
    standby_bps: number
    epoch_log_retention_count: number
    pay_cadence_epochs: number
  }

  /** Default emissions config used by bootstrap (mirrors the realistic test fixture). */
  export const EMISSION_CONFIG_DEFAULTS: EmissionConfig = {
    // Node-owner allocations are PER OWNER, not per tier. `addnodeowner` copies the
    // tier's value verbatim into that one owner's `nodedist` row, so a tier's total
    // exposure is this value times the tier cap (21 / 84 / 1000 — the `TN_MAX_NODE_OWNERS`
    // constants in wire-sysio `emissions.hpp`). At these values the three tiers commit
    // 341,500,000 WIRE against the 1,000,000,000 WIRE supply issued at bootstrap.
    t1_allocation: 7_500_000_000_000_000, // 7,500,000 WIRE x 1e9
    t2_allocation: 1_000_000_000_000_000, // 1,000,000 WIRE x 1e9
    t3_allocation: 100_000_000_000_000, // 100,000 WIRE x 1e9
    t1_duration: 12 * 30 * 24 * 60 * 60,
    t2_duration: 24 * 30 * 24 * 60 * 60,
    t3_duration: 36 * 30 * 24 * 60 * 60,
    min_claimable: 10_000_000_000,
    t5_distributable: 375_000_000_000_000_000,
    t5_floor: 125_000_000_000_000_000,
    target_annual_decay_bps: 6940,
    annual_initial_emission: 563_150_000_000_000 * 365,
    annual_max_emission: 3_000_000_000_000_000 * 365,
    annual_min_emission: 100_000_000_000_000 * 365,
    compute_bps: 4000,
    capex_bps: 2000,
    governance_bps: 1000,
    producer_bps: 7000,
    batch_op_bps: 3000,
    standby_end_rank: 28,
    // The standby retainer's share of the producer pool. 8% keeps the economics where the
    // weight-based model left them (28 of 343 weight units at full attendance); the rest funds
    // the per-block rate.
    standby_bps: 800,
    epoch_log_retention_count: 8640,
    pay_cadence_epochs: 1
  }

  /** The node owners tier 1 admits at most (wire-sysio `emissions.hpp` `T1_MAX_NODE_OWNERS`). */
  export const T1_MAX_NODE_OWNERS = 21
  /**
   * RAM one member entry of a governance authority bills: a `permission_level_weight`
   * rounded up to the chain's 16-byte billing alignment.
   */
  export const GOVERNANCE_AUTHORITY_MEMBER_RAM_BYTES = 32
  /** Entries of the placeholder `active` a governance authority is created with: `sysio.null@active`. */
  export const GOVERNANCE_AUTHORITY_PLACEHOLDER_ENTRIES = 1
  /**
   * RAM added to each governance authority's limit at bootstrap (640 bytes): a full
   * authority of {@link T1_MAX_NODE_OWNERS} members (the council's 21 seats, the tier-1
   * cap) less the placeholder entry the account was created with. Without it
   * `sysio.councl` cannot write the authority, so `syncnodes` fails and the last seat
   * of an election cannot be tabulated.
   */
  export const GOVERNANCE_AUTHORITY_RAM_BYTES =
    (T1_MAX_NODE_OWNERS - GOVERNANCE_AUTHORITY_PLACEHOLDER_ENTRIES) *
    GOVERNANCE_AUTHORITY_MEMBER_RAM_BYTES
  /** The node owners tier 2 admits at most (`T2_MAX_NODE_OWNERS`). */
  export const T2_MAX_NODE_OWNERS = 84
  /** The node owners tier 3 admits at most (`T3_MAX_NODE_OWNERS`). */
  export const T3_MAX_NODE_OWNERS = 1000

  /**
   * The most WIRE node owners can vest from the `sysio` treasury under `config`: each
   * tier's per-owner allocation times its owner cap (341,500,000 WIRE at the defaults).
   *
   * @param config - The emission config.
   * @returns The commitment, in WIRE subunits.
   */
  export function nodeOwnerCommitment(config: EmissionConfig): bigint {
    return (
      BigInt(config.t1_allocation) * BigInt(T1_MAX_NODE_OWNERS) +
      BigInt(config.t2_allocation) * BigInt(T2_MAX_NODE_OWNERS) +
      BigInt(config.t3_allocation) * BigInt(T3_MAX_NODE_OWNERS)
    )
  }
}

/**
 * Protocol timing envelope (author guidance, 2026-07-04) — the authoritative
 * worst-case durations of OPP propagation classes at the 60s minimum epoch.
 * Epochs are depot-paced: a chain advances only once it is due (it has traffic,
 * its minimum duration has passed since its epoch start and its traffic wait,
 * at most that minimum, since that traffic), so every epoch-counted budget
 * counts from a traffic injection, never from a cadence: from traffic, a chain
 * is due within one minimum. An advance can land ~15–30s after its chain is due
 * while a scheduled batch operator has yet to deliver or crank (operators crank
 * on ~15s internal loops);
 * collateral deposit + depot verification takes ~4–6 minutes; a single-hop
 * wait (act on an outpost, verify on the depot — or the reverse) commonly
 * reaches 5–7 minutes; a full outpost → depot → outpost path doubles that to
 * 10–14 minutes. Every flow's protocol-wait budget derives from this namespace
 * and pins the TOP of its class: polls return the moment the condition holds,
 * so a generous ceiling adds no wall clock to a healthy run, while an
 * undershot one fails healthy runs at the envelope's tail. There is NO
 * concurrency-derived scaling — concurrency reduces total wall clock, it does
 * not define protocol latency.
 *
 * TOPOLOGY is a different thing and IS a legitimate input: the finalizer-set
 * size genuinely determines how long one Savanna quorum round takes, because
 * every finalizer's vote has to propagate and aggregate. That is the protocol's
 * own latency, not a measure of parallel work — see
 * {@link ProtocolTiming.irreversibilityBudgetMs}, the only budget here that
 * takes a parameter.
 */
export namespace ProtocolTiming {
  /**
   * Max time one epoch of a chain kept due can run past its minimum duration (s).
   * Inside it accumulate, per epoch: the keep-due pump's latency from the advance
   * to its traffic (`EpochAdvanceSteps.keepChainsDue` runs on each poll of the
   * wait: its poll interval, at most 2 s, plus one tick of reads and
   * irreversible pushes, up to ~8 s on a loaded host), the elected relay's
   * `chkcons` poll once the chain is due (minimum / 24, capped at 15 s: 2.5 s at
   * 60 s) and the block that carries it, and any decision lag (none while an
   * epoch's round trip decides it inside its minimum, which it does by seconds).
   * At a 60 s minimum that is at most ~13 s of the 30 s, so a kept-due cycle runs
   * ≤ 73 s against the 90 s an N-epoch bound counts. Over a window W the
   * lower bound `floor(W / (minimum + 30))` then trails the worst real count by
   * `W × (1/73 − 1/90)` epochs, ≥ 2 only from W ≈ 770 s: the windows that assert
   * that bound are sized to it (per-chain-epochs' `PacingWindowSec`,
   * economic-clock's `ClockObservationEpochs`). At a 360 s minimum the relay poll
   * alone is 15 s, leaving ~5 s per epoch; no flow counts such a chain's advances.
   * Raising it lowers every kept-due lower bound and lengthens every N-epoch
   * budget; lowering it under ~13 s fails healthy kept-due chains.
   */
  export const EpochExtensionMaxSec = 30

  /**
   * Irreversibility floor (ms) — the budget on a single-finalizer cluster.
   *
   * Sized so dev/flow topologies keep essentially the previous flat 60s
   * behaviour: every `flow-*` bootstrap runs a handful of finalizers, so this
   * floor plus a few increments lands within seconds of the old value.
   */
  export const IrreversibilityBaseMs = 60_000

  /**
   * Per-finalizer increment on the irreversibility budget (ms).
   *
   * TOPOLOGY-derived, not concurrency-derived — the distinction is why this is
   * permitted where the namespace note bans scaling. Savanna finalizes on a
   * quorum certificate: every finalizer's vote must propagate and aggregate, so
   * one finalization round's wall clock genuinely grows with the SIZE OF THE
   * FINALIZER SET. That is a property of the protocol, not of how much work the
   * harness runs in parallel.
   *
   * Calibrated against a measured step: on 2026-08-04 a 21-finalizer cluster
   * took **49.4 s** to reach irreversibility on `create-roa` — the step right
   * before `create-acct` blew the flat 60 s budget and killed the run. 21
   * finalizers here yields 186 s, ~3.7x the observed latency, the margin an
   * envelope-top budget wants. Polls return the moment LIB passes the block, so
   * the ceiling costs a healthy run nothing.
   */
  export const IrreversibilityPerFinalizerMs = 6_000

  /**
   * The irreversibility budget for a cluster with `finalizerCount` finalizers.
   *
   * @param finalizerCount - Finalizers in the genesis policy (the producer
   *   nodes — `ConsensusSteps` builds the policy from exactly that set).
   * @returns Wall-clock budget for one transaction to reach LIB (ms).
   */
  export function irreversibilityBudgetMs(finalizerCount: number): number {
    return (
      IrreversibilityBaseMs +
      Math.max(finalizerCount, 1) * IrreversibilityPerFinalizerMs
    )
  }

  /** Collateral deposit + depot verification (ms) — 6-minute envelope top. */
  export const CollateralVerifyBudgetMs = 360_000

  /** Single hop — act on an outpost, verify on the depot, or the reverse
   *  (ms) — 7-minute envelope top. */
  export const SingleHopBudgetMs = 420_000

  /** Double hop — outpost → depot → outpost (ms) — 14-minute envelope top. */
  export const DoubleHopBudgetMs = 840_000

  /**
   * One outpost WRITE step's ceiling (ms): a local anvil / test-validator
   * transaction and its confirmation. A loaded-host local-operation ceiling,
   * not a protocol hop — the depot-side effect of that write is a
   * {@link CollateralVerifyBudgetMs} / {@link SingleHopBudgetMs} wait.
   */
  export const OutpostWriteBudgetMs = 60_000

  /**
   * The challenge window every syndication FLOW pins for every `sysio.synd` pair (s): a
   * fixed span, not a count of the pair's chain's epochs (one epoch at the 60 s the flows
   * pin, two at the 30 s Solana default). A flow that bonds an envelope waits this
   * long after the request is fully bonded before `sysio.bond::approve` succeeds, and a
   * challenge must land within it. The contract refuses 0. A deployed cluster runs at
   * `ClusterConfigProvider.DefaultSyndicationChallengeWindowSec` instead; every flow
   * pins this value in its `Scenario.defaults`, the way it pins `epochDurationSec`.
   */
  export const SyndicationChallengeWindowSec = 60

  /**
   * Ceiling margin a verify step carries ABOVE its inner poll deadline (ms),
   * so the step's own timeout never races the poll it wraps (finality waits +
   * the final post-poll reads fit inside the margin). Shared by every flow
   * that pairs a `pollUntil` deadline with an enclosing step timeout.
   */
  export const PollDeadlineBufferMs = 30_000

  /**
   * Epoch-advance liveness budget as a count of effective-epoch windows,
   * counted from the traffic the wait injects (the `EpochAdvanceSteps` keep-due
   * pump). At a 60s minimum this is 3 × (60 + 30)s = 270s — ≥
   * {@link OppCirculationRestartMs}. A healthy cluster still passes in ~1 epoch
   * (the poll returns the moment the index moves), so the larger ceiling adds no
   * wall clock to a healthy run — it only keeps a slow restart from failing a
   * live cluster.
   *
   * ONE envelope, every epoch-advance wait ({@link epochAdvanceBudgetMs}):
   * `EpochAdvanceSteps` sizes the bootstrap's per-chain gate (its genesis epoch
   * decided) by each chain's minimum and an every-chain wait
   * (`ClusterManager.run`'s post-relaunch liveness check, a flow's advance past
   * a snapshot) by the slowest chain's.
   */
  export const EpochVerifyEpochCount = 3

  /**
   * Wall clock a newly started or *resumed* cluster can need to (re)start OPP
   * circulation before a chain given traffic advances its `current_epoch_index`
   * (ms): about four minutes, whatever the chain's minimum duration — the start
   * is daemon and delivery latency, not epochs. The floor of every
   * epoch-advance budget, so a chain whose {@link EpochVerifyEpochCount}
   * effective epochs are shorter (the 30 s Solana default: 3 × 60 s = 180 s) is
   * not failed by its first close.
   */
  export const OppCirculationRestartMs = 240_000

  /**
   * The budget of a wait on one clock's consensus epoch advancing (ms):
   * {@link EpochVerifyEpochCount} effective epochs of its duration, counted from
   * the chain's traffic, never less than {@link OppCirculationRestartMs}.
   *
   * @param epochDurationSec - The awaited chain's minimum consensus epoch
   *   duration (s) — for a wait on every chain, the slowest chain's.
   * @returns The budget (ms).
   */
  export function epochAdvanceBudgetMs(epochDurationSec: number): number {
    return Math.max(
      effectiveEpochsMs(epochDurationSec, EpochVerifyEpochCount),
      OppCirculationRestartMs
    )
  }

  /** Poll gap for the epoch-advance liveness verify (ms). */
  export const EpochVerifyPollIntervalMs = 1_000

  /** Seconds → milliseconds, the conversion every epoch-derived budget applies. */
  export const MsPerSecond = 1_000

  /** Block interval (ms) — the chain's `block_interval_ms`: one slot every half second. */
  export const BlockIntervalMs = 500

  /**
   * Blocks one producer holds before the round-robin rotates — the chain's
   * `producer_repetitions`.
   */
  export const ProducerRepetitions = 12

  /**
   * Least time between two ranked-schedule rebuilds (ms): `onblock` proposes a
   * new schedule at most once per 120 block slots, so a change that makes a
   * producer schedulable (or not) waits up to this long before a rebuild can
   * publish it, and the pending schedule then needs its proposing block final.
   * Every deadline on "the schedule picks it up / drops it" carries this term
   * on top of the rotations it budgets.
   */
  export const ScheduleRebuildIntervalMs = 60_000

  /**
   * Wall clock one full rotation of `scheduleSize` producers takes (ms): every
   * scheduled producer holds {@link ProducerRepetitions} slots of
   * {@link BlockIntervalMs} each. TOPOLOGY-derived like
   * {@link irreversibilityBudgetMs}: a producer's slot comes round once per
   * rotation, so a missed-round budget is a multiple of this rather than a
   * guessed constant.
   *
   * @param scheduleSize - Producers in the active schedule.
   * @returns One rotation in ms.
   */
  export function producerRotationMs(scheduleSize: number): number {
    return scheduleSize * ProducerRepetitions * BlockIntervalMs
  }

  /**
   * Effective per-epoch duration for N-epoch deadlines (s): the minimum
   * duration plus the maximum delivery extension — the longest one advance of a
   * depot-paced chain takes from the traffic that makes it due — so an N-epoch
   * budget survives N consecutively-extended epochs of a chain kept due. An
   * idle chain takes no epochs at all; a wait that needs one gives it traffic.
   *
   * @param epochDurationSec - The clock's (minimum) epoch duration (s).
   * @returns The extension-inclusive per-epoch duration (s).
   */
  export function effectiveEpochSec(epochDurationSec: number): number {
    return epochDurationSec + EpochExtensionMaxSec
  }

  /**
   * A wait of `epochs` effective epochs of one clock (ms) — an outpost chain's consensus epoch
   * (counted from the traffic that keeps it due) or the economic epoch: {@link effectiveEpochSec}
   * of its duration, per epoch. THE form of every N-epoch deadline.
   *
   * @param epochDurationSec - The clock's epoch duration (s).
   * @param epochs - The epochs waited.
   * @returns The wait (ms).
   */
  export function effectiveEpochsMs(epochDurationSec: number, epochs: number): number {
    return effectiveEpochSec(epochDurationSec) * epochs * MsPerSecond
  }

  /**
   * The options of a Step that wraps a poll of `pollMs` (ms): a `timeoutMs` of the poll's own
   * deadline plus {@link PollDeadlineBufferMs}, so the Step's ceiling never races the poll.
   *
   * @param pollMs - The poll's deadline (ms).
   * @returns The Step options.
   */
  export function pollStepOptions(pollMs: number): ClusterBuildStepOptions {
    return { timeoutMs: pollMs + PollDeadlineBufferMs }
  }

  /**
   * The longest outpost chain consensus epoch duration of a cluster (s) — the duration a
   * budget waiting on EVERY chain's epoch (the relaunch's epoch-advance gate, a withdrawal
   * waiting on each chain its operator serves) is sized by.
   *
   * @param durations - Each outpost chain's consensus epoch duration (s) — a config's
   *   `outpostEpochDurationSec`.
   * @returns The slowest chain's duration (s).
   */
  export function slowestOutpostEpochSec(durations: OutpostEpochDurations): number {
    return Math.max(...OutpostChainCodenames.map(chain => durations[chain]))
  }

  /**
   * Effective duration of the slower clock, for N-epoch deadlines that wait on both (s): a
   * collateral withdrawal matures only once its economic wait AND its consensus guard have
   * passed. Consensus never extends an economic epoch, but its tick lands up to a crank poll
   * after the boundary, which the same extension margin covers.
   *
   * @param epochDurationSec - The cluster's consensus epoch duration (s).
   * @param economicEpochDurationSec - The cluster's economic epoch duration (s).
   * @returns The extension-inclusive duration of the slower clock (s).
   */
  export function effectiveSlowerEpochSec(
    epochDurationSec: number,
    economicEpochDurationSec: number
  ): number {
    return effectiveEpochSec(Math.max(epochDurationSec, economicEpochDurationSec))
  }
}
