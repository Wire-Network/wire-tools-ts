# Wire production bootstrap sequence

Canonical, ordered list of on-chain actions to bootstrap a Wire chain, with **every** value each action
passes specified inline. The cluster tooling (`wire-tools-ts`,
`packages/cluster-tool/src/orchestration/ClusterBuildDefaults.ts` + `packages/cluster-tool/src/Constants.ts`;
`cluster/ClusterManager.ts` wraps the build with the filesystem/process lifecycle) is the source of truth for
the concrete values shown here; this document is meant to be read **stand-alone** — no value requires opening
the code.

**What "the values" are.** The concrete numbers/strings below are the cluster tooling's *production-mirror
defaults*. They split into two kinds:
- **Structural / fixed** — core symbol, chain/token codes, ROA byte price, operator caps, authority shapes,
  the `setemitcfg` split ratios, the `setsnpcfg` quorum and cadence. Production keeps these.
- **Deployment-tunable / dev stand-in** — keys, the finalizer set, supplies, epoch duration, collateral
  amounts and lock windows, the external (ETH/SOL) chain ids, mock token contract addresses, syndication
  bucket sizes and challenge window, operator/producer counts. Production substitutes real keys, the real finalizer set, real external
  chain ids/addresses, and final economic policy. Each such value is flagged **(cluster; production: …)**.

## Conventions
- `account::action` — the contract account the action lives on. NOTE: `bios` and `system` both deploy to the
  **`sysio`** account itself (no separate `sysio.bios`/`sysio.system` account); `system` replaces `bios`.
- Auth in `[brackets]` — the `-p` authorization.
- **raw** = `sysio::setcode` + `sysio::setabi` (the `sysio`-account contracts `bios`/`system`, plus the bootstrap
  deploy of `sysio.roa`; `activateroa` pins `sysio.roa`'s RAM limit to its usage, so a later redeploy is **sys**).
- **sys** = `sysio.roa::setsyscode({account, vmtype:0, vmversion:0, code:<wasm hex>})` (inline
  `setcode`+`setpriv`+`giftram`) + `sysio.roa::setsysabi({account, abi:<packed abi_def hex>})` (inline
  `setabi`+`giftram`). Privileged + RAM gifted from the `sysio` pool; requires ROA active; cannot target
  `sysio` (giftram self-reference). `code` = raw wasm bytes (hex); `abi` = PACKED `abi_def` bytes;
  `vmtype = vmversion = 0`. Both actions are signed `[sysio@active]`.
- **slug(X)** — the `slug_name` codename for string `X`, packed into the `{ value: <uint64> }` shape the
  regenerated ABI emits. Chain/token codes are slug names.

## RAM model — no unlimited accounts
Every account's RAM is **finite** and **gifted from the `sysio` pool** as a conserving transfer (never minted):
- **`activateroa`** partitions the total RAM into node-owner reserves + the `sysio` pool + the `sysio.acct` seed,
  and sets finite limits on `sysio`, `sysio.roa`, `sysio.acct`. `sysio.roa` gets **no pool**: its limit is pinned
  to the RAM it already uses (its code, ABI and account rows), since its rows bill the issuing node owner or
  `sysio`. Total RAM = `total_sys.amount * bytes_per_unit` — the asset's **smallest units**, NOT the display
  value. The tier reserves are *fractions* of supply (per node: T1 4%, T2 0.15%, T3 0.003%; × the tier caps
  21 / 84 / 1000 ⇒ **99.6% of supply**), so only **0.4%** is left for everything else, at any scale. With the
  cluster defaults (`75496.0000 SYS` ⇒ amount `754,960,000`, `bytes_per_unit = 104`) total RAM ≈
  `754,960,000 * 104` ≈ **78.5 GB**: ~66 GB reserved across 21 T1 slots (~3.1 GB each, a tenth of which is carved
  into the `sysio` pool up front, leaving each T1 owner ~2.83 GB), ~9.9 GB T2, ~2.4 GB T3, and a ~314 MB leftover.
  The `sysio` pool is the whole leftover plus the T1 carve (~6.6 GB), less `sysio.roa`'s pinned usage and the
  1144-byte `sysio.acct` seed: ≈ 6.9 GB. So `total_sys` sets the **absolute** RAM budget — the split is
  ratiometric, but the bytes are real: the `sysio` pool must clear the bootstrap's fixed RAM costs (every
  contract's code/abi + each account's `newaccount_ram = 1144 B`), which is why the supply is tuned to this value,
  not arbitrary.
- **Account creation** (`system::native::newaccount`): `set_resource_limits(new, 0,0,0)` then
  `transfer_ram(sysio, new, newaccount_ram)` — the new account gets a finite limit funded from the pool. This
  requires `system` deployed AND ROA active, so all non-essential accounts are created **after** Stage 4.
- **Contract code/abi** (**sys** deploy → `giftram`): tops up the contract account's limit by exactly the
  code/abi bytes from the pool. `giftram` REJECTS a non-finite target (`"giftram target must have a finite
  RAM limit"`), so the account must already be finite.
- **System-contract table rows** — config/state/registration/log rows on the separate-account system
  contracts (`sysio.token` plus the OPP set, Stage 8) — are billed directly to `sysio` via a per-contract `ram_payer = "sysio"_n` (privileged-contract
  model). `setsyscode`'s `giftram` covers only code/abi, so a self-billed row would overflow the contract's
  exact limit; routing rows to the pool keeps each contract account finite at code/abi size. `bios`/`system`
  code lives on `sysio` and likewise consumes the pool directly.
- **`sysio.roa` rows** — a node owner pays for each policy row it issues: `addpolicy` bills the **issuer** 204
  bytes, and an issuer without that much spare RAM cannot issue the policy. `expandpolicy`, `extendpolicy` and a
  partial `reducepolicy` keep that payer; the `reducepolicy` that erases the row refunds it. A fresh T1 owner's
  personal policy (from registration) leaves ~8.3 KB spare, about 40 rows; for more it adds RAM to that policy
  with `expandpolicy` (one policy per issuer per owner). A T2 or T3 owner holds only its 1144-byte account gift
  (200 bytes spare), so it funds itself first with a self-issued
  `addpolicy(owner=self, issuer=self, ram_weight>=0.0001 SYS)`, which succeeds in one action because the RAM it
  grants is counted before the chain's end-of-transaction RAM check; each further row costs another 204 bytes,
  which 0.0002 SYS more on that policy covers at `bytes_per_unit = 104`, added with `expandpolicy`.
  `newuser` / `raiseacctlim` bill their
  `sponsors` / `sponsorcount` rows to the sponsoring T1 owner. Every other `sysio.roa` row — `roastate`,
  `acctlimcfg`, `nodeowners`, `nodeownerreg` — bills `sysio`.
- **Only transiently unlimited** during bring-up: `sysio` (genesis), `sysio.roa`, `sysio.acct` — all set
  finite by `activateroa`. No account is permanently unlimited.
- Invariant: `sysio` pool remaining + `sysio.acct` bucket == initial pool; grand total across {node-owner
  reserves + `sysio.roa`'s pinned usage + `sysio` pool + every gifted account/contract} ==
  `total_sys * bytes_per_unit`.

## Governance & privilege
- **All `sysio.*` accounts: owner = active = `sysio@active`** (the governance authorities' `active`, below,
  excepted) — an account-authority delegating to `sysio`:
  `{threshold:1, keys:[], accounts:[{permission:{actor:"sysio",permission:"active"},weight:1}]}`; no
  standalone key. Governance (`sysio`, msig-backed in production) controls every system account and signs every
  `[sysio.X@active]` step. Stage 8 only ADDs `@sysio.code` weights on the eleven OPP accounts' **owner**
  authorities on top of that `sysio@active` base (never removing it). Stage 10 additionally creates and
  links `sysio.andon@pull` and `sysio.andon@clear`, both children of its unchanged `active` permission, and links the account-creation cord's `pullacct` to `pull` and `clearacct` to `clear` (no further permissions).
- The root **`sysio`** account is the one exception: its own `owner` and `active` carry a **standalone key**
  from genesis (cluster: `DEV_K1`; production: the bootstrap key). The bootstrap never rewrites them; a later
  governance **handoff** (below) replaces both with a governance authority. It is never a `sysio@active`
  self-reference.
- **Governance authorities.** `sysio.nodes` and `sysio.cncl` are the two accounts `sysio` can be handed to.
  Their `owner` is `sysio@active` like every system account, but their `active` is written by
  `sysio.councl`, never by the bootstrap: `sysio.councl::syncnodes(caller)` (any authenticated account)
  replaces `sysio.nodes@active` with the current tier-1 node owners, and the `settle` that seats an
  election's 21st member replaces `sysio.cncl@active` with the 21 members. Each member is listed through its
  own `active` at weight 1, sorted by name value, at threshold `floor(2N/3)+1` (15 of 21). Until written,
  each `active` is the unsatisfiable `{threshold:1, keys:[], accounts:[{sysio.null@active,1}]}`
  (`sysio.null` is the genesis account nobody can authorize). `sysio.councl` never changes `sysio` itself.
- **Handoffs** are governance transactions, not bootstrap steps:
  - **To the node owners** — one transaction signed by `sysio`'s current authority: `sysio.councl::syncnodes`
    (`caller` `sysio`, `[sysio@active]`) FIRST, then `sysio::updateauth` of `sysio@active` (parent `owner`),
    then of `sysio@owner` (parent `""`), both to `{threshold:1, keys:[], accounts:[{sysio.nodes@active,1}]}`,
    each `[sysio@owner]`. Syncing inside the handoff lands `sysio` on the live roster even if a
    supermajority of the previous one rewrote `sysio.nodes@active` by hand. A later tier-1 registration
    joins at the next `syncnodes`, with no further approval, up to the 21-owner cap.
  - **To the council** — the same two `updateauth`s to `sysio.cncl@active`, proposed through `sysio.msig`
    by the node owners; nothing re-syncs `sysio.cncl` outside an election.
  - **Before signing** read the target's `active` (exactly the intended members, no key; `sysio.null@active`
    means it was never written, and delegating to it leaves `sysio` unsatisfiable), and audit every
    `sysio.*` account: each permission resolves to `sysio@active` with no key of its own, except the
    documented exceptions (each OPP account's own `@sysio.code` on its `owner`, `sysio.andon`'s
    `pull`/`clear` panic permissions, `sysio.bond`'s `rslvvalid`/`rslvinvalid` ruling permissions, each
    governance authority's `active` — its expected members — and
    `sysio` itself, whose key is allowed only before a handoff). Each panic and ruling permission must
    exist as a child of `active`, hold exactly its delegate and `sysio@active`, and carry the link to
    its action. The cluster
    tooling's `WireAuthorityAuditTool` performs this audit. After a handoff every `sysio` action needs
    `floor(2N/3)+1` members' approvals, normally through `sysio.msig`.
