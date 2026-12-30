# @wireio/cluster-tool

Core library and CLI for creating, running, and tearing down multi-chain WIRE
test clusters. Ships the `wire-cluster-tool` binary, the declarative
orchestration engine (`ClusterBuildPhaseGroup` → `ClusterBuildPhase` →
`ClusterBuildStep` → `Report`) shared by the CLI and every `flow-*`, process
managers for every cluster component, and typed clients for WIRE / Ethereum /
Solana.

- **Binary:** `wire-cluster-tool` (alias `wtc`)
- **Stack:** Node ≥22, `child_process.spawn` + `tree-kill` (no pm2), `ethers`,
  `@solana/web3.js`, `@coral-xyz/anchor`
- **Persisted shapes** are zod schema-first (`@wireio/cluster-tool-shared`) —
  every serialize/deserialize goes through the generic `SchemaCodec`.
- **Companion UI:** `@wireio/debugging-client-tool-tui` — non-destructive live
  debugger, see ["Debugging a running cluster"](#debugging-a-running-cluster).

---

## Overview

A "cluster" is an on-disk directory plus the long-running processes that operate
on it. `wire-cluster-tool` owns the full lifecycle:

| Command | What it does |
|---|---|
| `create` | Resolve config, build the directory layout, generate keys + genesis + node configs, bootstrap every chain (WIRE system contracts, OPP contracts on anvil, `opp-outpost` on solana), persist `cluster-config.json` / `cluster-state.json` / `cluster-keys.json` / `wire-opreg-bootstrap.json`, then exit. |
| `run` | Rehydrate keys from `cluster-keys.json`, RE-DERIVE topology from the config (never a stored launch command), relaunch `kiod` + every node, gate on liveness, block until Ctrl+C. |
| `destroy` | Stop every process and remove the cluster directory. **Published SSM keys are NEVER deleted** — they are logged and retained (see below). |
| `package` | Archive each node's full config tree (+ `genesis.json`) into `<cluster>/packages/<node>.<ext>` — the multihost hand-off artifact (post-`create`). |
| `create-external-config` | Clone a created, stopped local cluster into a deployable external directory with a different `BindConfig` merged in + emit its self-described `external-cluster-config.json`. |
| `create-api-node` | Render a STANDALONE (non-cluster) WIRE API node's `config.ini` + `start.sh` into `--output-path`. A command with no cluster behind it: no `ClusterConfig`, no process, no chain, no Report. |
| `create-batch-operator-keys` | Pre-create the batch operators' signing keys in a cluster's AWS custody store (K1, EM and ED each in KMS when the `kms` block names the curve — all three by default — SSM otherwise) from the SAME two documents `create` reads, and print their PUBLIC listing — the addresses a launch pre-funds before the cluster exists. Cluster-less like `create-api-node`. |
| `fund-batch-operators` | Fund the pre-created batch operators on BOTH deployed outposts: adopt their EM and ED keys (adopt-only — a missing key fails), skip an operator that already holds staked liq on an outpost, resume a half-finished leg, and stake exactly the configured amount (`batchOperatorUnderwriting.stake`) so the launch snapshot carries their positions; print the receipts and the skips. Cluster-less like `create-batch-operator-keys`. |

The cluster directory is the **single source of truth**: executable paths,
ports, key material, node layout, deployed contract addresses. `run` never
re-resolves ports or re-derives keys from scratch — it replays the persisted
config and re-derives the node topology deterministically via
`NodeConfig.plan(config)`, the exact call `create`'s steps make.

### What gets spawned

- `kiod` — WIRE wallet daemon.
- One `nodeop` per bios / producer / batch-operator / API node.
- `anvil` — the local Ethereum outpost (omitted in external-outpost mode).
- `solana-test-validator` — the local Solana outpost (omitted in
  external-outpost mode; each cluster gets a disjoint `--dynamic-port-range`).
- An **embedded debugging HTTP server** (JSON-RPC 2.0) that persists OPP
  envelopes under `<cluster-path>/data/opp-debugging/`. In-process — no binary.

Every spawned process writes a pid file and its stdout/stderr into the cluster's
`logs/` + per-node dirs — the layout the TUI consumes.

---

## Install & Build

From the repo root:

```bash
pnpm install
pnpm --filter @wireio/cluster-tool build
```

The `wire-cluster-tool` bin is linked into `node_modules/.bin/`. Invoke via
`pnpm exec wire-cluster-tool …` or `pnpm wire-cluster-tool …`.

---

## CLI reference

The command comes FIRST; every option follows it
(`wire-cluster-tool <command> --flag …`). `create` exposes every
`ClusterBuildOptions` leaf as a `--kebab-path` flag via the SAME
`applyClusterBuildOptionsArgs` surface every flow uses; `WIRE_*` env vars seed
the path flags.

### `create`

| Flag | Alias | Default | Notes |
|---|---|---|---|
| `--cluster-path` | `-d` | **required** | cluster data directory + `cluster-config.json` |
| `--build-path` | | **required** | `wire-sysio` build dir (with `bin/nodeop`) |
| `--ethereum-path` | | **required** | `wire-ethereum` repo (anvil + outpost deploy) |
| `--solana-path` | | **required** | `wire-solana` repo (`solana-test-validator` + the Anchor programs; the OPP outpost lives in `liqsol_core`) |
| `--force` | | `false` | replace an existing cluster directory. `create` REQUIRES this when `--cluster-path` already exists — it fails fast otherwise rather than overlaying a new cluster onto the old one's chain state. Refuses while the existing cluster's daemons are still live. |
| `--node-count` | `-n` | `1` | producer node **processes** |
| `--producer-count` | `-p` | `1` | producer **accounts** registered on-chain |
| `--batch-operator-count` | `-b` | `3` | batch operators |
| `--underwriter-count` | `-u` | `0` | compatibility option; swap-underwriter daemons have been removed, so any nonzero value is rejected |
| `--epoch-duration-sec` | | each chain's own | minimum consensus epoch duration of every outpost chain without its own `--outpost-epoch-duration-sec-<chain>` (10 is the depot floor); also the economic default. Every flow pins it |
| `--outpost-epoch-duration-sec-ethereum` / `--outpost-epoch-duration-sec-solana` | | `--epoch-duration-sec`, else `60` / `30` | one outpost chain's own minimum consensus epoch duration (its `sysio.epoch::setconfig`): a depot-paced chain advances only once it has traffic and this minimum has passed |
| `--economic-epoch-duration-sec` | | `--epoch-duration-sec` (at least `60`), else `300` | the economic clock's epoch duration (`sysio.epoch::seteconomy`) |
| `--warmup-epochs` / `--cooldown-epochs` | | `1` / `1` | operator WARMUP → ACTIVE / COOLDOWN → deregister windows |
| `--terminate-max-consecutive-misses` / `--terminate-max-percent-misses24h` / `--terminate-minimum-percent-samples` / `--terminate-window-ms` | | — | termination tuning |
| `--bind-all` | | `false` | bind every daemon to `0.0.0.0` instead of loopback |
| `--enable-mock-liq-pools` | | `false`; forced on by a local `create` | seed the 2 mock shadow-liq yield pools (LIQETH, LIQSOL) on `sysio.swap` during epoch zero and fund outpost custody to back all outstanding shadow |
| `--mock-liq-pool-seed-file` | | omitted | JSON file with [local mock pool amounts](#local-mock-pool-amounts) for both pairs |
| `--enable-mock-syndication-import` | | `false`; forced on by a local `create` | import the mock bonder's LIQSOL and LIQETH syndication positions during epoch zero, seal the import, and back all mock shadow in outpost custody |
| `--enable-batch-operator-underwriting` | | `false`; forced on by a local `create` | run the underwriter role on every batch operator and grant bond-row RAM. Default caps: `10.000000000 LIQSOL` and `10.000000000 LIQETH`. Requires liquid shadow inventory; the flag alone does not fund it. With `--enable-mock-syndication-import`, import 100 of each shadow per funded operator using its linked ED/EM keys and back the full minted supply on both outposts before the first epoch. `batchOperatorUnderwriting` configures funded count and caps — and, for a pre-funded launch, the flag-less `stake` / `reserve` lists (`TokenAmount[]`, one per outpost native token `ETH` / `SOL`, in depot units at 9 decimals) that `fund-batch-operators` stakes and requires each operator to keep; both default (1 ETH + 10 SOL staked; 0.05 ETH + 0.1 SOL kept) and a set list must name each native token exactly once. See [underwriting operations](../../docs/syndication-underwriting-operations.md). |
| `--api-count` | | `0` | API nodes — non-producing nodeops meshed with bios + producers, serving `/v1/chain/*` and the query engine's `POST /v1/query/execute`; never `producer_api_plugin` |
| `--query-engine-read-mode` | | nodeop's own (`head`) | read mode of the API nodes' query engine (`head` or `irreversible`); renders `read-mode` only when set |
| `--query-engine-timeout-ms` | | `30000` | `query-timeout-ms` of the API nodes' query engine — the request deadline, queue time included, which a client `timeout_ms` may only lower; always rendered into the API nodes' config.ini |
| `--query-engine-<limit>` | | plugin default | one per other `query-*` limit (`worker-threads`, `max-in-flight`, `max-query-bytes`, `max-capture-ms`, `max-abi-bytes`, `max-scan-rows`, `max-raw-bytes`, `max-memory-bytes`, `max-groups`, `max-result-rows`, `max-response-bytes`), rendered as `query-<limit>` into the API nodes' config.ini only when set; passing any of the thirteen `--query-engine-*` flags requires `--api-count` ≥ 1 |
| `--ethereum-read-block-tag` | | nodeop's own (`latest`) | block tag every operator daemon's Ethereum client reads what the outpost emitted at (`finalized`, `safe` or `latest`); renders `--outpost-ethereum-read-block-tag` only when set |
| `--ethereum-read-confirmations` | | nodeop's own (`12`) | with `latest`: how many blocks deep the read is, the head counting as one; renders `--outpost-ethereum-read-confirmations` only when set; a whole number from 1 to 4294967295 (nodeop parses a `uint32`); refused beside another tag, when the config resolves and when it loads |
| `--ethereum-read-max-finality-lag-sec` | | nodeop's own (`1152`) | with `latest`: seconds the finalized block may trail the head before reads fall back to it; renders `--outpost-ethereum-read-max-finality-lag-sec` only when set; a whole number from 1 to 4294967295 (nodeop parses a `uint32`); refused beside another tag, when the config resolves and when it loads |
| `--bind-*` | | auto | per-daemon address/port pins (`--bind-anvil-port`, …); unpinned ports are auto-assigned collision-free |
| `--bind-config <file>` | | — | a `BindConfig` JSON: complete → verbatim (no probing), partial → merged over resolved defaults (CLI > file > defaults) |
| `--external-outpost-config <file>` | | — | bootstrap the depot against already-deployed REMOTE ETH+SOL outposts, from their trusted deployed addresses + public keys — never contacting them |
| `--judge-public-key <key>` | | with `signatureProvider.kms`: a K1 key adopted or created in KMS (alias `{account}` segment `bond-judge`), signed only by `signatureProvider.kms.judgeSignerArn` and administered only by `delegateKeyAdminArn`; otherwise the cluster's initial key | the public key on `bond.judge`'s `owner` and `active`, whose holder rules `sysio.bond` requests; required with `--external-outpost-config` without KMS, and with KMS its signer and admin ARNs are; `--external-outpost-config` refuses the development key |
| `--panic-public-key <key>` | | with `signatureProvider.kms`: a K1 key adopted or created in KMS (alias `{account}` segment `andon-panic`), signed only by `signatureProvider.kms.panicSignerArn` and administered only by `delegateKeyAdminArn`; otherwise the cluster's initial key | the public key on `andon.panic`'s `owner` and `active`, whose holder pulls and clears the depot emergency stop; required with `--external-outpost-config` without KMS, and with KMS its signer and admin ARNs are; `--external-outpost-config` refuses the development key |
| `--ethereum-bootstrap-json-file <file>` | | — | the frozen Ethereum outpost's pre-launch export (opp-snapshot `EthereumGenesisSnapshot`): import its staked liqETH, WIRE claims and LIQETH yield pool during epoch zero. See "Launch-data import" below |
| `--solana-bootstrap-json-file <file>` | | — | the Solana outpost's genesis export (`SolanaGenesisSnapshot`): import its staked liqSOL, WIRE claims and LIQSOL yield pool during epoch zero |
| `--cluster-build-options-file <file>` | | — | a whole `ClusterBuildOptions` JSON document (every option leaf + the collateral arrays + `signatureProvider.ssm`). Precedence: explicit flags > this file > `WIRE_*` env > defaults. Unknown keys / wrong types are hard errors naming the path; it may NOT carry `awsClusterNodeConfig`. A `queryEngine.*` or `ethereumRead.*` member is left unset by OMITTING it from the document; the loader rejects `null` for any scalar leaf |
| `--aws-cluster-node-config <file>` | | — | an `AWSClusterNodeConfig` JSON file (AWS account + every region secrets replicate to, plus its `ssm` and optional `kms` settings) |
| `--signature-provider-type` | | `KEY` | `KEY` (inline) / `SSM` / `KIOD` — the cluster-wide custody of every generated key. `KMS` is never a cluster type: through `--signature-provider-kms` it custodies, in an SSM cluster, the Ethereum EM and Solana ED outpost keys of EVERY provisioned identity (batch operators, underwriters, collateral-backed producers) and the WIRE account K1 of the batch operators only |
| `--signature-provider-ssm '<json>'\|<file>` | | — | SSM secret-id pattern (required for `SSM`); beats the options file's `signatureProvider.ssm`, which beats `--aws-cluster-node-config`'s own `ssm` |
| `--signature-provider-kms '<json>'\|<file>` | | — | AWS KMS custody of the K1, EM and ED keys (`{"awsKeyAliasPattern":"alias/wire/{cluster}/{account}/{keyType}","awsRegion":"us-east-1","keyTypes":["K1","EM","ED"]}`, SSM clusters only): the Ethereum key (secp256k1, `ECC_SECG_P256K1`) and Solana key (Ed25519, `ECC_NIST_EDWARDS25519`) of EVERY identity the bootstrap provisions through `KeySteps.adoptOrCreateSignatureProviderKey` — batch operators, underwriters and collateral-backed producers alike — and each batch operator's WIRE account key (secp256k1, `ECC_SECG_P256K1`) is created inside KMS under the rendered alias (a handle's dots become dashes: `alias/wire/dev/batchop-a/K1`, `…/EM`, `…/ED`) as a multi-Region PRIMARY (AWS `MultiRegion: true`, key id `mrk-…`: replicating it into another region — `ReplicateKey` plus an alias in that region — is a separate later step the harness never performs, and a replica carries the identical public key, so the WIRE account key, the EM address and the ED key never change; a key created single-Region can never be converted, and adopting one logs a warning naming it) and never leaves it — the daemon spec renders `KMS:<region>:<alias>` for each (the K1's reads `wire-<pub>,wire,wire,<pub>,KMS:<region>:<alias>`; nodeop loads `signature_provider_kms_plugin`, which signs a WIRE K1 with `ECDSA_SHA_256` as `MessageType=DIGEST` over the 32-byte signing digest, normalises low-S and recovers the id against the pinned key), and the harness signs the operator's own depot writes (`sysio.authex::createlink`) through sdk-core with a KMS `SignerProvider` registered with `WireClient.addSigner` — kiod never holds the key — as it signs its authex link proofs, its Ethereum transactions (through `KMSClientProvider.createSigner`, the harness's own ethers `AbstractSigner` over the same cached per-region client) and its Solana staking through KMS; the cluster OIDC role signs through `provision-aws-oidc.sh`'s `KmsUseKey` grant, only through an alias under `alias/wire/<account>/` named in the request, on a multi-Region `SIGN_VERIFY` key of either spec. `keyTypes` names the custodied curves (default all three). `judgeSignerArn` / `panicSignerArn` name the IAM role or user that alone may sign with the `bond.judge` / `andon.panic` key, and `delegateKeyAdminArn` the one that alone administers both, a role in the keys' own account (see `--judge-public-key`). K1 custody covers the batch operators' WIRE account keys only — producer and node K1 keys stay in SSM, since `producer_plugin` needs its block-signing key locally; set `["EM","ED"]` to keep the K1 in SSM for a nodeop without wire-sysio #768's K1 KMS signing, `["EM"]` to keep the ED keys there too for one without Ed25519 KMS signing (which also needs aws-sdk-cpp 1.11.686 or later). The pattern must carry `{account}` and `{keyType}`. Same precedence as the SSM flag; `awsRegion` must be one of the node config's `regions` |
| `--signature-provider-batch-operator-key-policy` | | `adoptOrCreate` | how the bootstrap obtains the batch operators' keys: `adoptOrCreate` adopts the custody store's key (SSM parameter / KMS alias / an identity the context already holds) else generates one; `adoptOnly` FAILS the bootstrap when a batch operator's key is not pre-created — the policy of a pre-funded launch (`create-batch-operator-keys` first, fund the listed addresses, export the outposts, then `create`). Every other identity always adopts-or-creates |
| `--logging-levels-console` / `--logging-levels-file` | | `info` / `debug` | per-sink levels for the HARNESS's own logger. `console` additionally sets the level of every **nodeop** logger (`net_plugin_impl`, `producer_plugin`, …): libfc filters at the logger, not the sink, so one level necessarily drives both of nodeop's sinks and the console is the binding one — it is the stream the harness captures. Raising it to `debug` on a large cluster produces GBs of nodeop output per minute; `--logging-levels-file` does NOT bound that, as it never touches nodeop's `logging.json`. |
| `--report-path` / `--report-basename` | | `<cluster>/reports`, `cluster-build` | Report output |

**Solana outpost launch state.** Against local outposts (no
`--external-outpost-config`), `create` takes the new `liqsol_core` outpost out of
pre-launch in the `SolanaOutpostLaunch` phase: `set_wire_state` Launching, then
PostLaunch, both signed by the deployer (the liqsol `global_config.admin`), then a
read-back that `GlobalState.wire_state` decodes to `{ postLaunch: {} }`. The phase
runs right after the `SolanaOutpost` deploy and before any operator daemon starts
the OPP exchange. PostLaunch is the only state in which the outpost queues
`SYNDICATE_LIQ`, reports `LIQ_YIELD` and pays `DESYNDICATE_LIQ`; each of those
also needs the liqSOL mint mapped to its depot token code on the outpost config
(`set_token_address`), which this phase does not write. An external outpost is
never flipped. Flows compose the same bootstrap without this phase: their outpost
starts PreLaunch and the scenario drives the transition itself.

**Automatic underwriting.** Against local outposts, `create` also forces on
`--enable-batch-operator-underwriting`, `--enable-mock-syndication-import` and
`--enable-mock-liq-pools`, whatever the command line or options file says. Every
batch operator runs the underwriter role, the funded operators receive their
epoch-zero LIQ credit, and the mock LIQ yield pools are seeded. The bootstrap backs
all of that shadow with custody on the outposts it deployed, and verifies the backing
before the first epoch. Ship the generated outpost state together with the depot: a
fresh outpost deployment holds none of that backing.

A local `create` therefore needs a nodeop built with the underwriter role. With
`--external-outpost-config`, nothing is forced on, and `create` refuses either mock
flag, because the harness cannot back shadow on outposts it did not deploy.
Batch-operator underwriting stays available there as an explicit flag. Flows set
these options in their scenario defaults instead.

#### Local mock pool amounts

By default each local mock pool starts with 10 shadow tokens and 10 WIRE.
To change the amounts, pass `--mock-liq-pool-seed-file pools.json` to local
`create`, or place the same object under `mockLiqPoolSeed` in the build options.
Choose one source. A flow must enable mock pools in its scenario. Tools rejects
an explicit seed with external outposts or a launch-data import.

```json
{
  "version": 1,
  "pools": [
    { "chainCode": "ETHEREUM", "initialChainAmount": "3000000000", "initialWireAmount": "13000000000" },
    { "chainCode": "SOLANA", "initialChainAmount": "75000000000", "initialWireAmount": "11000000000" }
  ]
}
```

If the positive shortfall between depot obligations and outpost custody
falls below 0.01 ETH or 0.5 SOL, the backer deposits the native minimum,
donates only the shortfall and keeps any surplus LIQ. Solana funding includes
the deposit fee rounded up to lamports plus a separate 1 SOL rent and
transaction allowance. This local bootstrap requires a uniform initial
pay-rate history and a safely representable faucet amount.

Supply each chain once. Both legs use positive integer strings in depot atoms
(nine decimals, no leading zeros, below `1000000000000000` per leg).
`initialChainAmount` is LIQETH or LIQSOL. Tools saves the amounts in
`cluster-config.json`, earmarks the sum of both WIRE legs from T5 and includes
all imported credits when checking outpost custody. The 5% fee, 500 bps depth
cap, 30-second horizon and 1,000-atom clip floor stay fixed.

#### Hub pricing fixture

For a fresh local cluster, add
`--mock-liq-pool-seed-file docs/fixtures/hub-pool-pricing-v1.json` to the
usual `create` arguments from this checkout's root. Omit the flag for the
rapid-yield defaults. This only changes initial depot reserves.

The [fixture](../../docs/fixtures/hub-pool-pricing-v1.json) freezes the Nextbox
reference prices observed on 30 December 2026 at 14:23:53 UTC. It assumes one
native token per LIQ for display. No price service is queried. The 5% fee and
yield settings stay at the defaults above.

| Pool | LIQ | WIRE | Frozen USD per native | Implied USD per WIRE |
|---|---:|---:|---:|---:|
| LIQETH | 25 | 66.543341600 | 1,591.5731090285228 | 597.946041918 |
| LIQSOL | 655.652128429 | 66.543341600 | 60.686644640417335 | 597.946041918 |

Only seeds with `hubPricing` have the test guards of at least $10,000 on each
shadow side and at most one basis point between implied WIRE prices. These
guards make a repeatable starting point for Hub tests. Neither sets a launch
price, promises an execution rate or adjusts native exit liquidity.

In the build report, `verify-hub-pool-pricing` checks registration, amounts,
fees and yield tuning on chain. Each pair's entry includes the fixture inputs
and SDK Core's yield-adjusted valuation. Check the separate
`MockShadowBackingEthereum` and `MockShadowBackingSolana` phases for measured
custody. A fresh snapshot is needed to reproduce the starting prices after trades.

#### Launch-data import

`--ethereum-bootstrap-json-file` and
`--solana-bootstrap-json-file` replay each outpost's frozen pre-launch export onto the
depot inside the epoch-0 window, in the `LcoImport` phase group right after
`SyndicationConfig`:

- each staker's principal → `sysio.synd::importsynd`, keyed by its pubkey (50 per push);
- each address's pretokens → `sysio.dclaim::importseed` at one pretoken per WIRE (500 per push);
- the protocol-owned liq (booked custody less every staked position; on Solana exactly the
  export's `initialChainAmount`, never the custody slack) → `sysio.liq::regliqpool`, its WIRE side
  `liq × native price ÷ highest tranche price`;
- then `sysio.dclaim` is funded with every claim, the claims and positions are reconciled
  against the plan (`parked` holds exactly the unlinked positions, and each account an
  authex link resolves to holds exactly its linked positions), both imports are sealed
  (`sysio.synd` only when no mock import follows), and the result is verified.

Each export is checked first: a Solana export must hash to its `allocationHash`, book exactly
its wallets' purchased liqSOL as `initialChainAmount` and derive its `backingAvailable`; an
Ethereum staker's pubkey must be its address's key; no export list may name an address twice;
every declared total must add up; and each pool must meet `sysio.swap`'s limits (seeds below
10^15, a clip cap of at most the fee). Against external outposts the Solana export must also come from the targeted
`programId`. The bootstrap is refused before anything runs when the claims, the T5 allotment
(the pools' WIRE included) and the node-owner commitments exceed the 1,000,000,000 WIRE supply.
Before the first import write, `verify-lco-funding` checks the funding account holds every
claim and `sysio` keeps its T5 allotment and node-owner commitments, and
`verify-lco-shadows-unminted` checks no imported shadow has supply yet; the emission config's
`t5_distributable` already excludes every seeded pool's WIRE.

The prices, pool tuning and claim funding account come from the flag-less `lcoImport`
member of a `--cluster-build-options-file` document (or a flow's scenario defaults):

```json
{
  "lcoImport": {
    "ethereum": { "nativePriceUsd": "400000000000", "highestTranchePriceUsd": "10000000",
                  "pool": { "fee": 30, "conversion_horizon_sec": 86400, "depth_cap_bps": 30, "clip_floor": "1000" } },
    "solana": { "nativePriceUsd": "20000000000" },
    "dclaimFundingAccount": "sysio"
  }
}
```

Prices are USD with 8 decimals, and a misspelled member is an error. Any value nobody sets
takes a named placeholder that the build logs and reports; `create` against external outposts
refuses every placeholder. The mock pool of an imported shadow is skipped (a shadow has one
pool), and against local outposts the imported shadow is backed in custody like mock shadow. The import's record,
every pool and position as a `BootstrapPlatformConfig`, is written to
`<cluster>/lco-import-bootstrap-platform-config.json`.

### `run` / `destroy`

Both take only `--cluster-path` (`-d`). `run` blocks until Ctrl+C (clean
shutdown); `destroy` stops every daemon and removes the directory.

**`destroy` NEVER deletes a published SSM key — full stop.** Under the `SSM`
provider it LOGS every parameter id it is deliberately retaining and leaves the
SecureStrings in place. They are the account's durable key identity: the next
`create` ADOPTS an existing parameter instead of reminting it, which is what
makes re-creating a cluster in the same account idempotent. A parameter with no
live cluster is therefore not an orphan. Removing one is an explicit,
out-of-band act — delete it yourself, in EVERY region it was replicated to (a
partial delete resurrects the old key via cross-region adoption). The CI role is
not granted `ssm:DeleteParameter` at all, so the workflow has no code path that
could remove a signing key even by accident.

### `package`

```bash
wire-cluster-tool -d <cluster-dir> package --package-type zip   # case-insensitive
```

One self-contained archive per node under `<cluster>/packages/<node>.zip` (the
node's full tree + the shared `genesis.json`). `--package-type` is required
(`zip` today; `ClusterPackageType` + its per-type backend is the extension
seam). Runs only on a successfully-`create`d, STOPPED cluster. Under the default
`KEY` provider a node's `config.ini` embeds its signing keys, so archives are
sensitive; `cluster-keys.json` is NEVER archived.

### `create-external-config`

```bash
wire-cluster-tool create-external-config \
  --local-cluster-path    /opt/wire/testnet-local \
  --external-cluster-path /opt/wire/testnet \
  --external-bind-config  ~/testnet-bind-config.json
```

Clones a created, STOPPED local cluster into a fresh deployable directory
(`--external-cluster-path` must be empty or non-existent) with the external
`BindConfig` merged in, and emits `external-cluster-config.json`. Five Report
stages: **Validate** (topology-compatible bind — cardinality, node mapping,
operator accounts, no duplicate ports, sane solana dynamic range; fails fast
before any write) → **Clone** (copy the tree, excluding `*.pid` / `logs/` /
`reports/`, preserving `cluster-keys.json`'s 0600) → **Rebind** (re-render every
config file from the merged, external-rooted model — never text-patched) →
**Emit** → **Verify** (scan for stale local ports + round-trip the emitted JSON).

### `create-api-node`

```bash
wire-cluster-tool create-api-node \
  --output-path         /opt/wire/api-node \
  --http-server-address 0.0.0.0:8888 \
  --p2p-peer-address    peer-a.example:9876 \
  --p2p-peer-address    peer-b.example:9876 \
  --genesis-json        /opt/wire/genesis.json
```

Renders a **standalone** (non-cluster) WIRE API node into `--output-path`:
`config.ini`, `start.sh` (mode `0755`), and — only when `--genesis-json` is
passed — a copy of the genesis, so the directory stays self-contained. Safe to
re-run: a second invocation re-renders both artifacts and keeps `start.sh`
executable. `--data-dir` is deliberately NOT pre-created (nodeop makes it on
first start), which is what leaves room to stage a snapshot there instead of
passing a genesis.

| Flag | Required | Default | Renders as |
|---|---|---|---|
| `--output-path` | **yes** | — | *(the destination directory, created if absent)* |
| `--http-server-address` | **yes** | — | `http-server-address` |
| `--p2p-peer-address` | | *(none)* | one `p2p-peer-address` line per value — repeat the flag |
| `--chain-state-db-size-mb` | | `1024` | `chain-state-db-size-mb` |
| `--transaction-finality-status-max-storage-size-gb` | | `10` | same key — supplying it ENABLES nodeop's finality-status tracker |
| `--enable-account-queries` | | `true` | `enable-account-queries` (negation is off — disable with `=false`) |
| `--http-max-in-flight-requests` | | `100` | `http-max-in-flight-requests` |
| `--http-threads` | | `4` | `http-threads` |
| `--vote-threads` | | `4` | `vote-threads` — without it a non-producing node neither processes nor relays finalizer votes |
| `--agent-name` | | `wire-api-node` | `agent-name` |
| `--genesis-json` | | *(none)* | copied to `<output>/genesis.json`, passed as `--genesis-json` in `start.sh` |
| `--query-engine-read-mode` | | nodeop's own (`head`) | `read-mode` (`head` or `irreversible`) — only when set |
| `--query-engine-timeout-ms` | | `30000` | `query-timeout-ms` — always |
| `--query-engine-<limit>` | | plugin default | `query-<limit>` — only when set; one flag per other limit: `worker-threads`, `max-in-flight`, `max-query-bytes`, `max-capture-ms`, `max-abi-bytes`, `max-scan-rows`, `max-raw-bytes`, `max-memory-bytes`, `max-groups`, `max-result-rows`, `max-response-bytes` |

Flag names follow **nodeop's own option names**, so the ini line and the flag
that produced it read the same — except the `--query-engine-*` flags, which are
the spellings shared with `create` and render as nodeop's `read-mode` /
`query-<limit>`. No flag carries a yargs `default:` — every default is applied
by `ApiNodeConfig.resolve` (one home). Each `--help` line interpolates the
constant it will apply — `--query-engine-timeout-ms` included — except on the
other twelve `--query-engine-*` flags, which apply none: their `--help` says
that omitting one leaves nodeop's (read mode) or the plugin's (limits) own
default in force.

Notes specific to this command:

- **Endpoints are used VERBATIM.** `--http-server-address` and every
  `--p2p-peer-address` name an arbitrary deployment host. Nothing is bound,
  probed, or claimed against the bind registry — that registry keeps concurrent
  clusters on *this* host from colliding, and this command starts no listener.
- **`net_plugin` is in the emitted plugin set** alongside `chain_api_plugin`,
  `trace_api_plugin` and `query_engine_plugin`: it owns `p2p-peer-address` AND
  `agent-name`, which would otherwise be accepted-and-ignored and the node would
  never sync.
- **`query_engine_plugin` settings render only when set — except the query
  deadline.** With no `--query-engine-*` flag the artifact carries
  `query-timeout-ms = 30000` (the plugin's own 1000 ms default would reject
  every client `timeout_ms` above it), no `read-mode` line (nodeop's default
  `head` applies) and no other `query-*` line; a set flag renders its line. A
  deployment overlay must not append a key the artifact already carries —
  `query-timeout-ms` always, `read-mode` when set — since nodeop refuses a key
  set twice; pass the flag instead. The artifact requires a nodeop built with
  the plugin.
- **`start.sh` capability-probes `--trace-no-abis` at run time.** Newer nodeop
  generations hard-fail `trace_api_plugin` init without it and older ones reject
  the unknown option, so the answer is computed on the host that RUNS the
  script — the same probe a cluster node's `start.sh` carries.
- **No Report.** Having no `ClusterConfig`, the command builds no
  `ClusterBuildContext`; a failed `ApiNodeConfig.resolve` assertion exits
  non-zero through yargs.

Full walkthrough: [`docs/create-api-node-guide.md`](../../docs/create-api-node-guide.md).

### `create-batch-operator-keys`

```bash
wire-cluster-tool create-batch-operator-keys \
  --cluster-build-options-file cluster-build-options.json \   # batchOperatorCount + signatureProvider
  --aws-cluster-node-config    aws-cluster-node-config.json \  # account, regions, ssm, optional kms
  [--signature-provider-ssm '<json>'|<file>] [--signature-provider-kms '<json>'|<file>] \
  [--batch-operator-count <n>] [--signature-provider-type SSM] > batch-operator-keys.json
```

Pre-creates the bootstrap batch operators' signing keys (`batchop.a` … per
`batchOperatorCount`) in the cluster's AWS custody store BEFORE the cluster
exists, so a launch can pre-fund them on the outposts: each operator's wire K1,
ethereum EM and solana ED key is adopted from (or created under) the KMS alias
the same pattern renders for `create` when the node config carries a `kms`
block naming the curve (`keyTypes`, all three by default) — otherwise from (or
created and published to) the SSM parameter the SSM pattern renders. An
existing key is adopted,
never replaced, so re-running is safe and the cluster's `batchOperatorKeyPolicy`
is not consulted (this command IS the pre-creation `adoptOnly` relies on). A
KMS key it creates is a multi-Region primary (`mrk-…` key id) that a later
`ReplicateKey` can copy into another region without changing its public key —
a step this command never performs; a single-Region key it adopts is warned
about, since it can never be replicated. A
`KEY` / `KIOD` provider is refused: there is no custody store to create into.

stdout carries ONLY the public listing, one row per operator per curve —
`{ label, keyType, publicKey, address? (EM), custody }` where `custody` is
`SSM:<secretId>` or `KMS:<region>:<alias>` — never key material; diagnostics go
to stderr. Whoever pre-funds the outposts uses the EM `address` and the ED
`publicKey`. Cluster-less like `create-api-node`: no `ClusterBuildContext`, no
Step, no Report; the custody writes go through the same primitives the
bootstrap's key Steps use (`KeySteps.adoptOrCreateSignatureProviderKey` /
`publishSignatureProviderKey`).

The pre-funded launch sequence: `create-batch-operator-keys` → send each listed
address its gas reserve + stake on each outpost → `fund-batch-operators` (below)
→ freeze the outposts' launch-data exports →
`create … --signature-provider-batch-operator-key-policy adoptOnly` with the
exports, whose bootstrap adopts exactly these keys, imports the positions and
verifies each operator holds its credit (`LcoImportOperatorCredit`).

### `fund-batch-operators`

```bash
wire-cluster-tool fund-batch-operators \
  --cluster-build-options-file cluster-build-options.json \   # batchOperatorCount, enableBatchOperatorUnderwriting, batchOperatorUnderwriting.{fundedOperatorCount,stake,reserve,gasDriftMarginBps}, signatureProvider
  --aws-cluster-node-config    aws-cluster-node-config.json \  # account, regions, ssm, optional kms
  --external-outpost-config    external-outpost-config.json \  # the deployed outposts: rpcUrls, addresses, program id, mints, asOf markers
  --ethereum-path <wire-ethereum> --solana-path <wire-solana> \ # the ABI / IDL artifacts (or WIRE_ETH_PATH / WIRE_SOLANA_PATH)
  [--signature-provider-ssm '<json>'|<file>] [--signature-provider-kms '<json>'|<file>] > funding-receipts.json
```

Funds the first `batchOperatorUnderwriting.fundedOperatorCount` bootstrap batch
operators (every operator by default — the underwriting operators, whose
pre-funded stake IS their underwriting inventory, so the document must enable
`enableBatchOperatorUnderwriting`) on BOTH deployed outposts. For each operator
it ADOPTS the two outpost keys `create-batch-operator-keys` pre-created — the
EM and the ED, the only keys that sign here; the WIRE K1 signs no funding write
and is never read — (adopt-ONLY: a missing key fails naming its id and is never
created), reads its position and its native balance on each outpost, and stakes
`stake`:

- **Ethereum, pre-launch** — one `Depositor.depositAndStake{value: stake}`
  signed by the operator's EM key (a KMS-custodied key signs remotely). The
  outpost is pre-launch while the address book records the `Depositor` and its
  `dDay()` is false; `dDay()` true, or no `Depositor` recorded, is
  **post-launch** — `DepositManager.deposit{value: stake}` → liqETH
  `approve(SyndicationPool, stake)` → `SyndicationPool.syndicate(stake,
  compressedPubkey)` (the pool must be recorded and unpaused, with
  `liqEthAddresses` present). An open refund window or a paused contract
  refuses.
- **Solana** — `sol_to_liqsol(stake)` then `synd(stake)` signed by
  the operator's ED key (a KMS-custodied key signs the serialized transaction
  message remotely through `keyPairUtils.solanaSigner`), in the account form
  of the outpost's launch state
  (`PreLaunch`: the per-user `outpost_account` + pretoken history;
  `PostLaunch`: the outbound buffer + config). `Launching` (the frozen snapshot
  window) and `Refund` are refused, as are a frozen or paused surface.

Every Ethereum write is estimated first and sent with a gas limit of the estimate
plus `batchOperatorUnderwriting.gasDriftMarginBps` basis points, rounded up
(`ceil(estimate × (10_000 + bps) / 10_000)`; default 2500, i.e. +25%,
wire-ethereum's funding crank default). `eth_estimateGas` finds a gas limit at
which the whole call, nested calls included, succeeds against the state it ran
on, so the margin covers that state or the block context changing between
estimation and inclusion.

Every precondition of every operator — the chain id behind the Ethereum
endpoint, the LIQSOL mint, both launch states, both per-transfer syndication
maxima, every position, every balance — is checked BEFORE the first
transaction, so a refusal writes nothing. The writes then run operator by
operator, Ethereum then Solana, one transaction per write, each awaited for its
receipt; the first write failure stops the run.

A re-run is safe. An operator that already holds staked liq on an outpost —
`Depositor` shares (staked pre-launch; past D-Day too), a `Syndicated` total on
the `SyndicationPool` (post-launch), a `PreLaunch` `outpost_account` stake or a
`PostLaunch` `synd` in its own transaction history (Solana) — is SKIPPED on
that outpost: a `skips` row, and it counts as funded. A leg that stopped
half-way resumes where it stopped: a liqETH / liqSOL balance that already
covers the stake skips the deposit, a pool allowance that already covers it
skips the approve. Every syndication is EXACTLY the configured stake — never
the whole balance — so a resumed leg can neither double the stake nor exceed
the per-transfer maximum. The native balance each leg requires follows:
`stake + reserve` while it still deposits, the reserve alone once it does not.

Post-launch, a position is HISTORY, and that history counts from the external
config's as-of markers — `ethereum.asOfBlock` and `solana.asOfSlot`, the
FINALIZED block / slot the document was generated at
(`eth_getBlockByNumber("finalized")` / `getSlot({ commitment: "finalized" })`):
a syndication from the marker on is this campaign's; one before it is not, and
does not count as "already funded". The Ethereum `Syndicated` scan runs from
`asOfBlock` to the latest block in bounded 2,000-block `getLogs` requests (a
hosted RPC provider answers those where it refuses an open-ended range); the
Solana scan pages the operator's signatures newest-first, 1,000 a page, until
it has seen one before `asOfSlot` or the wallet's whole history, and refuses —
rather than reading an unproven `0` — when the RPC's history starts after the
marker or the window runs past 50 pages. A post-launch outpost whose document
carries no marker is refused in the preflight, naming the field; pre-launch
funding ignores both. A document generated long before its campaign should have
its markers moved forward — a wide window is a long scan.

stdout carries ONLY the listing, `{ receipts, skips }`: one receipt per landed
transaction — `{ label, chain, action, transaction, amount }` (`action` one of
`depositAndStake | deposit | approve | syndicate | solToLiqsol | synd`;
`transaction` the hash / signature; `amount` in chain-native base units as a
decimal string) — and one skip per leg skipped for an existing position —
`{ label, chain, reason, amount }` (`reason` `existingPosition`; `amount` the
position in the units of the surface holding it: `Depositor` shares, liqETH
wei syndicated, liqSOL base units); diagnostics go to stderr. Exit `0` iff
every operator was funded on every outpost (a skipped leg counts as funded); a
write failure still prints what landed, then exits
`1`. Cluster-less like `create-batch-operator-keys`: no `ClusterBuildContext`,
no Step, no Report; the reads and builds go through the same tool primitives
the flow Steps use (`EthereumSyndicationTool`, `EthereumPreLaunchStakingTool`,
`SolanaLiqSyndicationTool`), addressed by the outpost targets the external
config composes. The external config MUST carry both `rpcUrl`s: a command with
no cluster has no bind config to fall back to — and, for each post-launch
outpost, its as-of marker.

---

## Usage examples

```bash
# Full three-chain cluster (WIRE + ETH + SOL), default topology:
wire-cluster-tool create -d /opt/wire/dev-full --force \
  --build-path    <wire-sysio>/build/release \
  --ethereum-path <wire-ethereum> \
  --solana-path   <wire-solana> \
  --epoch-duration-sec 60

# Start it (blocks until Ctrl+C):
wire-cluster-tool run -d /opt/wire/dev-full

# Package it, then tear it down:
wire-cluster-tool -d /opt/wire/dev-full package --package-type zip
wire-cluster-tool destroy -d /opt/wire/dev-full
```

SSM-keyed cluster, then export a deployable external config from it (single
cluster: `create` publishes keys to AWS SSM, `create-external-config` clones it):

```bash
# 1. Create — keys published to AWS SSM (needs AWS credentials at create time):
wire-cluster-tool create \
  --cluster-path  /opt/wire/testnet-local \
  --build-path    <wire-sysio>/build/release \
  --ethereum-path <wire-ethereum> \
  --solana-path   <wire-solana> \
  --signature-provider-type SSM \
  --signature-provider-ssm '{"awsSecretIdPattern":"/wire/{cluster}/{account}/{keyType}"}'
# ids render as e.g. /wire/test/batchop.a/K1
# ({cluster} = awsClusterNodeConfig.account); specs render a region-less SSM:<id>,
# and each key is published to EVERY awsClusterNodeConfig.regions entry.

# 2. Stop it, then clone into a deployable external directory (remote bind merged in):
wire-cluster-tool create-external-config \
  --local-cluster-path    /opt/wire/testnet-local \
  --external-cluster-path /opt/wire/testnet \
  --external-bind-config  ~/testnet-bind-config.json
# emitted external-cluster-config.json carries SSM providers (awsSecretId refs,
# reconstructed from the pattern) — NO plaintext keys.
```

External-outpost cluster (remote ETH+SOL): pass `--external-outpost-config`,
the outposts' trusted deployed addresses + public keys (no file references):

```bash
wire-cluster-tool create \
  --cluster-path            /opt/wire/testnet-depot \
  --build-path              <wire-sysio>/build/release \
  --ethereum-path           <wire-ethereum> \
  --solana-path             <wire-solana> \
  --external-outpost-config ~/external-outpost-config.json \
  --judge-public-key        <PUB_K1_…> \
  --panic-public-key        <PUB_K1_…>
```

Without KMS settings both delegate keys are required in this mode; a KMS cluster that names
none adopts or creates each in KMS and must name its signer (`judgeSignerArn` /
`panicSignerArn`) and their administrator (`delegateKeyAdminArn`). Neither may be the
development key.

`create` never contacts either outpost. It builds the operator daemons' ABI /
IDL files from the wire-ethereum / wire-solana builds with the config's
addresses and program id overlaid, starts each batch-operator node WITHOUT
`batch_operator_plugin` so it only syncs the depot chain, and gates success on
head-block advance, an outbound envelope queued for every registered outpost,
and every batch-operator node synced (not on epoch distribution — there is no
local outpost to answer). The batch-operator `start.sh` scripts carry
the full daemon args. A LOCAL cluster instead gates on every outpost chain's
genesis epoch being decided (`sysio.msgch::outpcons`), a full OPP round trip that
needs no traffic. See the repo
root README's "External outpost clusters" section for the file format.

---

## Debugging a running cluster

Once `wire-cluster-tool run` is live in one terminal, use the sibling
**`wire-debugging-client-tool-tui`** TUI in a second terminal to observe it. The
TUI reads the same on-disk layout — `cluster-config.json`, `cluster-state.json`,
per-process pid files + logs, and OPP envelopes under `data/opp-debugging/` — so
there is zero extra setup.

```bash
# Terminal 1: run the cluster
wire-cluster-tool run -d /opt/wire/dev-full
# Terminal 2: watch it live (defaults --cluster-path to cwd)
wire-debugging-client-tool-tui --cluster-path /opt/wire/dev-full
```

- **Process Monitor** — every pid-backed process with a liveness glyph, refreshed
  every 5 s; `Enter` opens that process's log.
- **Log Viewer** — virtual-scrolled reader with follow mode + rotation detection.
- **OPP Epoch Tracker** — live per-direction envelope counts for the most recent
  epochs (watches `data/opp-debugging/`).

See `packages/debugging-client-tool-tui/README.md` for the full keybinding
reference.

---

## Cluster directory layout

After `create`:

```
<cluster-path>/
├── cluster-config.json           # resolved config (paths, ports, binaries, signatureProvider, externalOutposts)
├── cluster-state.json            # node topology snapshot (re-derivable via NodeConfig.plan)
├── cluster-keys.json             # 0600 — producer node key sets + every operator account's keys
├── wire-opreg-bootstrap.json     # bootstrapped operator roster + initial batch-operator schedule (public data; docs/outpost/)
├── genesis.json                  # shared chain genesis
├── external-cluster-config.json  # ONLY in a create-external-config output dir
├── wallet/                       # kiod wallet
├── reports/                      # Report renders (csv / md / html)
├── logs/                         # cluster-wide aggregate log
├── packages/                     # per-node archives (after `package`)
└── data/
    ├── node_bios/  node_00/ …    # per-node dirs (config.ini, logging.json, blocks/, state/, *.pid)
    ├── anvil/                    # anvil state          (local ETH outpost only)
    ├── solana-ledger/            # validator ledger      (local SOL outpost only)
    ├── eth-abis/                 # address-embedded outpost ABIs
    ├── solana-idls/              # liqsol_core (opp-outpost) IDL
    ├── ethereum-deployments/     # outpost-addrs.json
    └── opp-debugging/            # OPP envelope .data / .metadata pairs
```

In external-outpost mode no local `anvil` / `solana-ledger` state is written
(`cluster-state.json` records them as `null`); `ethereum-deployments/` holds the
deploy records written from the `--external-outpost-config`, and `eth-abis/` /
`solana-idls/` are built from source over them.

---

## Programmatic usage

For flow tests and custom tooling the harness exports the orchestration engine,
the process/cluster managers, the chain clients, and the config providers:

```ts
import {
  ClusterBuildDefaults,   // registers the ~40-phase bootstrap
  ClusterManager,         // create / run / destroy / stop (namespace fns)
  ClusterConfigProvider,  // resolve options → validated ClusterConfig
  ClusterState,           // capture / save / load / rehydrate the snapshot + keys
  Steps                   // the declarative Steps palette (plan* factories)
} from "@wireio/cluster-tool"
import { WireClient } from "@wireio/cluster-tool/clients/wire"

// Build + run the default bootstrap, producing a Report:
const build = await ClusterBuildDefaults.create({
  clusterPath: "/opt/wire/dev",
  buildPath: "<wire-sysio>/build/release",
  ethereumPath: "<wire-ethereum>",
  solanaPath: "<wire-solana>"
})
const report = await build.build()   // one Report.StepResult per Step
```

`ClusterBuildDefaults.create(options, createOptions)` takes the caller's
composition choices as its second argument: `createContext` builds a flow's own
context, and `launchSolanaOutpost: true` (what the `create` command passes) adds
the `SolanaOutpostLaunch` phase described under [`create`](#create).
`enableAutomaticUnderwriting: true` (also passed by `create`) forces on the three
automatic-underwriting options against local outposts.

Persisted shapes + their validated codecs live in `@wireio/cluster-tool-shared`
(`ClusterConfig` / `BindConfig` / `ClusterState` / `SignatureProviderConfig` /
`ExternalOutpostConfig` / `ExternalClusterConfig`, each a `z.infer` of a zod
schema behind `SchemaCodec.create<T>(schema)`).

A flow is a `FlowScenario` composed onto the same engine via
`FlowCLI.create(<Name>Scenario).run()`. See the 15 `flow-*` packages —
`flow-batch-operator-slashing`, `flow-batch-operator-termination`,
`flow-emergency-stop`, `flow-emissions-soak`, `flow-governance-handoff`,
`flow-liq-syndication`, `flow-liq-yield`, `flow-node-owner-nft`,
`flow-operator-collateral-deposit`,
`flow-producer-registration`, `flow-syndication-challenge`,
`flow-syndication-plugin-underwriting`, `flow-syndication-plugin-underwriting-cap`,
`flow-syndication-rate-limit`,
`flow-syndication-underwriting` — for end-to-end examples.

---

## Development

```bash
pnpm --filter @wireio/cluster-tool compile:watch   # incremental type-check
pnpm --filter @wireio/cluster-tool test            # jest unit tests
pnpm --filter @wireio/cluster-tool format          # prettier
```

Any new or modified symbol ships with unit tests in the same commit (see the
repo `CLAUDE.md` / `STYLE.md`).

---

## Troubleshooting

- **`create` / `run` port conflicts** — ports are resolved collision-free via a
  cross-process registry; a stale daemon from a prior run can still hold one.
  Check `pgrep -a nodeop` and clean up, or `destroy` the old cluster.
- **`--signature-provider-type SSM` fails at create** — publishing writes to AWS
  SSM Parameter Store and needs valid AWS credentials in the environment; the
  logged error carries the parameter id + region (never the secret value).
  `destroy` does NOT delete the published keys — it logs and retains them.
- **`--bind-config` rejected** — the file failed validation: a complete
  `BindConfig` must match the cluster topology (one entry per node/role); a
  remote `anvil`/`solana` address requires `--external-outpost-config`. The error
  names the exact mismatch.
- **`package` / `create-external-config` refuse to run** — both require a
  successfully-`create`d, STOPPED cluster; stop every daemon first
  (`create-external-config` additionally requires an empty/non-existent
  `--external-cluster-path`).
- **outpost bootstrap can't find artifacts** — build `wire-ethereum`
  (Hardhat artifacts) and `wire-solana` (`anchor build` → `.so` + IDL) first.

---

## Related packages

- **`@wireio/cluster-tool-shared`** — zod schema-first persisted shapes + the
  `SchemaCodec` validation surface.
- **`@wireio/debugging-client-tool-tui`** — live debugging UI for a running cluster.
- **`@wireio/debugging-server`** — the embedded JSON-RPC server that persists OPP envelopes.
- **`@wireio/debugging-shared`** — shared OPP debugging types + storage paths.
- **`flow-*` (15 packages)** — end-to-end scenarios built on `FlowCLI` + this engine.