- All system contracts are privileged: `sysio`/`bios`/`system` from genesis; the **sys**-deployed set via
  `setsyscode`. Hard requirements (from source): `sysio.token` (bills rows to `sysio`), `sysio.msig`,
  `sysio.wrap` (both `act.send()` arbitrary-auth actions).

---

## Reference constants & identities
Single source of truth for the cross-cutting scalars; the stages reference these by name.

### Keys & identities (cluster dev keys — production substitutes real keys / msig)
The dev key material is never spelled out — each key derives deterministically from a hashed seed name:

```text
DEV_K1  = K1.regenerate(SHA256("nathan"))     # secp256k1
DEV_BLS = BLS.regenerate(SHA256("wire"))      # BLS12-381 finalizer key
```

| Constant | Role | Value |
|---|---|---|
| `DEV_K1_PUBLIC_KEY` | Genesis `initial_key` (bios block-signing key); the standalone key on `sysio`'s own `owner` and `active` — see note ¹. | `DEV_K1.publicKey` (SYS-prefixed legacy spelling) |
| `DEV_K1_PRIVATE_KEY` | Matching private key; imported into the `default` kiod wallet. | `DEV_K1.privateKey` (WIF spelling) |
| `DEV_BLS_PUBLIC_KEY` | Genesis `initial_finalizer_key` (bios finalizer). | `DEV_BLS.publicKey` (`PUB_BLS_*` spelling) |
| `DEV_BLS_PROOF_OF_POSSESSION` | PoP for `DEV_BLS_PUBLIC_KEY`. | `DEV_BLS.proofOfPossession` (`SIG_BLS_*` spelling) |
| Per-node K1/BLS keys | Producer nodes' own block-signing (K1) + finalizer (BLS) keys, distinct from `DEV_*`; used by `setprodkeys` / `setfinalizer` AND as the producer accounts' owner/active keys. Never KMS-custodied, whatever `kms.keyTypes` names: `producer_plugin` needs its block-signing key locally, so under `SSM` these stay SSM parameters. | generated at runtime (random K1 via sdk-core, `sys-util bls create key`) |
| Per-operator K1/EM/ED keys | Each batch operator's UNIQUE identity: a WIRE account key (K1 — imported into kiod so `<account>@active` signs, or, KMS-custodied, signed for by the harness through sdk-core since kiod never holds it), an ETH key (EM, a random secp256k1 key) and a SOL key (ED25519, a random key) — or, on an SSM cluster with `kms` settings, keys of the curves `kms.keyTypes` names (K1, EM and ED by default) created inside AWS KMS (`ECC_SECG_P256K1` for K1 and EM, `ECC_NIST_EDWARDS25519` for ED) that never leave it. The EM and ED custody reaches EVERY identity the bootstrap provisions through `KeySteps.adoptOrCreateSignatureProviderKey` the same way — underwriters and collateral-backed producers hold their outpost keys in KMS exactly as the batch operators do — while the K1 custody is the batch operators' WIRE account keys only. Every key the tooling creates is a multi-Region PRIMARY (AWS `MultiRegion: true`, key id `mrk-…`): replicating it into another region (`ReplicateKey` plus an alias there) is a separate later step the tooling does not perform, and a replica carries the identical public key, so the WIRE account key, the EM address and the ED key never change; a key created single-Region can never be converted — the adoption warning names one. The daemon's K1 spec then reads `wire-<pub>,wire,wire,<pub>,KMS:<region>:<alias>` and `signature_provider_kms_plugin` signs with `ECDSA_SHA_256` as `MessageType=DIGEST` over the 32-byte signing digest (low-S normalised, the recovery id found against the pinned key; wire-sysio #768) — `["EM","ED"]` keeps the K1 in SSM for a nodeop without it; signing a Solana transaction through KMS on the daemon side requires wire-sysio's Ed25519 KMS support and aws-sdk-cpp 1.11.686 or later. Nothing is derived from a mnemonic or an index; under `SSM` an existing parameter / KMS key under the rendered id is ADOPTED, and a pre-funded launch pre-creates them with `create-batch-operator-keys`. The chain ACCOUNT is created by `sysio` under the operator's deterministic label (`batchop.a`, …), which is also the tooling's keystore key. | generated at runtime (`KeyGenerator`) or adopted from SSM / KMS |
| `DEFAULT_WALLET_NAME` | kiod wallet the bootstrap creates and every helper re-opens. | `default` |

¹ **`DEV_K1` derivation & governance scope.** `DEV_K1_PUBLIC_KEY` is `K1` regenerated from `SHA256("nathan")` (the well-known dev key, SYS-prefixed). It is the genesis block-signing key, the standalone key on `sysio`'s own `owner` and `active` until a governance handoff, and — on a local or flow cluster that names no key for them — the key on the delegate accounts `andon.panic` and `bond.judge` (steps 27 and 29a). Nothing else holds it. Producer accounts are keyed by their **hosting node's generated K1**, operators (`batchop.*`) by their **own per-operator generated K1**, and the `sysio.*` system accounts (and `dev.owner1`) by `sysio@active` — production substitutes real keys / msig throughout.

### Core symbol, tokens & supplies
| Constant | Value |
|---|---|
| `CORE_SYMBOL_SPEC` | `4,SYS` (precision 4, symbol `SYS`) |
| SYS `maximum_supply` / initial `issue` | `1000000000.0000 SYS` (1e9) each, issued to `sysio` |
| `PRODUCER_INITIAL_FUNDS` | `1000000.0000 SYS` transferred to each producer |
| WIRE token | symbol `9,WIRE`; `maximum_supply` / initial `issue` = `1000000000.000000000 WIRE`, issued to `sysio` |

### ROA & RAM pool
| Constant | Value |
|---|---|
| `activateroa.total_sys` | `75496.0000 SYS` **(cluster; production: real pool sizing)** |
| `ROA_BYTES_PER_UNIT` | `104` (fixed) |

### Account resources (no node owner at bootstrap)
The bootstrap registers no node owner and issues no `sysio.roa::addpolicy`. It does not need one:

- **CPU / NET** are billed to the contract an action runs on (or to an explicit `sysio.payer`), never to
  the signer, and every `sysio.*` contract is unlimited. A batch operator, the panic account, the judge
  account and a user account therefore carry zero CPU/NET weight. A node subjectively bills a signer
  for transactions that FAIL on it; an operator that hits that allowance is exempted with nodeop's
  `disable-subjective-account-billing`.
- **RAM** — the `sysio.*` contracts bill their rows to the `sysio` pool, so an account needs only the
  `newaccount_ram` (1144 bytes) its creation transfers from `sysio`. The exception is rows any account
  may create for free: an issuer's own `sysio.bond` `requests` / `escrows` rows stay issuer-paid (the
  depot's syndication requests are issued by privileged `sysio.synd`, which bills `sysio`). Bond rows
  use the request issuer's payer too: OPP underwriters need no extra bond-row RAM because their
  issuer is privileged, independently of the underwriter account's own privilege.
- **`sysio.andon`** is the one account granted RAM: its native `pull` / `clear` permissions and action
  links are billed to it by the chain, beyond its code + abi gift. Stage 10 raises its limit by `10688`
  bytes with `sysio::setacctram`.

### Operator / epoch sizing
| Constant | Value | Notes |
|---|---|---|
| `producerCount` | `21` (`MAX_PRODUCERS`) | accounts `defproducera … defproduceru` |
| `nodeCount` | `1` **(cluster)** | producer nodes hosting the producers |
| `batchOperatorCount` | `3` **(cluster)** | labels and chain accounts `batchop.a/b/c` |
| `underwriterCount` | `0` | swap-underwriter daemons have been removed; any nonzero value is rejected |
| `apiCount` | `0` **(cluster)** | non-producing API nodes serving the chain API + `/v1/query/execute` |
| `epochDurationSec` | unset (`null`) | one minimum consensus epoch duration for every outpost chain without its own `outpostEpochDurationSec`, and the economic default; unset, each chain takes its own default. Every flow pins it |
| `outpostEpochDurationSec` | `ETHEREUM` `60`, `SOLANA` `30` | each outpost chain's own minimum consensus epoch duration, the `epoch_duration_sec` of its `sysio.epoch::setconfig`; a chain left unset takes `epochDurationSec`, else its default (`ClusterConfigProvider.DefaultOutpostEpochDurationSec`) **(production: Ethereum 60 s, Solana 30 s)** |
| `economicEpochDurationSec` | `300` | the economic clock's epoch duration (`sysio.epoch::seteconomy`); `epochDurationSec` (at least the contract's 60 s floor) when that is set. No per-chain consensus default reaches it |
| `economicStartTime` | chain head | start of economic epoch 1 (`sysio.epoch::seteconomy`) |
| `EnvelopeLogRetentionEpochs` | `10` | `sysio.epoch::setconfig.epoch_retention_envelope_log_count` |
| `DefaultShareOfMinimumSec` | `0` | `sysio.epoch::setconfig.traffic_wait_sec` and `late_window_sec`: the contract default, half the chain's minimum |

---

## Stage 1 — Core chain bring-up (bios on `sysio`, raw)
1. deploy `bios` → `sysio` — **raw** — `[sysio@active]` — `setcode`/`setabi(sysio, bios.wasm/abi)`.
2. `sysio::activate(feature_digest)` — `[sysio@active]` — for **every** digest returned by the bios node's
   `GET /v1/producer/get_supported_protocol_features`, **except** `PREACTIVATE_FEATURE`. That feature is
   effectively active from genesis — wire-sysio whitelists the `preactivate_feature` intrinsic in its genesis
   intrinsic set — so the tooling simply skips its digest; no producer-API scheduling step exists. "already
   activated" errors are benign and ignored.
3. `sysio::setfinalizer({finalizer_policy:{threshold, finalizers:[…]}})` — `[sysio@active]` — a bios-ABI
   action, so it runs before `system` replaces `bios` in Stage 3:
   - `threshold = floor(N*2/3) + 1`, where `N` = number of producer **accounts** (`producerCount = 21` ⇒
     `threshold = 15`).
   - each finalizer `= {description:<producer account name>, weight:1, public_key:<that account's BLS
     pubkey>, pop:<its BLS proof-of-possession>}`. A producer account that is its node's only hosted
     producer votes with that node's own generated BLS key (its keys are published under the node's
     name, `/wire/<cluster>/node_NN/{K1,BLS}`); producer accounts sharing a node each own a BLS finalizer
     key minted for them before any node starts, published under the account's own name, because
     `regfinkey` enforces global finalizer-key uniqueness. The block-signing K1 is always the hosting
     node's. None of these is `DEV_BLS` (which is only the genesis/bios finalizer). The policy is keyed
     on accounts, not nodes,
     because `sysio.system` rebuilds the finalizer policy from the keys accounts registered via `regfinkey`
     (step 23) the first time producer ranking publishes; a node-keyed genesis policy would be replaced by
     one the running nodes hold no key for.
   The chain finalizes on these keys and keeps producing on the genesis `sysio` producer until the Stage 5
   handoff — no early `setprods`/`setprodkeys` (producer accounts don't exist on chain pre-pool).

## Stage 2 — Bring-up-essential accounts only (native `newaccount`, pre-ROA)
4. `sysio::newaccount({creator:"sysio", name, owner:sysio@active, active:sysio@active})` — `[sysio@active]` —
   create only what Stage 3/4 needs: **`sysio.roa`** (to host the contract) and **`sysio.acct`** (activateroa
   seeds its bucket). Both `owner = active = sysio@active` (the delegating authority above). These are
   transiently unlimited (bios doesn't gift); `activateroa` sets both finite next. Nothing else is created
   pre-pool.

## Stage 3 — Replace genesis contract path: deploy `system` (on `sysio`, raw)
5. deploy `system` → `sysio` — **raw** — `[sysio@active]` — replaces bios; billed to `sysio` (pool quota).
   Enables the RAM-gifting `system::native::newaccount` for Stage 5.

## Stage 4 — ROA activation (establishes the RAM pool; makes sysio/roa/acct finite)
6. deploy `sysio.roa` → `sysio.roa` — **raw** — `[sysio@active]`.
7. `sysio::setpriv("sysio.roa", 1)` — `[sysio@active]`.
8. `sysio.roa::activateroa({total_sys:"75496.0000 SYS", bytes_per_unit:104})` — `[sysio.roa@active]` — **RAM
   POOL ESTABLISHED**; sets finite limits on `sysio` (the pool), `sysio.roa` (pinned to its usage, no pool),
   `sysio.acct` (seed). The
   bootstrap registers no node owner and never uses `forcereg` — node owners enter ONLY via the real
   `nodeownreg` flow, after launch.

## Stage 5 — Create ALL remaining accounts (pool-gifted, finite) + producer handoff
Every account here is created via `system::native::newaccount`, which gifts `newaccount_ram` from the `sysio`
pool (`set_resource_limits(new,0,0,0)` + `transfer_ram(sysio,new,newaccount_ram)`) — each is FINITE, never
unlimited.

9. **Producer accounts** — `sysio::newaccount({creator:"sysio", name, owner:<node K1>, active:<node K1>})`
   × 21 — `[sysio@active]` — names `defproducera … defproduceru`. Each producer account is keyed by its
   **hosting node's generated K1** — the same key `setprodkeys` schedules below (cluster single-node: all 21
   share `node_00`'s key) **(cluster; production: each producer's real key)**. RAM is pool-gifted like
   everything else.
10. **Remaining `sysio.*` accounts** — `sysio::newaccount({creator:"sysio", name, owner:sysio@active,
    active:sysio@active})` — `[sysio@active]` — every entry of the system-account set except `sysio.roa` /
    `sysio.acct` (created in Stage 2):

| Group | Accounts |
|---|---|
| System / authority | `sysio.noop`, `sysio.bpay`, `sysio.msig`, `sysio.names`, `sysio.token`, `sysio.vpay`, `sysio.wrap`, `sysio.authex` |
| OPP set | `sysio.chains`, `sysio.tokens`, `sysio.epoch`, `sysio.opreg`, `sysio.msgch`, `sysio.chalg`, `sysio.dclaim`, `sysio.swap`, `sysio.liq`, `sysio.andon`, `sysio.bond`, `sysio.synd`, `sysio.councl` |
| T5 buckets | `sysio.gov` (governance), `sysio.ops` (capex/ops) |
| Dev-only (cluster) | `dev.owner1` |
| Governance authorities | `sysio.nodes`, `sysio.cncl` — created by step 10a, not here |

10a. **Governance authorities** — for each of `sysio.nodes`, then `sysio.cncl`:
    - `sysio::newaccount({creator:"sysio", name, owner:sysio@active, active:{threshold:1, keys:[],
      accounts:[{permission:{actor:"sysio.null",permission:"active"},weight:1}]}})` —
      `[sysio@active]` — `owner` delegates to `sysio@active` like every system account; `active` is the
      unsatisfiable placeholder until `sysio.councl` writes the members in.
    - `sysio::setacctram({account, ram_bytes:<the account's current ram_quota + 640>})` — `[sysio@active]` —
      `setacctram` takes an ABSOLUTE limit, so read the current limit first. 640 bytes is what a full
      authority of 21 members bills beyond the one-entry placeholder (each entry bills 32 bytes after the
      chain's 16-byte alignment). The contract bills the permission to the account itself: without the
      account or the RAM, `syncnodes` fails and the last seat of an election cannot be tabulated.
11. `sysio::setprodkeys({schedule:[{producer_name, block_signing_key}…]})` — `[sysio@active]` — one row per
    producer; `block_signing_key` = the **generated K1 pubkey of the node hosting that producer** (the same
    key the account is keyed with; cluster single-node: all 21 map to that one node's key). Then poll
    `get_info` until `head_block_producer != "sysio"` (handoff; 90 s timeout) — the genesis `sysio` producer
    hands off to the real schedule.

## Stage 6 — Token contract + SYS supply (sysio.token via sys deploy)
12. deploy `sysio.token` — **sys** — `[sysio@active]`.
13. `sysio.token::create({issuer:"sysio", maximum_supply:"1000000000.0000 SYS"})` — `[sysio.token@active]`.
14. `sysio.token::issue({to:"sysio", quantity:"1000000000.0000 SYS", memo:"initial issue"})` — `[sysio@active]`.
15. `sysio.token::transfer({from:"sysio", to:<producer>, quantity:"1000000.0000 SYS", memo:"init"})` × 21
    producers — `[sysio@active]`.

## Stage 7 — `sysio.authex` + msig/wrap (sys deploys; no auth rewrites, no init)
16. deploy `sysio.authex` — **sys** — `[sysio@active]`.
17. deploy `sysio.msig`, then `sysio.wrap` — **sys** — `[sysio@active]` — no `sysio.code` grant needed
    (`setsyscode` already deploys them privileged).

There is NO `sysio::init` action and NO authority rewrite in this stage: `sysio`'s active keeps its genesis
standalone key, and `sysio.authex` keeps the plain `sysio@active` owner/active it was created with (no
`@sysio.code` weight on either).

## Stage 8 — OPP contracts + owner `sysio.code` grants
18. deploy the OPP set — **sys** — `[sysio@active]`, in order: `sysio.chains`, `sysio.tokens`, `sysio.epoch`,
    `sysio.opreg`, `sysio.msgch`, `sysio.chalg`, `sysio.dclaim`, `sysio.andon`, `sysio.swap`, `sysio.liq`,
    `sysio.bond`, `sysio.synd`, `sysio.councl`. `sysio.andon` precedes the four contracts that read its cord
    (swap, liq, bond, synd), `sysio.bond` precedes `sysio.synd`, and `sysio.synd` precedes the first liq-token registration
    (Stage 11). `sysio.councl` uses the same SYSIO-built artifacts and privileged deployment path;
    candidate registration and election initialization are separate governance operations.
19. `sysio::updateauth` on **each OPP account's owner** (`grantSysioCode`) — `[<account>@owner]` — owner ←
    `{threshold:1, keys:[], accounts:[{sysio@active,1},{<account>@sysio.code,1}]}` (sorted by name
    value; `sysio` sorts first). (11 calls: every OPP account except `sysio.andon` and `sysio.councl`, which send no inline
    actions.) Lets each contract inline-send its own actions (epoch `advance`, `evalcons`, `dispatch`, …)
    while staying governed by `sysio@active`.

These eleven owner grants are separate from the native Andon child permissions and action links created
in Stage 10. The former cross-contract active-permission delegations (`@sysio.code` weights for `sysio.msgch` on opreg/roa and for `sysio.roa` on
authex) are no longer configured.

`sysio.dclaim` must be deployed before the first `sysio.authex::createlink` or `recordlink`. Both link
actions inline `sysio.dclaim::linkswept`. User-signed `createlink` checks that DClaim is deployed and
privileged before inserting the link, and the inline sweep is atomic with that insertion. Trusted bootstrap
or remediation calls to `recordlink` retain the soft-failure path: when DClaim is unavailable, they commit
the link and leave pre-link rewards in `unmapped_tokens` for operator remediation. The **sys** deploy above
uses `sysio.roa::setsyscode`, which grants privilege as part of deployment, so this ordering—not a separate
`setpriv` action—is the production precondition. This bootstrap satisfies it: DClaim is deployed in Stage 8
before the operator `createlink` calls in Stage 12.

## Stage 9 — OPP / application configuration (epoch, opreg, genesis producer registration, emissions, snapshot attestation, dclaim)
20. `sysio.epoch::setconfig({chain_code, epoch_duration_sec, traffic_wait_sec:0, late_window_sec:0,
    operators_per_epoch:3, batch_operator_minimum_active:3, batch_op_groups:1,
    epoch_retention_envelope_log_count:10})` —
    `[sysio.epoch@active]` — once per outpost chain (`ETHEREUM`, then `SOLANA`): each chain runs its own
    consensus epoch, with its own `epochcfg` / `epochstate` row. Sizing is the same on every chain, since
    every bootstrapped batch operator serves every chain: one group of every bootstrapped batch operator,
    `batch_op_groups = 1`, `operators_per_epoch = batch_operator_minimum_active = batchOperatorCount` (an
    odd count of at most 7; cluster `batchOperatorCount = 3` ⇒ `1, 3, 3`, decided by two). A chain runs
    one group: `setconfig` refuses any other `batch_op_groups` and a `batch_operator_minimum_active` other
    than `operators_per_epoch`. The group stays on duty every epoch, and when a member leaves the serving
    pool (or a non-bootstrapped operator becomes eligible) the next advance announces a new group
    (`epochstate.next_group`) if its draw seats at least the group's floor (two of three), and the
    advance after puts it on duty.
    `epoch_duration_sec` is the chain's `outpostEpochDurationSec`
    (default `60` for `ETHEREUM` and `30` for `SOLANA`, or `epochDurationSec` when that is set; the contract's
    floor is 10) **(production: Ethereum 60 s, Solana 30 s)**: the chain's minimum time between two envelopes.
    Epochs are depot-paced: a chain advances only once it has traffic (a general-lane outbound attestation,
    rows its last envelope left behind, an outpost backlog its relays report, a dispute's resolution, or a
    governance `sysio.epoch::resendroster`) and is due: this minimum has passed since its epoch start and
    `traffic_wait_sec` since that traffic, so an idle chain stays in its epoch. `late_window_sec` is how long
    after an epoch starts a late delivery of the previous epoch still counts. A zero `traffic_wait_sec` or
    `late_window_sec` takes the contract default, half the minimum (at least 1 s); a value above the minimum is
    refused. The genesis advance needs no traffic.
    Then `sysio.epoch::seteconomy({epoch_duration_sec, start_time})` — `[sysio.epoch@active]` — configures the
    economic clock emissions, collateral withdrawals and producer pay run on. `epoch_duration_sec` is
    `economicEpochDurationSec` (default `300`, or `epochDurationSec` raised to the contract's 60 s floor when that
    is set); `start_time` is `economicStartTime`, or the chain's
    `head_block_time` when unset **(production: the approved economic start, which may lie in the past)**. A past
    start is caught up one economic epoch per `tickeconomy` crank once Stage 12's genesis advance has run.

21. `sysio.opreg::setconfig({...})` — `[sysio.opreg@active]`:

| Field | Value | Notes |
|---|---|---|
| `terminate_prune_delay_ms` | `600000` | 10 min **(cluster; production: larger)** |
| `terminate_max_consecutive_misses` | `5` | missed duty epochs of a chain in a row since the membership's last delivery, whatever their age |
| `terminate_max_pct_misses_24h` | `5` | |
| `terminate_min_pct_samples` | `20` | duty epochs a chain membership holds before the percent rail applies; the consecutive rail applies from the first |
| `terminate_window_ms` | `86400000` | 24 h: the duty epochs the percent rail rates; it must hold `terminate_min_pct_samples` duty epochs (`epoch_duration_sec` each) of every chain's schedule; the consecutive rail does not depend on it |
| `req_prod_collat[0]` | `{chain_code:"WIRE", token_code:"LIQETH", min_bond:200000000}` | 0.2 LIQETH bonded on WIRE |
| `req_prod_collat[1]` | `{chain_code:"WIRE", token_code:"LIQSOL", min_bond:5000000000}` | 5 LIQSOL bonded on WIRE |
| `req_batchop_collat` | `[]` | empty by default |
| `req_uw_collat` | `[]` | empty by default |

`req_prod_collat` is the launch minimum a non-bootstrapped producer must bond, both rows at once, in
depot base units at precision 9. Production uses these values; the council can change them later with
`setconfig`. Bootstrapped genesis producers are exempt.

22. **Genesis producer operators** — `sysio.opreg::regoperator({account:<producer>,
    type:OPERATOR_TYPE_PRODUCER, is_bootstrapped:true})` — `[sysio.opreg@active]` — one call per producer
    account (`defproducera … defproduceru`). Registered here rather than in Stage 5 because `sysio.opreg` is
    only deployed (Stage 8) and configured (step 21) by now. Bootstrapped by fiat: genesis producers post no
    collateral, and as bootstrapped operators they are exempt from `req_prod_collat` and from `termcheck`.
23. **Genesis producer registration** — per producer account, in this order:
    - `sysio::regproducer({producer:<producer>, producer_key:<hosting node's K1>, url:"", location:0})` —
      `[<producer>@active]`. `sysio.system` admits it only for an ACTIVE PRODUCER operator, so it follows
      step 22. Registration is what makes a producer rankable: the ranked schedule is built only from
      producers with an active `producers` row.
    - `sysio::regfinkey({finalizer_name:<producer>, finalizer_key:<the account's BLS pubkey>,
      proof_of_possession:<its BLS PoP>})` — `[<producer>@active]`. Requires the `producers` row written just
      above; a producer's first finalizer key is activated by `regfinkey` itself, so no `actfinkey` follows.
      The key is the same BLS key the Stage 1 finalizer policy was built from for that account.

    The producer, finalizer-key and finalizer rows are billed to `sysio.system`; producers receive no RAM
    grant for them. The bootstrap makes no producer collateral deposit.

24. **WIRE token + emissions** — `sysio.token` is reused for a separate `9,WIRE` token the emissions contract
    reads from `sysio`'s balance. Five actions, in order:
    - `sysio.token::create({issuer:"sysio", maximum_supply:"1000000000.000000000 WIRE"})` — `[sysio.token@active]`.
    - `sysio.token::issue({to:"sysio", quantity:"1000000000.000000000 WIRE", memo:"initial WIRE for emissions"})` — `[sysio@active]`.
    - `sysio::setemitcfg({cfg:{…}})` — `[sysio@active]` — full payload in the table below.
    - `sysio::setinittime({no_reward_init_time:"<Distribution Commencement Date, ISO-8601 YYYY-MM-DDTHH:MM:SS>"})` —
      `[sysio@active]` — seeds the `emissionmngr` singleton that anchors node-owner vesting. Every tier's schedule is
      measured from this one instant, so until it is set `claimnodedis` aborts with "emission state not initialized"
      and no node owner can claim — registration still succeeds, which is what makes the omission silent. Reads the
      emission config, so it must run after `setemitcfg`, and it is one-shot (a second call is rejected).
      **(cluster: the chain's `head_block_time`; production: the approved Distribution Commencement Date)**
    - `sysio::initt5({})` — `[sysio@active]` — seeds the T5 state singleton. Its start and epoch duration come from
      the economic clock (`sysio.epoch::seteconomy`, item 20). Must run after `setemitcfg` and before Stage 12's
      `bootstrap`.

    `sysio::setemitcfg` payload (WIRE amounts are 9-decimal subunits). The `tN_allocation` fields are **per node
    owner**, not per tier: `addnodeowner` copies the tier's value verbatim into that one owner's `nodedist` row, so
    a tier's total exposure is the value times its cap (21 / 84 / 1000). Across all three tiers that is
    341,500,000 WIRE against the 1,000,000,000 WIRE supply issued above.

| Field | Value | Meaning |
|---|---|---|
| `t1_allocation` | `7500000000000000` | 7,500,000 WIRE per T1 owner (× 21 cap = 157,500,000) |
| `t2_allocation` | `1000000000000000` | 1,000,000 WIRE per T2 owner (× 84 cap = 84,000,000) |
| `t3_allocation` | `100000000000000` | 100,000 WIRE per T3 owner (× 1000 cap = 100,000,000) |
| `t1_duration` | `31104000` | 12 × 30 d, seconds |
| `t2_duration` | `62208000` | 24 × 30 d |
| `t3_duration` | `93312000` | 36 × 30 d |
| `min_claimable` | `10000000000` | 10 WIRE |
| `t5_distributable` | `375000000000000000` less the DEX earmark | 375,000,000 WIRE (T5 treasury budget), less every seeded pool's WIRE side (the LCO pools and any mock pools), which leaves the treasury |
| `t5_floor` | `125000000000000000` | 125,000,000 WIRE (T5 floor) |
| `target_annual_decay_bps` | `6940` | 69.40% annual survival (≈30.6% decay) |
| `annual_initial_emission` | `563150000000000 × 365 = 205549750000000000` | ≈563,150 WIRE/day, annualized |
| `annual_max_emission` | `3000000000000000 × 365 = 1095000000000000000` | 3,000,000 WIRE/day cap |
| `annual_min_emission` | `100000000000000 × 365 = 36500000000000000` | 100,000 WIRE/day floor |
| `compute_bps` | `4000` | 40% → producers + batch ops |
| `capex_bps` | `2000` | 20% → `sysio.ops` |
| `governance_bps` | `1000` | 10% → `sysio.gov` |
| *(implicit capital reserve)* | `3000` | `10000 − compute − capex − governance`; stays on `sysio`; no automatic LIQ or DClaim capital draw |
| `producer_bps` | `7000` | compute split: 70% producers |
| `batch_op_bps` | `3000` | compute split: 30% batch ops |
| `standby_end_rank` | `28` | producers ranked ≤28 are standby-eligible |
| `standby_bps` | `800` | share of the producer pool reserved for the standby retainer (position-decaying); the rest is paid per block |
| `epoch_log_retention_count` | `8640` | emissions pay-log retention, in epochs |
| `pay_cadence_epochs` | `1` | fire `payepoch` every epoch **(cluster; production: higher)** |

25. `sysio::setsnpcfg({min_providers:7, block_spacing:25000})` — `[sysio@active]` — turns snapshot attestation
    on. Until it runs, `snapconfig.min_providers` is `0` and `sysio::votesnaphash` refuses every vote. Harmless
    while no snapshot-provider node runs.

| Field | Value | Notes |
|---|---|---|
| `min_providers` | `7` | matching snapshot-provider votes that attest a snapshot: f + 1 for the 21-finalizer set (f = 6); the contract accepts `1`–`30` (`max_snap_providers`) |
| `block_spacing` | `25000` | blocks between attested snapshot heights (the contract default); must be above `0`, and nodes adopt a changed value only on restart |

26. `sysio.dclaim::setconfig({})` — `[sysio.dclaim@active]` — idempotent; creates the `cap_config` singleton
    with the bootstrap import window open. DClaim rewards and imported balances remain claimable
    indefinitely, including while awaiting account linking. `importseed` and `importdone` are
    external/operational tools, not part of this bootstrap sequence.

## Stage 9a — Delegate name prefixes
The delegate accounts of Stages 10 and 10a (`andon.panic`, `bond.judge`) hold keys, so they sit outside
`sysio.*`, under the bare names `andon` and `bond`.

26a. **Reserve each name** — for `andon`, then `bond`:
    `sysio::newaccount({creator:"sysio", name, owner:sysio@active, active:{threshold:1, keys:[],
    accounts:[{permission:{actor:"sysio.null",permission:"active"},weight:1}]}})` — `[sysio@active]`.
    `sysio.roa::nodeownreg` rejects a claim that names an existing account, so with the name taken no
    node owner can register it and no tier-1 owner mints `<name>.<generated>` accounts under it. Its
    `active` is one nothing satisfies, so nobody acts for the name itself either.

## Stage 10 — Emergency stop (`sysio.andon`)
`sysio.andon` exposes `pull(reason)` and `clear(note)` for the custody cord and `pullacct(reason)` and
`clearacct(note)` for the account-creation cord. The account-creation actions share the custody cord's
permissions: `pullacct` is linked to `sysio.andon@pull` and `clearacct` to `sysio.andon@clear`. Authorization is configured with native
`sysio::updateauth` and `sysio::linkauth`; there is no contract-managed panic account or puller registry.
Create the panic account first so the delegated authority can reference it.

**Companion requirement:** deploy the native-permission Andon contract from wire-sysio #662 and use
matching SDK declarations. `ClusterBuildDefaults` implements the sequence below; its Andon steps
declare the linked `sysio.andon@pull` and `@clear` permissions.

27. **Panic account** — `sysio::newaccount({creator:"sysio", name:"andon.panic", owner:<panic key>,
    active:<panic key>})` — `[sysio@active]`. It gets no resource grant: `pull` and `clear` are
    billed to `sysio.andon`. No WIRE is transferred to it. Whoever holds the panic key can pull and
    clear the cord, and keeps that reach after the governance handoff. The cluster tooling takes it
    from `--panic-public-key` (`panicPublicKey` in a build-options document). When none is named,
    a cluster with `signatureProvider.kms` adopts or creates a K1 key in KMS by its alias, as for
    a batch operator, in its own step before this one, and any other cluster falls back to its
    initial key (`DEV_K1`). Against external outposts the key is required without KMS, and with
    it `signatureProvider.kms.panicSignerArn` and `delegateKeyAdminArn` are; `DEV_K1` is always
    refused **(production: the governance-held panic key)**.
    - **Key policy.** A delegate key's policy lets the key's own account (from
      `sts:GetCallerIdentity`) only read the key, its policies and grants, and bind its alias
      through IAM; `delegateKeyAdminArn` alone administers it, without `kms:Sign` or
      `kms:CreateGrant`; `panicSignerArn` alone signs. The signer may be in another account; the
      admin must be a role in the key's account (KMS refuses `PutKeyPolicy` across accounts), which
      the governance team assumes. `create` makes the key past `CreateKey`'s lockout check, since
      it is deliberately not the key's administrator.
    - **Adoption.** `create` adopts an existing key only if it and, for a multi-Region key, its
      primary and every replica (consistently described) were each generated in KMS (`Origin`
      `AWS_KMS`) and carry only the default policy, exactly this one, and no grant.
    - **Bootstrap role.** `provision-aws-oidc.sh` already grants what creating a delegate key needs:
      `KmsCreateKey` (no condition on `BypassPolicyLockoutSafetyCheck`), `KmsTagCreatedKey`,
      `KmsCreateAliasAlias`, `KmsCreateAliasKey`, and `KmsUseKey` for the `GetPublicKey` through the
      alias. The delegate's alias renders from the same `awsKeyAliasPattern`, so it must lie under
      `alias/wire/<account>/` like every other key's. `KmsUseKey` cannot sign with a delegate key:
      its key policy gives the account root no `kms:Sign`. Adopting an existing key also needs this
      read statement, which `provision-aws-oidc.sh` does not grant yet; a denied read fails adoption
      naming the action:
      ```json
      { "Sid": "KmsVerifyDelegateKey", "Effect": "Allow",
        "Action": ["kms:DescribeKey", "kms:GetKeyPolicy", "kms:ListKeyPolicies", "kms:ListGrants"],
        "Resource": "arn:aws:kms:*:<account-id>:key/*",
        "Condition": {
          "StringEquals": { "kms:KeyUsage": "SIGN_VERIFY",
                            "kms:KeySpec": ["ECC_SECG_P256K1", "ECC_NIST_EDWARDS25519"] },
          "Bool": { "kms:MultiRegion": "true" } } }
      ```
      `sts:GetCallerIdentity` needs no grant. A key managed outside this policy is named with
      `--panic-public-key` instead.
    - The harness never holds a KMS delegate key; its own pulls and clears sign through the
      `sysio@active` member while `sysio` holds the bootstrap key.
28. **Permission RAM** — `sysio::setacctram({account:"sysio.andon", ram_bytes:<current limit + 10688>})` —
    `[sysio@active]`. `setacctram` sets an absolute limit, so the tooling reads the account's current
    `ram_quota` and adds the grant. Fund the native permission and link rows before creating them: the
    chain bills them to `sysio.andon`, and the contract deployment's RAM gift covers code/ABI only.
    The 10688 bytes are the 10400 the two permissions, their delegates and the `pull` / `clear` links
    need, plus 288 for the two `permission_link_object` rows of the account-creation links: each row
    bills 144 bytes (40 fixed + 3 indices × 32, aligned to 16).
29. **Delegate and link each action**, first `pull`, then `clear`. For each `permission`:
    - `sysio::updateauth({account:"sysio.andon", permission, parent:"active", auth:{threshold:1,
      keys:[], accounts:[{permission:{actor:"andon.panic",permission:"active"},weight:1},
      {permission:{actor:"sysio",permission:"active"},weight:1}]}})` — `[sysio.andon@active]`.
      Sort the authority's accounts by chain name value when substituting a production panic account.
    - `sysio::linkauth({account:"sysio.andon", code:"sysio.andon", type:permission,
      requirement:permission})` — `[sysio.andon@active]`.

    After both permissions exist, link the account-creation actions to them, first `pullacct`, then
    `clearacct`, with no new permission:
    `sysio::linkauth({account:"sysio.andon", code:"sysio.andon", type:"pullacct", requirement:"pull"})`
    and `sysio::linkauth({account:"sysio.andon", code:"sysio.andon", type:"clearacct",
    requirement:"clear"})`, each `[sysio.andon@active]` (the clio equivalents are
    `set action permission sysio.andon sysio.andon pullacct pull` and `... clearacct clear`).

The panic account signs with its own key but declares `[sysio.andon@pull]` for `pull({reason})` and
`[sysio.andon@clear]` for `clear({note})`; the same permissions authorize `pullacct({reason})` and
`clearacct({note})`. Governance is also delegated in both authorities and retains
control through the parent `active` permission. Inspect both authorities and action links with
`clio get account sysio.andon` before traffic begins.

Privileged `sysio.synd` automatically pulls on a custody shortfall using the existing
`sysio.andon@active` permission; it needs no puller registration. Changing the panic delegate through
`updateauth` does not revoke that privileged inline path. Neither `sysio.andon`'s owner nor its active
authority is replaced by this setup.

## Stage 10a — Bond rulings (`sysio.bond`)
`sysio.bond::rslvvalid(request_id)` and `rslvinvalid(request_id)` rule a request. Like the emergency
stop, they are authorized with native `sysio::updateauth` and `sysio::linkauth`: the contract requires
its own account, and each ruling has a native permission the judge account and governance both satisfy.

**Companion requirement:** deploy the `sysio.bond` contract whose rulings require `sysio.bond` rather
than `sysio`. Against the earlier contract these permissions exist but a ruling signed through them is
refused. `ClusterBuildDefaults` implements the sequence below; its bond steps declare the linked
`sysio.bond@rslvvalid` and `@rslvinvalid` permissions.

29a. **Judge account** — `sysio::newaccount({creator:"sysio", name:"bond.judge", owner:<judge key>,
    active:<judge key>})` — `[sysio@active]`. It gets no resource grant: the rulings are billed to
    `sysio.bond`. No WIRE is transferred to it. Whoever holds the judge key can rule any request VALID
    or INVALID, and keeps that reach after the governance handoff. The cluster tooling takes it from
    `--judge-public-key` (`judgePublicKey` in a build-options document). When none is named, a
    cluster with `signatureProvider.kms` adopts or creates a K1 key in KMS by its alias, and any
    other cluster falls back to its initial key (`DEV_K1`). Against external outposts the key is
    required without KMS, and with it `signatureProvider.kms.judgeSignerArn` and
    `delegateKeyAdminArn` are; `DEV_K1` is always refused **(production: the judge's hardware or
    multisig key)**. Its KMS key policy, bootstrap-role needs and the alternative of naming the key
    (`--judge-public-key`) are the panic key's (step 27), with `judgeSignerArn` as the signer; the
    harness's own rulings sign through `sysio@active`.
29b. **Permission RAM** — `sysio::setacctram({account:"sysio.bond", ram_bytes:<current limit + 10400>})` —
    `[sysio@active]`, read and added as in step 28.
29c. **Delegate and link each ruling**, first `rslvvalid`, then `rslvinvalid`. For each `permission`:
    - `sysio::updateauth({account:"sysio.bond", permission, parent:"active", auth:{threshold:1,
      keys:[], accounts:[{permission:{actor:"bond.judge",permission:"active"},weight:1},
      {permission:{actor:"sysio",permission:"active"},weight:1}]}})` — `[sysio.bond@active]`.
      Sort the authority's accounts by chain name value when substituting a production judge account.
    - `sysio::linkauth({account:"sysio.bond", code:"sysio.bond", type:permission,
      requirement:permission})` — `[sysio.bond@active]`.

The judge account signs with its own key but declares `[sysio.bond@rslvvalid]` or
`[sysio.bond@rslvinvalid]`. Governance is delegated in both authorities and retains control through
the parent `active` permission, so it can rule, replace the judge or remove the delegation. The two
permissions are separate, so the two rulings can be given different authorities. `setconfig` stays
`[sysio@active]`.

Under the native rules a permission can rewrite itself, so the judge can change the authority of the
ruling permission it satisfies, add permissions beneath it and re-link or unlink that ruling. It cannot
reach any other action. Governance reverts any of it through `sysio.bond@active`; read both authorities
and links with `clio get account sysio.bond` after any change of judge. The same holds for the panic
account and its `sysio.andon` permissions.

## Stage 11 — Outpost deploys, then registry + syndication configuration
The ETH and SOL outposts deploy here (chain-side, not depot actions): anvil starts (instamine), the Ethereum
outpost contracts deploy (`OPP`, `OPPInbound`, `OutpostManager`, `SyndicationPool`, `BAR`, plus the
`liqEth` suite) and the tooling verifies the `SyndicationPool` configuration and
the panic account's pause role, turns on tracked node commitments (`BAR.enableTrackedNodeCommits()`, called
through `OutpostManager.execute`; one-way, and only once the depot contracts that handle `NODE_OWNER_REG_V2`
are deployed **(production: a separate governance call after that depot upgrade)**), then anvil switches to interval mining; solana-test-validator starts with all
four wire-solana programs at genesis (`liqsol_core` hosts the OPP outpost), the liqsol surface is stood up by
wire-solana's own `init-*` scripts, and the OPP PDAs are initialized with the native-SOL token binding and
precision. These deploys produce the artifact files (`outpost-addrs.json`, `liqeth-addrs.json`) the registry
rows below read their chain-side addresses from; in external-outpost mode the same records (and
`sol-mock-mints.json`, when the config carries mints) are written from the trusted
`--external-outpost-config` values instead. Production registers the canonical
contract/mint addresses via the same shapes.

29d. **Depot identity** — `sysio.chains::setdepotid({chain_id})` — `[sysio.chains@active]`, before any
    `sysio.authex::createlink`, whose wallet proofs are bound to it. `chain_id` is computed from the rendered
    genesis and must equal the node's `get_info` chain id. The contract accepts it only in the epoch-0 window and
    writes it once.
30. **Chains** — `sysio.chains::regchain({kind, code, external_chain_id, name, description, outpost})` —
    `[sysio.chains@active]`, one per chain (registered ACTIVE; there is no separate `activchain`). `outpost`
    is left empty here and filled by `setoutpost` in Stage 12:

| `kind` | `code` | `external_chain_id` | `name` | `description` |
|---|---|---|---|---|
| `CHAIN_KIND_WIRE` | `slug("WIRE")` | `0` | `Wire (depot)` | the WIRE depot chain itself |
| `CHAIN_KIND_EVM` | `slug("ETHEREUM")` | `31337` **(cluster anvil; production: real EVM id)** | `Ethereum (anvil)` | local anvil EVM chain |
| `CHAIN_KIND_SVM` | `slug("SOLANA")` | `0` | `Solana (test-validator)` | local solana-test-validator |

31. **Tokens** — `sysio.tokens::regtoken({kind, code, symbol_name, description, precision, address})` —
    `[sysio.tokens@active]`, one per token (registered ACTIVE; no separate `activtoken`). `precision` is `9`
    for NATIVE/LIQ tokens and `6` for the ERC-20/SPL stablecoins (their chain-native decimals). `address =
    {kind, address}`; NATIVE leaves `address` empty; non-native carries the chain-side contract bytes (hex,
    `0x` stripped) when the deploy artifact provides them, and is empty otherwise:

| `kind` | `code` | `symbol_name` | `precision` | `address` source |
|---|---|---|---|---|
| `TOKEN_KIND_NATIVE` | `slug("WIRE")` | `Wire` | `9` | empty |
| `TOKEN_KIND_NATIVE` | `slug("ETH")` | `Ether` | `9` | empty |
| `TOKEN_KIND_LIQ` | `slug("LIQETH")` | `Liquid ETH` | `9` | deployed LiqETH EVM address **(runtime)** |
| `TOKEN_KIND_ERC20` | `slug("USDC")` | `USD Coin` | `6` | `MockUsdc` from `outpost-addrs.json` when present (the local deploy no longer ships one, so empty) |
| `TOKEN_KIND_ERC20` | `slug("USDT")` | `Tether USD` | `6` | `MockUsdt` from `outpost-addrs.json` when present (likewise empty locally) |
| `TOKEN_KIND_NATIVE` | `slug("SOL")` | `Sol` | `9` | empty |
| `TOKEN_KIND_LIQ` | `slug("LIQSOL")` | `Liquid SOL` | `9` | LIQSOL mint from `sol-mock-mints.json` when present |
| `TOKEN_KIND_SPL` | `slug("USDCSOL")` | `USDC (Solana)` | `6` | USDC mint from `sol-mock-mints.json` when present |
| `TOKEN_KIND_SPL` | `slug("USDTSOL")` | `USDT (Solana)` | `6` | USDT mint from `sol-mock-mints.json` when present |

32. **Chain-token bindings** — `sysio.tokens::regctok({chain_code, token_code, contract_addr, is_native})` —
    `[sysio.tokens@active]`, one per binding (no separate `activctok`). Exactly one `is_native:true` per chain;
    non-native bindings carry the same chain-side address bytes as their token row (empty when unavailable):
    `(WIRE,WIRE,native)`, `(ETHEREUM,ETH,native)`, `(ETHEREUM,LIQETH)`, `(ETHEREUM,USDC)`, `(ETHEREUM,USDT)`,
    `(SOLANA,SOL,native)`, `(SOLANA,LIQSOL)`, `(SOLANA,USDCSOL)`, `(SOLANA,USDTSOL)`.

33. `sysio.swap::setconfig({fee_authority:"sysio", system_token:{sym:"9,WIRE", contract:"sysio.token"}})` —
    `[sysio.swap@active]` — the depot-local AMM's fee authority and system token. `sysio.swap` trades on the
    depot only; it has no outpost participation and emits no OPP attestations.
34. **Shadow liq symbols** — `sysio.liq::create({sym, chain_code, token_code})` — `[sysio.liq@active]`, one per
    registered liq token: `{sym:"9,LIQETH", chain_code:slug("ETHEREUM"), token_code:slug("LIQETH")}` and
    `{sym:"9,LIQSOL", chain_code:slug("SOLANA"), token_code:slug("LIQSOL")}`. Syndicated outpost custody is
    minted 1:1 into these symbols.
35. **Underwriting + syndication rules:**
    - `sysio.bond::setconfig({hold_bps:1000})` — `[sysio.bond@active]` — the hold bond, in bps of a request's
      covered amount (the contract default, set explicitly).
    - `sysio.synd::setconfig({...})` — `[sysio.synd@active]`, one per shadow pair (`ETHEREUM/LIQETH`,
      `SOLANA/LIQSOL`). A pair with no row releases no syndication and accepts no desyndication:

| Field | Value | Notes |
|---|---|---|
| `synd_fee_bps` / `desynd_fee_bps` | `0` / `5` | Syndication is always free. Desyndication takes floor(quantity × 5 / 10000) + desynd_fee_flat to recover external-chain gas for BOTH round-trip legs. A lone Ethereum round trip measured ≈507k gas; Solana measured 9k–104k lamports. Break-even sizing assumes a syndication of min_desyndicate. |
| `synd_burst` / `synd_refill` | `1000000000000000` / `ceil(1000000000000000 / <chain's epoch duration>)` | one million tokens at 9 decimals per bucket. `sysio.synd` adds the refill once per elapsed second, capped at the burst; the tooling derives each pair's refill from the minimum consensus epoch duration of the pair's chain (`outpostEpochDurationSec`), so one minimum of that chain restores a full burst: `16666666666667` per second (≈16,667 tokens) at the Ethereum default of 60 s, `33333333333334` per second (≈33,333 tokens) at the Solana default of 30 s **(cluster)** |
| `desynd_burst` / `desynd_refill` | `1000000000000000` / `ceil(1000000000000000 / <chain's epoch duration>)` | likewise — the refill per second |
| `window_sec` | `900` (`--syndication-challenge-window-sec`; flows pin `60`) | challenge window before `sysio.bond::approve` can succeed **(cluster; production: longer)** |
| `bounty` | `0` | bounty posted on each envelope's `sysio.bond` request |
| `challenge_extra` | `1000000000` | one token charged to a challenger on top of the hold bond (the contract refuses `0`) |
| `min_desyndicate` | LIQETH: `100000000`; LIQSOL: `50000000` | Gross return floor, 0.1 ETH / 0.05 SOL at depot precision (9 decimals). |
| `desynd_fee_flat` | LIQETH: `5000000`; LIQSOL: `100000` | Flat charge, 0.005 ETH / 0.0001 SOL; must be strictly below min_desyndicate. |

Outpost minimum syndications are configured separately: 0.005 liqETH (5,000,000 depot units)
and 0.0025 liqSOL (2,500,000 base units), each 1/20 of the pair’s gross return floor.
`desyndicate(holder, quantity, max_fee)` caps the charge before funds move; callers derive
the cap from `quotedesynd` or the live pair row.

The tooling then verifies that every shadow symbol is at the depot frame's precision and that each
`(chain, token)` pair is an active `TOKEN_KIND_LIQ` token with an active binding (otherwise `sysio.msgch`
drops every `SYNDICATE_LIQ` of the pair).
37b. **Launch-data (LCO) import — only with `--ethereum-bootstrap-json-file` / `--solana-bootstrap-json-file`.**
    Each outpost's frozen pre-launch export is replayed inside the epoch-0 window, per chain:
    - `sysio.synd::importsynd({chain_code, token_code, credits})` — `[sysio.synd@active]`, 50 credits a push —
      each staker's principal at depot precision, keyed by its pubkey (EVM 33-byte compressed, SVM ed25519);
    - `sysio.dclaim::importseed({chain, credits})` — `[sysio.dclaim@active]`, 500 credits a push — each
      address's pretokens as WIRE, one pretoken per WIRE;
    - `sysio.liq::regliqpool({...})` — `[sysio.liq@active]` — the chain's pool: booked custody less every
      imported position as the liq side (on Solana exactly the export's `initialChainAmount`, the purchased
      principal; custody slack is never minted, and the booked principal must not exceed `backingAvailable`),
      `liq × native price ÷ highest tranche price` as the WIRE side (drained from the `sysio` treasury), the
      caller's tuning.
    Then `sysio.token::transfer` funds `sysio.dclaim` with every claim from the configured account, the
    claims and positions on the depot are reconciled against the plan (`sysio.synd::parked` holds exactly the
    positions whose pubkey has no `sysio.authex::links` row, and each linked account holds exactly the
    positions linked to it), `sysio.dclaim::importdone` and (unless the mock import follows)
    `sysio.synd::importdone` seal the imports, and a verify checks each imported shadow's outstanding equals
    its booked custody. Each export is checked before anything runs: a Solana export must hash to its
    `allocationHash`, its `initialChainAmount` must equal its wallets' purchased liqSOL, its
    `backingAvailable` must be `poolBalance − unreportedLiqsolYield`, and against external outposts its
    `programId` must be the targeted program; an Ethereum staker's pubkey must be its address's key; no
    export list may name an address twice; every row's `totalPretokens` and every declared total must add
    up (on Solana `poolPretokens` and `totalPretokensSold` included); and each pool must meet `sysio.swap`'s
    own limits (seeds below 10^15, a share left for the creator). The claims, the T5 allotment and the
    node-owner commitments must fit the 1,000,000,000 WIRE supply, or the bootstrap is refused before it
    starts. Before the first import write, the funding account must hold every claim, `sysio` must keep its
    T5 allotment and node-owner commitments, and no imported shadow may have supply yet. Placeholders stand
    in for unset prices, tuning, the Ethereum booked custody and the funding account; external outposts
    refuse them.
    **(production: real exports and real values only.)**
36. **Mock data — local `create` and opted-in flows only; refused against external outposts.** Both run inside the epoch-0 window:
    - `--enable-mock-liq-pools`: `sysio.liq::regliqpool` × 2 — `[sysio.liq@active]` — a `LIQETHP` / `LIQSOLP`
      yield pool per shadow on `sysio.swap`, each seeded with `10000000000` shadow and `10000000000` WIRE base
      units, fee `500` (5 %), 30 s conversion horizon, 500 bps depth cap (`sysio.swap::setyield` refuses a cap above the fee, and 5 % sells a flow's reported yield in one tick), clip floor `1000`.
    - `--enable-mock-syndication-import`: `sysio.synd::importsynd` × 2 — one parked `100000000000` (100-token)
      position each of LIQSOL (ED key) and LIQETH (EM key) for an unlinked mock bonder — then
      `sysio.synd::importdone`, and a verify that both are parked with no custody mismatch.
    - `--enable-batch-operator-underwriting` with `--enable-mock-syndication-import`: one more
      `sysio.synd::importsynd` per FUNDED bootstrap batch operator (the first
      `batchOperatorUnderwriting.fundedOperatorCount` in label order, default all) per shadow — `100000000000`
      each of LIQSOL to the operator's ED key and LIQETH to its EM key, liquid in its linked account — before `importdone`. Because those
      keys exist only after operator provisioning, the import, its verify and the custody backing then run after
      Stage 12's provisioning instead, still inside the epoch-0 window. The option also runs the
      `batch_operator_plugin` underwriter role on each operator's node. For these OPP requests the
      issuer is privileged `sysio.synd`, so `bonds` rows bill the `sysio` pool and the operator needs
      no extra bond-row RAM grant. Only the mock import is a dev/test setup;
      the underwriting role also works with real liquid shadow balances.
    - With either flag, or a launch-data import against local outposts, outpost custody is then funded (Solana
      pool ATA, Ethereum `SyndicationPool`) to back all outstanding shadow.
    - A shadow whose pool the launch-data import seeds gets no mock pool.

## Stage 12 — Operator provisioning + first epoch
The genesis-replacing real producer schedule is already live. NOTHING here uses `forcereg`.

Automatic syndication underwriting is a separate opt-in from OPP delivery.
Enable `--enable-batch-operator-underwriting` when creating the depot, select the
per-token caps (the defaults cover LIQSOL and LIQETH), and supply liquid shadow LIQ to the
operators. The runtime role does not depend on mock imports. See
[underwriting operations](syndication-underwriting-operations.md) for configuration,
capital requirements, deployed-node recovery, and verification.

37. `sysio.chains::setoutpost({code, outpost})` — `[sysio.chains@active]` — writes each outpost chain's remote
    addresses once the daemon artifacts are published: `ETHEREUM` gets `opp_addr` = `OPP` and
    `opp_inbound_addr` = `OPPInbound` (from `outpost-addrs.json`); `SOLANA` gets the `liqsol_core` program id
    in `opp_addr` alone (`sysio.chains` rejects an SVM row that fills the role-specific fields). Must precede
    any operator daemon start: a batch operator skips a chain whose addresses are unset.
38. **Operator accounts** — `sysio::newaccount({creator:"sysio", name:<label>, owner:<operator's generated
    K1>, active:<same>})` — `[sysio@active]` — one call per batch operator, accounts `batchop.a/b/c` (3)
    **(cluster count)**. The account takes `newaccount_ram` from the `sysio` pool and nothing else: no
    node owner sponsors it and no resource policy is issued. Each operator carries its OWN
    runtime-generated identity: a unique WIRE K1 (the account key — imported into the kiod wallet so
    `<account>@active` can sign, or, when KMS custodies it, registered with `WireClient.addSigner` so the
    harness signs `<account>@active` through sdk-core and a remote `KMS::Sign`; kiod never holds it), an
    ETH key (EM), and a SOL key (ED25519).
    - SOL-side (not a depot action): each batch operator's ED keypair is airdropped **100 SOL** — its daemon
      pays the fees on every `epoch_in` delivery, one per epoch the depot-paced chain advances. ETH-side: every operator's random EM address
      starts at zero on the run anvil and is funded through `anvil_setBalance`
      (`WireOperatorProvisioningTool.planEthereumFunding`, one Step per operator) under every provider.
39. **Operator chain links** — `sysio.authex::createlink({chain_kind, account:<operator>, sig, pub_key,
    nonce})` — `[<operator>@active]` — per operator, one EVM link + one SVM link (signed by the operator's own
    active authority over a nonce'd message; **not** `recordlink`). `sig` is the linked key's signature of two
    lines, `WIRE message` and that message's digest as 64 lowercase hex characters; an EM key signs them as an
    EIP-191 message, an ED key as plain bytes. The depot write is signed by kiod — or,
    when the operator's K1 lives in KMS, by the `SignerProvider` registered with `WireClient.addSigner`
    (`ECDSA_SHA_256` as `MessageType=DIGEST` over the 32-byte signing digest, low-S normalised, the recovery
    id found against the pinned key), through sdk-core with the same irreversibility wait. The cluster OIDC
    role signs through `provision-aws-oidc.sh`'s `KmsUseKey` grant: `kms:GetPublicKey` and `kms:Sign` only
    through an alias under `alias/wire/<account>/` named in the request, on a multi-Region `SIGN_VERIFY`
    key of spec `ECC_SECG_P256K1` or `ECC_NIST_EDWARDS25519`. That grant does not reach a delegate key
    (steps 27 and 29a), whose key policy gives the account root no `kms:Sign`:
    - EVM (`chain_kind = CHAIN_KIND_EVM`, 2): `pub_key` = the operator's `PUB_EM_*` — its random EM key
      (or its KMS-custodied key, whose link signature is produced by a remote `KMS::Sign` through
      `keyPairUtils.ethereumSigner` — `KMSClientProvider.createSigner`, the harness's own ethers
      signer over the cached per-region KMS client). The link is what sweeps a pre-funded
      operator's parked launch import credit into its own `sysio.liq` balance.
    - SVM (`chain_kind = CHAIN_KIND_SVM`, 3): `pub_key` = the operator's ED25519 key (the same key its
      daemon's `--signature-provider` signs Solana txs with) — its random key, or its KMS-custodied key,
      whose link proof is a remote `KMS::Sign` (`ED25519_SHA_512` over the raw payload) through
      `keyPairUtils.solanaSigner`.
40. `sysio.opreg::regoperator({account:<operator>, type, is_bootstrapped})` — `[sysio.opreg@active]`:
    - batch operators: `type:OPERATOR_TYPE_BATCH`, `is_bootstrapped:true` (skip collateral; immediately
      AVAILABLE). A batch operator's registration serves no chain yet.
    Then, per batch operator, `sysio.opreg::joinchain({account:<operator>, chain_code})` —
    `[<operator>@active]` — once per outpost chain (`ETHEREUM`, then `SOLANA`): the membership row in
    `sysio.opreg::servchains` becomes `SERVING`, so that chain's schedule can seat the operator. It needs the
    operator's `sysio.authex` link for the chain's kind (step 39). A chain's schedule seats only ACTIVE batch
    operators SERVING it, and the batch operator plugin relays only the chains the operator serves.

The OPP debugging server + daemon deploy artifacts (ETH ABIs with embedded addresses, SOL program id + IDL)
are prepared just before the provisioning above; the operator nodeop daemons start here — chain-side
infrastructure, before the first epoch. The preparation refuses an outpost build the daemons would refuse to
boot on: an `OPP` ABI without the `pendingOutbound()` view (an outpost version requirement), or a `liqsol_core`
IDL whose `OutboundMessageBuffer` and `LatestOutboundEnvelope` layouts do not place `attestation_count` and
`epoch_index` at the fixed offsets the relay decodes, or without `EpochDeliveries.deliveries` records carrying an
`operator` key (a check of the relay's decode surface, not of an outpost version).

Each batch operator's relay pushes, as `<operator>@active`: `sysio.msgch::deliver`, `sysio.msgch::chkcons`,
`sysio.msgch::reportqueue` (its report of the outpost's outbound backlog; reports from a strict majority of the
seats of the chain's group on duty, or of its next group (the window's, or the group a fixed schedule announced), give the
chain traffic), `sysio.chalg::chkdispute`,
`sysio.epoch::tickeconomy`, `sysio.swap::tickyield`,
`sysio.liq::queueyield`, and `sysio.kicker::kick` while the plugin's kick crank is on (`--batch-kick-crank`, on by
default). The bootstrap links none of them, so `<operator>@active` authorizes them all; an operator whose
`@active` a `linkauth` restricts must let it authorize every one of these actions, or `batch_operator_plugin`
refuses to start.

41. `sysio.epoch::schbatchgps({chain_code})` — `[sysio.epoch@active]` — once per outpost chain: initialize
    the chain's batch-operator groups from the ACTIVE batch operators SERVING it (the bootstrapped ones, all
    joined in step 40). The tooling then writes `<cluster-path>/wire-opreg-bootstrap.json` (not a depot
    action): the cluster's label and AWS account, the bootstrapped operator roster with public keys, and
    each chain's schedule and epoch duration — see [`outpost/README.md`](outpost/README.md). Local outposts
    are then seeded with their own chain's schedule before the first envelope (chain-side, not depot
    actions): Ethereum `OPPInbound.installInitialRoster` replaces the provisional roster with the `ETHEREUM`
    window, and Solana `opp_bootstrap` seeds the outpost's operator registry from the `SOLANA` window.
    External outposts are seeded by their own operators.
42. `sysio.msgch::bootstrap({})` — `[sysio.msgch@active]` — the network genesis: every active outpost
    chain's genesis advance (its epoch 0 → 1), each chain starting its own consensus epoch 1. It runs after
    every chain's `schbatchgps`, which a chain's genesis advance requires. An outpost activated after the
    network genesis starts its epoch 1 with `sysio.msgch::bootchain({chain_code})` — `[sysio.msgch@active]` —
    instead, once its own `setconfig` and `schbatchgps` have run.

---

## Chain & node configuration (genesis + nodeop)
Not on-chain actions, but the remaining config the tooling sets so the picture is complete.

### `genesis.json` — `initial_configuration` (CPU limits are wire-sysio's own defaults, 200k/150k; NET and CPU share the 0.1% usage target)
| Field | Value | Field | Value |
|---|---|---|---|
| `initial_key` | `DEV_K1_PUBLIC_KEY` | `min_transaction_cpu_usage` | `100` |
| `initial_finalizer_key` | `DEV_BLS_PUBLIC_KEY` | `max_transaction_lifetime` | `3600` |
| `max_block_net_usage` | `1048576` | `max_inline_action_size` | `524287` |
| `target_block_net_usage_pct` | `10` | `max_inline_action_depth` | `10` |
| `max_transaction_net_usage` | `524288` | `max_authority_depth` | `10` |
| `net_usage_leeway` | `500` | `max_block_cpu_usage` | `200000` |
| `target_block_cpu_usage_pct` | `10` | `notify_cpu_stipend` | `100` |
| `max_transaction_cpu_usage` | `150000` | | |

### nodeop arguments & topology
- Extra args (every node, every phase — the ini is read by both launch forms, so only phase-independent
  values live there): `vote-threads = 4`, `connection-cleanup-period = 15`, plus the topology-derived
  `max-clients` / `p2p-max-nodes-per-host` (the mesh size, not a fixed cap). HTTP is
  loosened for local tooling (`access-control-allow-origin/headers = *`, `verbose-http-errors = true`,
  `http-validate-host = false`), and dev clusters set
  `resource-monitor-not-shutdown-on-threshold-exceeded = true` (workstations routinely sit above the 90%
  disk threshold). API nodes carry the cluster-wide query-engine block (any set `read-mode` / `query-*`
  member of `ClusterConfig.queryEngine`) in their ini; nothing set means nodeop's and the plugin's own
  defaults.
- Deadlines are PHASE-SPLIT, and ride the nodeop argv rather than the ini (a CLI flag only wins when it is
  actually emitted, so an ini kv would resurrect a value the post-bootstrap form deliberately omits). The
  bootstrap spawn is permissive on every role — `max-transaction-time = -1`, `abi-serializer-max-time-ms =
  990000`, `http-max-response-time-ms = 990000` — because bootstrap pushes a dozen `setcode`s and a long tail
  of heavy setup through nodes that are also syncing. Post-bootstrap launches (`run`, and every emitted
  `start.sh`) drop `max-transaction-time` outright; only the non-public operator nodes (batch operators,
  whose HTTP surface serves their own co-located OPP daemon) retain the two `990000` timeouts —
  the public nodes (bios, producer, and API nodes) get neither, and nodeop's own defaults apply.
- Plugins — base: `net_plugin`, `chain_api_plugin`; producers add `producer_plugin`, `producer_api_plugin`;
  batch operators add `batch_operator_plugin`, `external_debugging_plugin`,
  `outpost_ethereum_client_plugin`, `outpost_solana_client_plugin`, `cron_plugin` (`underwriter_plugin` has
  been removed from wire-sysio). `trace_api_plugin` is CONDITIONAL: a LOCAL cluster keeps it on
  every role (the harness reads traces off `producer[0]`), while the production-shaped
  `create-external-config` tree drops it from the bios / producer nodes — operator nodes are non-public and
  retain it everywhere. API nodes: base + `query_engine_plugin`, plus `trace_api_plugin` in every deployment
  kind (they are the chain-read surface, like the standalone `create-api-node` artifact); never
  `producer_api_plugin`.
- Ports: every daemon default is a PREFERENCE — the bind resolver claims it only when free, otherwise an
  ephemeral free port (parallel-run safe; the resolved set persists in `cluster-config.json::bind`). Defaults
  live in `10500–11999`, above agave's reserved `8000–10000` band (a solana-test-validator binds implicit
  sockets there regardless of flags): bios nodeop HTTP `10788` / P2P `10776`; kiod `10890`; anvil `10545`;
  solana RPC `10899` (websocket = RPC+1; `10900` deliberately unassigned), faucet `10990`, gossip `11000`,
  `--dynamic-port-range` windows from `12000` (64 ports wide); debugging server `10991`. Producer and
  operator nodeop HTTP/P2P ports have NO fixed defaults — each pair is claimed dynamically at resolve time.

---

## Notes
- **Account creation order is RAM-driven:** only `sysio.roa`/`sysio.acct` are created before ROA (Stage 2);
  EVERY other account — producers included — is created after `system` + `activateroa` (Stage 5) so
  `system::native::newaccount` gifts its RAM from the pool (finite). Creating any account earlier (bios
  `newaccount`, pre-pool) would leave it unlimited, and `setsyscode`'s `giftram` rejects non-finite accounts.
- **Raw deploys:** `bios` then `system` (both on `sysio`), and `sysio.roa`. `system` is raw (not **sys**)
  because `setsyscode`'s `giftram` cannot self-target the `sysio` pool account.
- **Genesis vs. handoff keys:** genesis runs on `DEV_K1` (block signer) + `DEV_BLS` (finalizer) — the bios
  node. `setfinalizer` (Stage 1) switches finality to each producer account's BLS key — the hosting
  node's own BLS for a node's sole producer, a per-account key on a shared node (the keys each
  account later registers with `regfinkey`, step 23), and `setprodkeys` (Stage 5) switches
  production to the producer nodes' generated K1 keys — the same node K1s the producer accounts are keyed
  with and register with `regproducer`. Batch operators carry their own per-operator generated K1s.
  `DEV_K1` remains only as `sysio`'s owner/active key and, when no key is named for them, the
  delegate accounts' (`andon.panic`, `bond.judge`); production replaces all of these with
  real keys / msig, and the governance handoff replaces `sysio`'s with `sysio.nodes@active`.
- **`activateroa` sizing:** the bootstrap passes `total_sys = ROA_TOTAL_SYS = 75496.0000 SYS` and
  `bytes_per_unit = ROA_BYTES_PER_UNIT = 104` (both from `Constants.ts`). Per the asset-amount semantics in the
  RAM model above, that is `754,960,000 × 104` ≈ 78.5 GB of total RAM, not `75496 × 104`.
- **Registered ACTIVE, not activated:** `regchain`/`regtoken`/`regctok` seed their rows ACTIVE at
  bootstrap; there are no `activchain`/`activtoken`/`activctok`/activation actions in the sequence.
- **Execution-order vs. stage grouping:** the stages above follow the tooling's execution order
  (`ClusterBuildDefaults.compose`). Process bring-up interleaves around them: kiod, the wallet + generated
  node keys, and the bios + producer nodeop processes precede Stage 1; the ETH/SOL outpost deploys (Stage 11
  lead-in) run after the emergency-stop arming (Stage 10); the OPP debugging server + daemon artifacts are prepared just
  before Stage 12's provisioning; and the operator nodeop daemons start between `joinchain` and
  `schbatchgps`. The hard dependencies are
  unchanged: ROA active before any `setsyscode`; `seteconomy` and `setemitcfg` before `initt5` before `bootstrap`; the outpost
  deploy artifacts before the registry rows that embed their addresses.
