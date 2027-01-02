# Wire E2E Tests

End-to-end cluster harness and flow suites for the WIRE blockchain (OPP flows
across the WIRE depot and the Ethereum + Solana outposts).

**Binding companions to this file:**

- [`STYLE.md`](STYLE.md) — the repo's style guide. The "Orchestration Model",
  "Timing Budgets", "Ports & Parallel Runs", and "Naming Standards" sections
  are load-bearing for ALL new code; read them before designing anything.
- `wire-platform-manifest/.claude/rules/*.md` — authoritative cross-repo rules
  (injected by hook). Where this file summarizes one, the rule file wins.

## Package Manager

**pnpm** (`packageManager` field pins the version). Node `>=24.9` required —
NOT a preference. Below it, `require(ESM)` on `yargs` fails and **every jest
suite that reaches the `@wireio/cluster-tool` barrel dies at import**, so those
suites report as failing without ever running a test. A local "pre-existing
failure" on an older Node is therefore not evidence about the code.
Never use `npm` or `yarn`.

## Build & Test

```bash
pnpm install               # links workspace + sibling-repo packages
pnpm build                 # tsc -b project references (incremental)
pnpm test                  # build + jest across all 11 jest projects + every test:unit
pnpm --filter @wireio/cluster-tool test    # harness unit tests only
pnpm clean                 # remove lib/ + tsbuildinfo everywhere

# Run ONE flow — ALWAYS via the canonical runner (never invoke the flow
# executable or `pnpm --filter <pkg> test` directly in a session; see
# wire-platform-manifest/.claude/rules/run-flows-via-canonical-scripts.md):
node scripts/run-flow.mjs flow-operator-collateral-deposit \
  --cluster-path    /tmp/wire-flow \
  --wire-build-path <wire-sysio>/build/debug \
  --ethereum-path   <wire-ethereum> \
  --solana-path     <wire-solana>

# ...and EVERY live run is watched by the canonical heartbeat monitor,
# armed directly via a background Monitor (one instance per run):
node scripts/flow-heartbeat-monitor.mjs --cluster-path /tmp/wire-flow
```

A flow exits `0` iff every Report step succeeded. Under the hood the runner
resolves the flow name, validates the three sibling-repo paths, wires the
`WIRE_*` env vars, and drives the package's `test` script (which executes the
built `lib/index.js`). The e2e gate
(`wire-platform-build-system` → `run-flows.mjs`) discovers every `flow-*`
package with a `test` script dynamically and runs them through a work-stealing pool
(`FLOW_MAX_CONCURRENCY`); never special-case one flow's environment there —
and never hand-invoke that pool locally.

## @wireio dependency updates (release-triggered)

- `scripts/update-wireio-deps.mjs` updates every `@wireio/*` range this repo
  declares — origin-agnostic (the dep list is assembled dynamically by
  scanning every `package.json`; no pre-existing package list), each package
  to ITS OWN npm `latest`, range operators preserved, `workspace:*`
  untouched, `resolutions` covered. It writes the working tree by default on
  any branch, locally or in GHA; `--dry-run` previews without writing (exit 2
  when updates exist) in human-readable form, or as one JSON document with
  `--json`.
- `.github/workflows/update-wireio-deps.yaml` runs it on the
  `wire-libraries-ts-release` repository_dispatch (fired by that repo's
  tag-release on stable releases) and on manual `workflow_dispatch` (optional
  `reason` input): `gh workflow run update-wireio-deps.yaml -f reason=…`.
  Because bot-authored PRs trigger no workflow runs in this repo, the
  workflow gates the updated ranges ITSELF (the ci.yaml install+build+test
  sequence, in a read-only job) before its write-scoped job opens a NEW
  `chore/update-wireio-deps-<timestamp>-<pkgs>` branch + PR with reviewers
  assigned (jglanz + bearcubsvet).
- A red `update-and-gate` run here is the ONLY failure signal (the
  wire-libraries-ts release itself is unaffected); its jest output is uploaded
  as the `update-gate-junit` artifact. A legitimately failing gate means the
  updated packages break this repo — fix that first; the next dispatch or
  manual run opens a fresh PR.
- This repo's own release flow: `prepare-release.yaml` REFUSES to run while a
  `release/prep-v*` PR is still open (one release in flight at a time), and
  `tag-release.yaml` auto-triggers when a release PR merges —
  `workflow_dispatch` remains the manual/recovery path for both.
  `tag-release.yaml` builds the `ql-tool-app` installers (`package-app` matrix:
  Linux AppImage + deb, macOS dmg arm64 + x64, Windows nsis; unsigned) before the
  `release` Environment gate, publishes every non-private package to npm
  (`ql-shared` and `ql-tool-cli` included), and attaches the installers to the
  GitHub release. `gh workflow run tag-release.yaml --ref <branch> -f dry_run=true`
  runs the same flow on that branch without the Environment gate and changes
  nothing: npm publish runs with `--dry-run`, and the tag and release are only
  reported (the installers stay as the run's `ql-tool-app-*` artifacts).

## Monorepo Structure

pnpm workspaces (no nx/turbo/lerna). All packages under `packages/`:

| Package | Purpose |
|---------|---------|
| `cluster-tool` (`@wireio/cluster-tool`) | THE core library: orchestration engine (PhaseGroup → Phase → Step → Report), process managers, chain clients, config/bind resolution, Steps palette, flow substrate (`FlowCLI`/`FlowScenario`), CLI |
| `cluster-tool-shared` (`@wireio/cluster-tool-shared`) | Zod schema-first persisted shapes (`ClusterConfig`, `BindConfig`, `ClusterState`, `SignatureProviderConfig`, `ExternalOutpostConfig`, `ExternalClusterConfig`, `ChainTokenAmount`, `QueryEngineConfig`, `EthereumReadConfirmationConfig`, `WireOpregBootstrap`) and wire envelopes (`JsonRPCProtocol` + the JSON-RPC 2.0 response envelope) behind the generic `SchemaCodec` (validate-both-ends serialize/deserialize), plus `JsonRPCTransport` — the ONE JSON-RPC-over-HTTP pipeline the debugging and query-engine clients share |
| `flow-*` (27 enabled packages) | One scenario each — standalone executables built on `FlowCLI.create(<Name>Scenario).run()`; batch-operator lifecycle, depot collateral, emissions, per-chain and depot-paced epochs, the fixed batch-operator schedule, node-owner NFT, yield, LIQ syndication and underwriting, emergency stop, and the account-creation freeze |
| `debugging-shared` / `debugging-server` / `debugging-client-shared` / `debugging-client-tool` / `debugging-client-tool-tui` | OPP debugging surface: shared types + storage paths + the storage key and checksum (`envelopeStorageKey`, `envelopeStorageChecksum`) + the OPP `AttestationCodec` (also used by `explorer-shared`), ingest server, RPC client, CLI, TUI |
| `test-app-server` | Fixture app server used by debugging tests |
| `ql-shared` (`@wireio/ql-shared`) | WIRE QL core for `query_engine_plugin` clients: protocol (schema 1.1), `QueryEngineClient` with server paging, values, `ResultView`/`QueryPager`, nine-format `ResultRenderer`, antlr-ng grammar tooling (generated by `scripts/generate-wql-types.mjs`), `SchemaCatalog`, profiles; Node-only stores under `@wireio/ql-shared/node` |
| `ql-tool-cli` (`@wireio/ql-tool-cli`) | WIRE QL command line `wql` / `wire-ql` (yargs; server paging `--page`/`--page-size`/`--offset`/`--limit`/`--all`, nine output formats, `profiles` / `history` / `saved` / `schema` commands, documented exit codes) and the Ink terminal workbench `wql tui` / `wire-ql-tui` (`src/tui/`, wql-owned); `type: module`, shipped as the esbuild ESM bundle `dist/bundle/wql.mjs` (TUI chunk lazy; `scripts/esbuild/filenamePlugin.cjs` keeps per-file logger categories); `test:unit` smoke-tests the bundle |
| `ql-tool-app` (`@wireio/ql-tool-app`) | WIRE QL desktop workbench (Electron, private): main (windows, menus, stores shared with `wql`), ONE query-host `utilityProcess` (ql-shared client on Node `fetch`, per-window `MessageChannelMain` ports, crash-loop-capped respawn), sandboxed preload bridge `window.wireQL`, React/MUI/Redux renderer (Monaco `wirequery`, TanStack grid); webpack bundles in `dist/app` (configs in `etc/webpack/`), `test:unit` builds them, `test:e2e` is Playwright `_electron` (`etc/playwright/`, specs in `tests/e2e/`, display under a lifetime watchdog), `package` is electron-builder (`etc/electron-builder/`; AppImage/deb/dmg/nsis) |
| `explorer-shared` (`@wireio/explorer-shared`) | Platform explorer library (read-only). Generic layer: one `ChainInspector.create(chain, …)` facade over private EVM / SVM / WIRE backends — `state` (views, program accounts, tables), `activity` over a `TimeWindow` (followed when it ends in the future; on Ethereum each block's receipts in one `eth_getBlockReceipts`, else one request per transaction, each transaction given only its own block's receipt, with `ActivityOptions.concurrency` requests in flight, default 4, a failed read of a block past the first one after the window ignored, a failed block or receipts read inside it raised after every earlier block's transactions, each transaction yielded as soon as it and every earlier one are ready), `transaction` decoded into one chain-neutral model (call tree, arguments, value, fee, events, errors); `ContractInterface` / `InterfaceResolver` load ABIs, IDLs and WIRE ABIs; `AddressBook` labels addresses wherever they appear, values included (`labelTransaction` / `labelState`), with each chain's built-ins (Ethereum precompiles, Solana programs and sysvars); `ListSlots` (a state list's used slots: blanks and a trailing run of identical sentinel records are empty), which the text renderer prints with their positions, counting the empty ones. Platform layer: `ClusterContractRegistry` (a cluster's contracts from `cluster-config.json`; each chain's node probed first, a cluster none of whose nodes answers refused and a silent chain listed from its records only, its readers refused by `assertEndpoint`; Ethereum proxies matched to any version of their recorded name's artifact by bytecode, else by functions — an address without code unbound — and their implementations labelled and bound, the outpost's derived accounts, wallets linked in `sysio.authex::links` labelled with their WIRE accounts), `OppEnricher` / `OppValue` (OPP envelopes, messages and attestations decoded inside arguments, via `debugging-shared`'s `AttestationCodec`), `PlatformActivity` / `PlatformTrace`, `OppFollower` (a transaction followed through OPP: the envelopes its data crossed in, matched to the destination's deliveries by `envelopeStorageChecksum`, via the cluster's `OppEnvelopeStore` and `OppDeliveryRoutes`); text and JSON `ExplorerRenderer`. Staking layer (network profiles, not clusters): `NetworkProfiles` / `NetworkEndpoint` (`~/.config/wex/networks.json`; an endpoint is `{url}` or `{env}`, described by host or variable only), `NetworkContractRegistry` (chain id checked, an address book discovered like a cluster's; a `PinnedContractRegistry`: as of one `block`, by default 3 below the latest, at which each proxy's implementation is matched and every staking read is made; `assertAddresses` / `assertInterface` resolve a contract or compiled artifact by name for the generic commands' `-n`: an address in any spelling ethers accepts, an interface name a contract's label, else an artifact's contract name (as given, or as the address book spells the name it matched), else another address-book name), `EthereumLogScanner` / `EthereumLogCache` (adaptive `eth_getLogs`, per-address JSON Lines cache to the finalized block under `~/.cache/wex/<profile>/<chain id>/logs/`), `EthereumProvider` (the provider of every Ethereum read: an unanswered request — `isTransient` — sent again, the node named by host only, a `debug_` / `trace_` request sent alone, never in a batch; `ChainInspectorEVM` fails on a read never answered rather than recording it as a revert), `BeaconClient`, and liqETH `LiqEthDeployment` / `LiqEthReader` / `LiqEthCallPlan` / `LiqEthPendingKeys` / `LiqEthCapture` (a deployment copied at one block: views, calls with arguments, events, transactions, pending keys, beacon records, manifest; staged in a `StagedDirectory`, a private temporary directory put in place under a lock by a journaled `DirectoryPublication`, so it replaces an earlier capture only when complete, whole or not at all, and never through a symbolic link); `LiqEthDiscovery` (every key digest, version-1 keys recovered from their `uploadKey` calls; each Ethereum contract's earlier artifact versions registered unbound so their events decode); `StakingInspector.create(chain, …)` (one facade, Ethereum backend, Solana refused by `assertSupported`): `validators` (each key in its `StakingValidatorStage`, pool or beacon queue place, beacon record at the slot of the block read), `validator` (`LiqEthValidatorDetail`: one validator found by index, public key or key id — its epochs' times from StakingModule's clock, every event about it by the `LifecycleRules` naming arguments, a version-1 key also by its upload's sequence number, its latest stored balances from `BeaconBalanceStore.history`, its row of each finalized round), `operators` (bond, reservation, spare keys, `StakingOperatorVerdict`), `flows` (`LiqEthFlows`: reserve, buffer, deposits on their way, top-ups, exits, withdrawal requests), `rounds` (`LiqEthRounds`: each yield round's reports, winner, yield, stake and index, and each validator's earnings from the balance store at its two targets, the oracle's figure only where it differs), `yield` (`LiqEthYield`: total and average a round, and the validator APR on stake beside the holder APR from the index, with value shifted to holders and deposit fees, over the last round, 7 and 30 days and since the start) and `summary` (`StakingSummary.create`: the validators by stage, operators, flows and yield in brief, from one read), `submittal` (`LiqEthSubmittal`: one yield-oracle round from the oracle's events, found by time since the oracle's round number restarts after each finalized round — reports, reveals, disproofs, each bond's settling, resolve calls, windows and an open round's resolvable and expirable times, or why no resolve can finalize it and, since YieldOracleV2, when a new report can reopen it; read at the pinned block without the beacon chain, a `StakingChainSource`), printed as `TextTable`s (the detail and summary as facts) or JSON; `record` (one `LiqEthBalanceRecorder` pass: every pool validator's balance at the newest finalized epoch's first slot — the oldest state beacon nodes serve, taken from the finality checkpoint since the slot may have no block — stored in the profile's `BeaconBalanceStore` under `~/.cache/wex/<profile>/<chain id>/balances/`, the open and last yield-round targets placed against it, the last day's epochs no run stored counted, and the profile's `yieldSnapshotsPath` crank snapshots imported once `LiqEthYieldRounds.balancesRoot` matches the root the round's winning submission committed; the validators and operators views run the pass without snapshots). `EthereumLogScanner` halves its range on each refusal and keeps that limit, failing without narrowing on a request never answered; `windows` yields each answered request, which the cache saves as it arrives, under its file lock so concurrent runs store each log once |
| `explorer-tool-cli` (`@wireio/explorer-tool-cli`) | `wex` / `wire-explorer` (yargs): generic `state`, `history`, `tx` against one node (`--chain`, `--rpc`, `--abi`; `history`, `activity` and `inspect` take `--concurrency` for an Ethereum scan), or through a network profile (`-n <profile>`: its node, its deployment's contracts by name for `--address` and `--abi`, `history` without `--address` reading every contract of the deployment) and platform `contracts`, `activity`, `inspect`, `trace` (`--follow [--hops n]` crosses OPP hops) against a cluster (`-d` / `$WIRE_CLUSTER_PATH`); `state` / `inspect` print a list's used slots unless `--empty-slots`; `staking summary` (the group's default view), `staking validators` (`--state`, `--operator`), `staking validator <id>` (`--readings`), `staking operators` (`--can-add`), `staking flows`, `staking rounds` (`--last n`, `--earnings`), `staking submittal` (`--at <time>`: one yield-oracle round — the round open then, else the last to end before it — its reports, reveals, disproofs, bonds, resolve calls and windows, every time in UTC; a zoneless `--at` is UTC, a relative one counts back from now, an unreadable one exits 2) and `staking yield` read a liqETH pool through a profile (`-n <profile>`, `--chain`, `--block`, `--refresh`, `--concurrency`, `--json`; `--chain SVM` exits 1 before any read); `staking capture` (`-n <profile>`, `--out`, `--block`, `--refresh`, `--concurrency`) copies a liqETH deployment; `staking record` (the view flags) stores the validators' finalized balances, imports confirmed crank snapshots and exits 1 when the finalized epoch's balances were not all recorded, run every 2 minutes by the systemd user units `etc/systemd/wex-staking-record@.{service,timer}` (instance = profile; `--refresh` never clears the balance store); bash/zsh `completion`, documented exit codes; runs `lib/cjs` like `wire-cluster-tool`; `test:unit` smoke-tests the built bin against a stub WIRE node |

Flow packages depend on `@wireio/cluster-tool` via `workspace:*`.

## TypeScript

- **Build**: `tsc -b` with project references (incremental, composite);
  source `src/` → output `lib/` (CommonJS, `"type": "commonjs"`,
  `module: nodenext`).
- **Import specifiers always carry `.js`** (nodenext resolution) — including
  barrel re-exports (`export * from "./Paths.js"`, `"./<subdir>/index.js"`).
- **Path mappings**: `@wireio/*` → `packages/*/src` in the base tsconfig;
  each jest config's `moduleNameMapper` does the equivalent, so the alias form
  works identically under tsc, jest, and runtime.
- `strictNullChecks` is OFF (`etc/tsconfig/tsconfig.base.json`) — never add
  `?? null` / `| null` ceremony; explicit `null` only where it carries runtime
  meaning (JSON persistence). See the manifest `prefer-null-over-undefined.md`.
- **Persisted shapes are zod schema-first.** The complex types in
  `@wireio/cluster-tool-shared` (`ClusterConfig`, `BindConfig`, `ClusterState`,
  `ChainTokenAmount`, `SignatureProviderConfig`, `ExternalOutpostConfig`,
  `ExternalClusterConfig`, `QueryEngineConfig`, `WireOpregBootstrap`) are `z.infer` of a zod schema, and
  every serialize/deserialize path goes through the generic `SchemaCodec` factory
  (`SchemaCodec.create<T>(schema)` → `{ serialize, serializeCompact, deserialize, check, validate, toJSONSchema }`) — which
  validates on both ends (safeParse results ride `Either`, never `if`) and
  bridges the `TokenAmount` bigint round-trip via a `z.codec`. A shape published
  to other teams commits its generated JSON Schema (`scripts/generate-json-schemas.mjs`;
  `docs/outpost/wire-opreg-bootstrap.schema.json`,
  `docs/bind-registry/bind-registration.schema.json`), gated against drift by jest.

## The Orchestration Model (read STYLE.md "Orchestration Model" first)

One declarative model is shared by the `wire-cluster-tool` CLI and every flow:

- `ClusterBuild` holds a tree of `ClusterBuildPhaseGroup` →
  `ClusterBuildPhase` → `ClusterBuildStep`; running it produces the
  **`Report`** (CSV/MD/HTML under `<cluster>/reports/`) — the per-step
  narrative that IS the deliverable. `ClusterBuildDefaults.create()` registers
  the ~40-phase bootstrap; a flow's `FlowScenario.plan(cluster)` appends its
  scenario phases.
- **Every write/tx/spawn is its own Step** (factory `plan*`, named runner
  `run*`, typed `StepInput`, actor-first signature); reads run freely inside
  runners; assertions that ARE the scenario ride `verifyStep`. Cross-step data
  flows through `ctx.outputs` (`OutputKey<T>`) / `ctx.keyStore`
  (`ClusterKeyStore`) — never closures.
- Steps palette: `Steps.contracts.sysio.<contract>.<abi-action>` +
  `Steps.processes.<daemon>.planStart` + semantic composites
  (`Steps.keys`, `Steps.operator`, `Steps.registry`, …).

## Testing

- **`cluster-tool` + `debugging-*` keep jest** (`tests/` mirrors `src/`;
  ts-jest; `NODE_OPTIONS=--experimental-vm-modules` is wired into the test
  scripts for the ESM dynamic imports). Root `jest.config.ts` is
  multi-project.
- **Live flows use their `test` script; unit tests are separate** (Jest projects
  or `test:unit`, both included by root `pnpm test`). A flow is verified by RUNNING its built
  `lib/index.js` against a live cluster (its `test` script does exactly that) —
  launched via `scripts/run-flow.mjs` and watched via
  `scripts/flow-heartbeat-monitor.mjs`, never invoked directly (see "Live flow
  runs" below).
- **Unit tests are mandatory for every created or modified symbol** — happy
  path + at least one failure/edge case, in the same commit. Mirror the `src/`
  tree under `tests/`. No exceptions for "trivial" code.
- Tests must be environment-independent: never depend on incidental process
  ancestry (spawn a real child when a live pid with a known basename is
  needed), never source a port outside the bind registry (see below), never
  leak children or timers (tie helper-child lifetime to the worker, await the
  reap in `afterAll`).

### EVERY port comes from the bind registry — production AND tests

**Any port this repo binds, dials, pins into a config, or asserts on is issued by
`BindConfigProvider`** — `findAvailable(preferred)`, `findAvailableRange()`, or
`resolve()`. There is no exemption for tests, for "it's only a fixture value", or
for "nothing actually binds it".

Banned, without exception:

```ts
const port = 8545                                   // ✗ bare literal
const port = await freeTcpPort()                    // ✗ hand-rolled Net.createServer().listen(0)
server.listen(0)                                    // ✗ port 0 straight from the kernel
const port = BindConfigProvider.DefaultKiod + 1     // ✗ derived literal — still never registered
```

```ts
const port = await BindConfigProvider.findAvailable(BindConfigProvider.DefaultKiod)   // ✓
const window = await BindConfigProvider.findAvailableRange()                          // ✓
```

**Why this is absolute.** `BindConfigProvider` claims each port under a host-global
file lock against the cross-process registry
(`/tmp/wire-platform-bind-config/<pid>.bind-config.json`, override
`WIRE_BIND_REGISTRY_PATH`) and the reserved agave band. That registry is the ONLY
mechanism making concurrent clusters safe on one host, and it works by *exclusion*:
`resolve` seeds its claimed set from every live registrant. Non-Node clients (wire-sysio's
Python test-port lease) join the same registry through the protocol in
[`docs/bind-registry/`](docs/bind-registry/README.md); any change to the lock, file shape or
liveness rule changes that protocol and its Python interop test. A port the registry never
issued is invisible to that set, so a co-running cluster can resolve the same number.
The resulting failures do not look like port collisions — a validator's UDP
double-bind silently swallows forwarded transactions, and a daemon that resolves now
but spawns minutes later collides with whoever took its port in between.

**It is not a "does anything bind it?" question.** A raw port-0 allocation uses
the host's automatic client-port range (`/proc/sys/net/ipv4/ip_local_port_range`
on Linux). Registry coordination cannot stop the kernel from assigning a planned
but not-yet-bound port to an unrelated outbound connection. `BindConfigProvider`
therefore excludes the observed automatic ranges from its UNPINNED service
draws, including Solana's implicit WebSocket companion and dynamic windows.
Explicit pins still require availability checks and can accept that collision
risk; obtaining one off-provider also bypasses the registry's exclusion set.

**The find-then-pin trap.** Every picker LOCKS what it hands back in `get-port`'s
in-process cache (its collision avoidance). So obtaining a port via `findAvailable`
and then feeding it back as a PIN fails *deterministically* — the resolver refuses
the very port it just issued. Release the locks first; never work around it by
sourcing the port from outside the registry:

```ts
const kiodPort = await BindConfigProvider.findAvailable(BindConfigProvider.DefaultKiod)
await BindConfigProvider.clearPortLocks()   // in-process locks only; registry untouched
const config = await ClusterConfigProvider.resolve(withBindConfig({ kiod: { port: kiodPort } }))
```

Authoritative rule:
`wire-platform-manifest/.claude/rules/bind-available-ports-not-fixed.md`.

### Live flow runs — the two canonical scripts, monitoring mandatory

Running a flow means exactly two scripts, per
`wire-platform-manifest/.claude/rules/run-flows-via-canonical-scripts.md`:

1. **Launch** with `scripts/run-flow.mjs <flow> --cluster-path … --wire-build-path …
   --ethereum-path … --solana-path …` (in a session: a tracked background shell
   with output redirected to a log — the log tail carries the
   `[flow-…] SUCCEEDED`/exit verdict).
2. **Watch** with `scripts/flow-heartbeat-monitor.mjs --cluster-path <cluster>`
   (90s cadence, all six probes) per
   `wire-platform-manifest/.claude/rules/cluster-state-active-probing.md` —
   armed DIRECTLY via a background Monitor, one instance per run; its stdout is
   the event stream and it self-concludes on flow exit or bail.

OutpostFrozen (`custom program error: 0x17c7`) and `EnforcedPause()` are FATAL
by default. **Only `flow-emergency-stop` passes `--expect-freeze` to the monitor**
when deliberately exercising paused outposts; it counts and quotes those exact
refusals as NOISE, while preserving unrelated failures and all liveness bails.
The liquidity flows run without this flag. It is distinct from
`--expect-epoch-freeze`, which permits a deliberate stall of a chain that is due
(a paused or undeliverable chain that has traffic).

NEVER wrap either script in session-local launchers/watchers, never invoke
`lib/index.js` or `pnpm --filter <pkg> test` directly in a session, and extend
the scripts (not new ones) when a run needs something they lack. Epoch stall =
stop the run, preserve forensics, diagnose (`epoch-stall-is-fatal.md`). Epochs are
depot-paced: a chain advances only once it is due (it has traffic and its
`due_at`, the later of its epoch start plus its minimum duration and that
traffic plus its traffic wait, has passed). A stall is a DUE chain that does not advance; an IDLE
chain (no traffic, `due_at` zero) legitimately stays in its epoch and is never
a stall, and an idle cluster legitimately grows no OPP artifacts. The monitor
marks each chain `i` (idle), `w` (traffic, waiting for `due_at`), `d` (due) or
`?` (`due_at` unreadable: never treated as idle), then `u` while its current
epoch is undecided; its stall, zero-growth and plateau bails fire only on due
chains. Two bails do not depend on traffic: a depot head block frozen across a
beat and a re-probe (wall clock — the head time every `due_at` is measured on
stops with the producers; never suppressed, since a dispute pause freezes
epochs, not blocks), and a started, unpaused chain whose current epoch (genesis
included) stays undecided past `max(420 s, 5 × its minimum)` (suppressed by
`--expect-epoch-freeze`); a split held open by a silent member never disputes,
so this bail is its alarm.

**Queued messages make their chain due themselves.** A message the depot queues
to an outpost gives the chain traffic (`sysio.msgch::queueout`), and the relays
report each outpost's outbound backlog to the depot (`sysio.msgch::reportqueue`;
reports from eligible members holding a strict majority of the seats of the
chain's group on duty record its traffic), so a wait on an outpost → depot
delivery (a syndication, a yield report, a node-owner claim) polls with no pump:
it relies on the backlog report, exercising the path a real network runs. The
monitor's `qreports=` field shows each chain's reporters over its group's seats.

**The keep-due pump.** A flow wait that needs a chain to advance with nothing
queued on either side (governance, an idle chain, a pacing window) gives it
traffic through the one keep-due pump: `EpochAdvanceSteps.pollUntilKeepingDue`
/ `pollForKeepingDue` read the `epochstate` snapshot first, then the wait's
predicate, and only while it fails push `sysio.epoch::notetraffic` (traffic
since now, signed `sysio.msgch@active` — on a local cluster through the key
behind `sysio@active`, as `sysio.epoch@active` is) for each chain that snapshot
shows idle (`EpochAdvanceSteps.keepChainsDue`). `notetraffic` leaves
`rostersent` alone, so a pumped advance queues the roster only when it changed;
governance `sysio.epoch::resendroster` stays the roster-recovery action a flow
plans explicitly, never a pump. The pump is the one sanctioned exception to
"every write is its own Step" (`tools-return-orchestration-units.md`): a wait
cannot know at plan time how many advances, so how many pushes, it needs, so
each push runs inside the waiting Step through the named runner of
`EpochContractSteps.planNotetraffic`, which attributes it in that Step's Report.

Parallel runs get disjoint `--cluster-path` dirs; parallelism is bounded only
by host resources.

## No `src/` traversal in `import` / `export` — EVER

**No `import`/`export` specifier in this repo may contain `src/`.** Cross-package
imports use the package alias (`@wireio/cluster-tool`, `@wireio/shared`, …) or
a directory subpath (`@wireio/cluster-tool/cluster/processes`); in-package
imports are relative with `.js` extensions. The tsconfig `paths` map and each
jest `moduleNameMapper` resolve the alias to source. If an import tempts you
to include `src/`, the barrel or path map is broken — fix it there.

## Code Quality Invariants (scan every diff against these)

1. **Duplicated helpers** — extract at the right level: package-internal
   `src/utils/` topic file → shared across packages: `cluster-tool`'s
   `src/utils/` → usable outside this repo: promote into `@wireio/shared` /
   `@wireio/sdk-core` in `wire-libraries-ts`. Never copy-paste between flows
   or between the harness and a flow; subclass-common behavior goes on the
   base as `protected`.
2. **Magic literals** — every non-trivial value gets a named constant
   (companion namespace / `Constants.ts`); protocol identifiers get an enum.
3. **Enums over raw values** — always the member (`ProcessSignalName.SIGKILL`,
   `ChainKind.ETHEREUM`), never the string/number.
4. **Import hygiene** — order: Node built-ins → external → internal monorepo →
   relative, blank line between groups; no cross-package relative paths; no
   re-exporting third-party surface from local barrels.
5. **Filename shape** — PascalCase for class/type-primary files, camelCase
   topic files for utilities, `kebab-case` directories; component kind picks
   the folder + suffix (see STYLE.md "File & Directory Naming").
6. **Full JSDoc on exported symbols** — description, `@param`, `@return`;
   constants say what changing them affects.
7. **Process management is `child_process.spawn` + `tree-kill`** — never pm2
   or another orchestrator.
8. **Typed Redux hooks** in TUI code (`useAppDispatch`/`useAppSelector`) —
   the cross-process wallet extension in `wire-libraries-ts` is the sole
   raw-hooks exception.

## CLI Tool

`wire-cluster-tool` (bin from `cluster-tool`; alias `wtc`):

```bash
wire-cluster-tool create --cluster-path <dir> --build-path <wire-sysio-build> \
  --ethereum-path <wire-ethereum> --solana-path <wire-solana> [options]
wire-cluster-tool run -d <dir>         # start an existing cluster from saved state
wire-cluster-tool destroy -d <dir>     # stop + delete
wire-cluster-tool -d <dir> package --package-type zip   # per-node archives (post-create)
wire-cluster-tool create-external-config \              # clone → deployable external dir + emit its ExternalClusterConfig
  --local-cluster-path <created-dir> --external-cluster-path <new-dir> \
  --external-bind-config <bind.json>
wire-cluster-tool create-api-node \                    # standalone (non-cluster) API node: config.ini + start.sh
  --output-path <dir> --http-server-address <addr:port> \
  [--p2p-peer-address <addr:port>]... [--genesis-json <file>] \
  [--query-engine-read-mode <head|irreversible>] [--query-engine-<limit> <n>]...
wire-cluster-tool create-batch-operator-keys \         # pre-create the batch operators' keys in SSM / KMS (cluster-less)
  --cluster-build-options-file <options.json> --aws-cluster-node-config <node-config.json> \
  [--signature-provider-kms '<json>'|<file>] > batch-operator-keys.json   # public listing on stdout
wire-cluster-tool fund-batch-operators \               # stake the pre-created operators on both deployed outposts (cluster-less)
  --cluster-build-options-file <options.json> --aws-cluster-node-config <node-config.json> \
  --external-outpost-config <outposts.json> --ethereum-path <wire-ethereum> --solana-path <wire-solana> \
  > funding-receipts.json                                # receipt listing on stdout; exit 0 iff every operator funded
```

`create` also carries `--signature-provider-type <KEY|SSM|KIOD>` (default KEY)
and `--signature-provider-ssm '<inline-json>'|<file>` (the SSM region +
secret-id pattern), `--signature-provider-kms '<inline-json>'|<file>` (SSM
clusters only: `{awsKeyAliasPattern, awsRegion, keyTypes?}` — the keys of the
curves `keyTypes` names (default `["K1","EM","ED"]`; `["EM","ED"]` keeps the K1
in SSM for a nodeop without wire-sysio #768's K1 KMS signing, `["EM"]` keeps the
ED keys there too for one without Ed25519 KMS signing, which also needs
aws-sdk-cpp ≥ 1.11.686) are created inside AWS KMS under the rendered alias for
EVERY identity the bootstrap provisions through
`KeySteps.adoptOrCreateSignatureProviderKey` — the Ethereum EM and Solana ED
outpost keys of batch operators, underwriters and collateral-backed producers
alike, and the WIRE account K1 of the batch operators only —
`ECC_SECG_P256K1` for K1 and EM, `ECC_NIST_EDWARDS25519` for ED, every one a
multi-Region PRIMARY
(`MultiRegion: true`, `mrk-` key id), so a later `ReplicateKey` into another
region — a separate step the harness never performs — keeps the public key and
the identities keyed by it, while a single-Region key can never be converted
and adopting one warns — and never leave it; K1 custody is for
the batch operators' account keys only, producer and node K1 keys stay in SSM
because `producer_plugin` needs its block-signing key locally; the pattern must
carry `{account}` and `{keyType}`; the daemon spec renders
`KMS:<region>:<alias>` (the K1's as `wire-<pub>,wire,wire,<pub>,KMS:<region>:<alias>`)
and loads `signature_provider_kms_plugin`, which signs a WIRE K1 with
`ECDSA_SHA_256` as `MessageType=DIGEST` over the 32-byte signing digest, low-S
normalised, the recovery id found against the pinned key; the harness signs
the operator's own depot writes (`sysio.authex::createlink`) through sdk-core
with the KMS `SignerProvider` of `keyPairUtils.wireSigner` registered via
`WireClient.addSigner` (kiod never holds the key; the cluster OIDC role signs through
`provision-aws-oidc.sh`'s alias-confined `KmsUseKey` grant), and through `keyPairUtils.ethereumSigner`'s /
`keyPairUtils.solanaSigner`'s KMS arm (`KMSClientProvider.createSigner` is the
harness's own ethers `AbstractSigner` over the cached per-region KMS client —
every KMS signer is in-house, so every `Sign` gets the same adaptive retry;
`SolanaSigner` is the one Solana signer shape — the authex link proof and
`fund-batch-operators`' Solana staking go through it), and `cluster-keys.json`
persists the key reference
`{awsKmsKeyId, awsKmsRegion}` in place of a secret), `--signature-provider-batch-operator-key-policy
<adoptOrCreate|adoptOnly>` (default `adoptOrCreate`; `adoptOnly` fails the
bootstrap when a batch operator's key was not pre-created — the policy of a
pre-funded launch), plus `--external-outpost-config <file>` (bootstrap the depot
against already-deployed REMOTE ETH+SOL outposts — see "`create` against external
outposts" below), `--judge-public-key <key>` (the key on `bond.judge`'s `owner` and
`active`, whose holder rules `sysio.bond` requests also after the governance handoff;
default a K1 key a KMS cluster adopts or creates in KMS, signed only by
`signatureProvider.kms.judgeSignerArn` and administered only by `delegateKeyAdminArn`,
else the cluster's initial key; required with `--external-outpost-config` without KMS
(with KMS, the signer and admin ARNs are), which
refuses the development key), `--panic-public-key <key>` (the key on `andon.panic`'s
`owner` and `active`, whose holder pulls and clears the depot emergency stop also after
the governance handoff; same default with `panicSignerArn`, requirement and refusal),
`--bind-config <file>` (a complete `BindConfig` used verbatim, or a partial
override merged over the resolved defaults; a remote anvil/solana address
requires `--external-outpost-config` and must be an IP literal, since the bind
registry treats every host name as local), `--enable-mock-liq-pools` (default off, forced
on by a local `create`, refused with `--external-outpost-config` — seed the
2 mock shadow-liq yield pools on `sysio.swap` and back the shadow in outpost
custody), `--enable-mock-syndication-import` (default off, forced on by a local
`create`, refused with `--external-outpost-config` — import the mock
bonder's LIQSOL/LIQETH positions during epoch zero and back all mock shadow), `--enable-batch-operator-underwriting` (default off, forced on by a local `create` — every batch-operator
daemon also runs the `batch_operator_plugin` underwriter role from its own account
(its `sysio.bond` rows bill the `sysio` pool, so it needs no RAM); with the import on, each
funded operator's ED and EM keys also get an epoch-zero LIQSOL and LIQETH credit, and the
import moves after operator provisioning), `--api-count <N>` (default 0 — plan N API nodes:
non-producing nodeops in the p2p mesh, port pairs under `bind.nodeop.ports.api`,
loading `sysio::query_engine_plugin`, `trace_api_plugin` in every deployment
kind, and never `producer_api_plugin`), and
`--query-engine-read-mode <head|irreversible>` / `--query-engine-<limit> <n>`
(the API nodes' query engine, persisted as `ClusterConfig.queryEngine`;
`query-timeout-ms` defaults to 30000 (`QueryEngineConfigProvider.DefaultTimeoutMs`
— the plugin's own 1000 ms would reject every client `timeout_ms` above it) and
is always rendered, every other member only when set, so nodeop and the plugin
own those defaults; any member the caller sets requires `--api-count` ≥ 1),
`--ethereum-read-block-tag <finalized|safe|latest>` / `--ethereum-read-confirmations <n>` /
`--ethereum-read-max-finality-lag-sec <s>` (the operator daemons' Ethereum read
confirmation, persisted as `ClusterConfig.ethereumRead`; each member rendered as
nodeop's `--outpost-ethereum-read-*` only when set, so nodeop owns the defaults:
`latest`, 12 confirmations, 1152 s); `package` writes
one `<node>.<ext>` per node under `<cluster>/packages/` (a hand-off artifact for
a multihost environment with distinct compute + storage — S3/EC2, GCS, or any
other, loosely coupled).
`create-external-config` clones a CREATED, STOPPED local cluster into a deployable
external directory with the external `BindConfig` merged in and emits its
self-described `external-cluster-config.json` (the Validate → Clone → Rebind →
Emit → Verify pipeline; a mismatched bind config fails fast before any write).
`create-api-node` is the one command with NO cluster behind it: it resolves an
`ApiNodeConfig` (defaults in ONE place — `ApiNodeConfig.resolve`, never yargs
`default:`) and writes `config.ini` (plugins `net_plugin`, `chain_api_plugin`,
`trace_api_plugin`, `query_engine_plugin` — so the artifact requires a nodeop
built with the query engine — plus the same `--query-engine-*` read mode /
limits block, the default `query-timeout-ms` plus each set member, emitted by the same
`QueryEngineConfigProvider.toIniLines` as the cluster's API nodes) + `start.sh`
(mode 0755, plus a copied `genesis.json` when supplied) into `--output-path`.
Having no `ClusterConfig`, it builds no `ClusterBuildContext` and produces no
Report — see its JSDoc for the stated departure. Its endpoints are user-supplied
deployment addresses used VERBATIM: nothing binds locally, so no bind-registry
claim is made or invented.

**Every daemon directory also gets a `start.sh`** (`<cluster>/data/<daemon>/`),
emitted by `create` and re-rendered by `create-external-config`'s Rebind, so a
published cluster tree is self-describing without this repo installed. It carries
the argv `run` would spawn — relaunch form, `$NODE_DIR`/`$CLUSTER_DIR` derived
from the script's own location, the wire-sysio prefix RESOLVED
(`WIRE_PREFIX_PATH` → a `nodeop` on `PATH` → `WIRE_BUILD_PATH`) while
`WIRE_ETH_PATH`/`WIRE_SOLANA_PATH` are asserted outright, PATH binaries
indirected (`WIRE_ANVIL_BIN`/`WIRE_SOLANA_TEST_VALIDATOR_BIN`/`WIRE_NODE_BIN` —
the `WIRE_` prefix avoids ambient collisions), and build-time
conditionals rendered as shell tests. They are emitted mode `0755`, so a
consumer runs `./start.sh`. The daemon SET comes from ONE enumeration,
`DaemonConfig.plan`/`plannedLabels` — never re-derived at a consumer. Unlike
`run`, a `start.sh`-launched daemon does NOT register with the bind registry.
See README "Two ways to start a daemon". Under `KEY` these scripts contain an
inline signing key (the GHA workflow is SSM-only, so published archives do not).

`create` exposes every `ClusterBuildOptions` leaf as a `--kebab-path` flag via
the SAME `applyClusterBuildOptionsArgs` surface every flow uses (env vars
`WIRE_*` seed the path flags). Exit code mirrors the bootstrap Report.

**`create` takes a local Solana outpost PostLaunch; flows do not.** `create`
composes the bootstrap with `ClusterBuildDefaults.create(options,
{ launchSolanaOutpost: true })`, which adds the `SolanaOutpostLaunch` phase right
after the local `SolanaOutpost` deploy: `set_wire_state` Launching, then
PostLaunch (signed by the deployer, the liqsol `global_config.admin`), then a
read-back of `GlobalState.wire_state`. It precedes every operator daemon, so OPP
runs against a PostLaunch outpost from the first epoch. The PostLaunch paths
(`synd`, `report_liq_yield`, `DESYNDICATE_LIQ` payouts) also need the liqSOL mint
mapped to its depot token code (`set_token_address`), which this phase does not
write. External outposts are never flipped. `FlowCLI` never sets the option: a
flow's outpost starts PreLaunch and the scenario drives the transition
(`SyndicationScenario`'s `LaunchOutpost`, `flow-liq-syndication`,
`flow-liq-yield`).

**`create` bootstraps backed automatic underwriting against local outposts; flows do
not.** `create` also passes `enableAutomaticUnderwriting: true`.
`ClusterBuildDefaults.mergeAutomaticUnderwriting` then merges
`ClusterBuildDefaults.AutomaticUnderwritingOverrides` over the options before the
config resolves: batch-operator underwriting, the mock syndication import, and the
mock LIQ pools. The existing gated phases then compose with their custody backing.
There is no opt-out on a local `create`. An `externalOutpostConfig` build keeps the
caller's options, and `ClusterConfigProvider.resolve` refuses either mock flag there.
`FlowCLI` never sets the option: a flow declares these options in its
`Scenario.defaults`.

**`create` against external outposts never contacts them.** The
`--external-outpost-config` file is TRUSTED and value-only (`ExternalOutpostConfig`:
chain id, outpost + liqEth address maps, Solana program id + mints, optional
`rpcUrl`s, optional `asOfBlock` / `asOfSlot` — the finalized block / slot the
document was generated at, which `fund-batch-operators`' post-launch paths count
a campaign's syndications from and require; `create` ignores them — no file
references). `ExternalOutpostSteps.planMaterialize` writes the
values into the canonical deploy records, and `OperatorDaemonTool.planArtifactPreparation`
— the same step local mode runs — builds the ABI / IDL files from the wire-ethereum
/ wire-solana builds over them (the IDL's `address` is the config's `programId`).
No endpoint is probed: `ClusterBuildContext.ethereum` / `.solana` throw in this
mode, so any step reaching for an outpost client fails the build. Batch-operator
nodes start SYNC-ONLY (`NodeopProcessSteps.resolveStartArgs` →
`OperatorDaemonTool.batchOperatorSyncArgs`: read mode only, no `batch_operator_plugin`,
no outpost client), the `OperatorNodesSynced` phase gates each on the depot head,
and `create` stops them with every other daemon. Their `start.sh` carries the full
daemon args (`resolveOperatorDaemonArgs`).

**Flow authoring — mock LIQ pools and syndication import.** The mock shadow-liq yield pools (`enableMockLiqPools: true`,
`sysio.liq::regliqpool`) must be seeded during epoch zero through scenario defaults, before flow phases run. The shadow
symbols themselves (`sysio.liq::create`, one per registered liq token), the swap's
`setconfig` and the kicker are registry setup a real depot performs too, so the
bootstrap does those unconditionally (`Kicker`: privileged `sysio.kicker` deploy, a
read-back of its privilege and `setconfig` with a 60 s interval, 86,400 s TWAP window and 5,000 bps spot guard). `addpool` needs a token's yield pool, so
`KickerPools` runs only with `enableMockLiqPools`; at the mock pools' supply no kick
meets the default one-WIRE `min_gift`, so a flow that needs a payment lowers it with
`sysio.kicker::setpool` and restores it. Every pool also needs a positive daily cap
from its minimum through 1,000 WIRE. A payment requires a mature TWAP observation
window, and catch-up is bounded to 72 hours. A flow needing the first bonder sets
`enableMockSyndicationImport: true` in `Scenario.defaults`, never `plan()`:
`importsynd` is epoch-zero only. Reload the unlinked bonder with
`Steps.registry.readMockSyndicationBonder(ctx)` (durable label
`Steps.registry.MockSyndicationBonderLabel`); link its ED/EM keys in the flow to
sweep the parked import. Either mock shadow flag enables custody backing after
all seeds, with one funding/deposit/donation per Step and final custody checks.
Ethereum seeds the planned shadow obligation during the pool's one-shot deployment
initialization. Before funding, the backing phase requires that principal to equal
the measured depot obligation; after funding it verifies unchanged obligation,
matching principal and sufficient custody before the epoch relay can realize yield. A flow
whose batch operators underwrite sets `enableBatchOperatorUnderwriting: true` in
`Scenario.defaults` too, never `plan()`: with the import on, each funded operator's ED
and EM keys get an epoch-zero LIQSOL and LIQETH credit, which reorders the bootstrap — the import, its
verify and the custody backing run after operator provisioning rather than in the
prerequisites group. The flag-less `batchOperatorUnderwriting` default tunes it:
`fundedOperatorCount` (the first N operators get the credit; the rest run the role
unfunded) and `maxExposure` (the caps, `TokenAmount[]`); both default to every operator
funded, with caps of 10 LIQSOL and 10 LIQETH. Its `stake` / `reserve` members
(`TokenAmount[]`, one per outpost native token `ETH` / `SOL`, depot units at 9 decimals;
schema-defaulted to 1 ETH + 10 SOL staked and 0.05 ETH + 0.1 SOL kept) are what
`fund-batch-operators` stakes for each funded operator on the deployed outposts
(`Depositor.depositAndStake` pre-launch / the `SyndicationPool` path post-launch on
Ethereum; `sol_to_liqsol` + `synd` on Solana, refusing `Launching`) and the gas / fee
balance it requires each operator to keep beside the stake.

**Flow authoring — pre-funded batch operators.** A flow that proves a PRE-FUNDED launch
(`flow-batch-operator-prefunding`) does before the cluster what a real launch does before
`create`: its `prepare` pre-creates the bootstrap batch operators' identities under KEY
custody with `BatchOperatorKeyTool.createPersisted` (each curve persisted by the operator's
label handle in the cluster data directory — `WireWallet.saveKey` for the K1,
`EthereumFundingTool.createWallet` for the EM, `SolanaFundingTool.createKeypair` for the ED;
a re-run reads them back), freezes both outposts' launch-data exports from committed
TEMPLATES with each operator's positions keyed by those outpost keys
(`WireLcoExportTool.writeExports` — the same template rewrite `flow-lco-import` uses for its
holders), and returns the options with `ethereumBootstrapJsonFile` /
`solanaBootstrapJsonFile` set and `signatureProvider.batchOperatorKeyPolicy: adoptOnly`.
Its `createContext` seeds `BatchOperatorKeyTool.loadPersisted` into `ctx.keyStore`, which is
what `WireOperatorProvisioningTool.runIdentityMaterialization` adopts whole in `OperatorKeys`
(the KEY-custody twin of adopting an SSM parameter or a KMS alias); the bootstrap then parks
each operator's positions under its keys, the operators' own authex links sweep them, and
`LcoImportOperatorCredit` verifies the credit. The flow's own phases
(`BatchOperatorPrefundingSteps`) verify per operator that the adopted keys are the persisted
ones, that both links exist and that it holds LIQETH and LIQSOL, then drive a user's
Ethereum syndication (`BatchOperatorUnderwritingSteps.planEthereumSyndication`) and wait for
a pre-funded operator's bond, approval and claim. The mock syndication import stays OFF: the
launch-data import is the operators' only credit, so the proof is the pre-funding's.

**Flow authoring — underwriting, syndication and the emergency stop.** The
bootstrap deploys `sysio.andon`, `sysio.bond` and `sysio.synd` and configures them
unconditionally: `DelegateNamePrefixes` (the bare names `andon` and `bond`, created
so no node owner can claim them, since a claim of an existing account is rejected,
with an `active` nothing satisfies),
`PanicAccount` + `EmergencyStop` (the panic account
`Constants.PANIC_ACCOUNT`, then native `pull`/`clear` permissions and action links
on `sysio.andon`, plus the account-creation cord's `pullacct`/`clearacct` links to those same `pull`/`clear`
permissions, whose RAM a `sysio`-signed `setacctram` covers), `JudgeAccount` +
`BondRulings` (the judge account `Constants.JUDGE_ACCOUNT`, then native
`rslvvalid`/`rslvinvalid` permissions and action links on `sysio.bond`; a ruling step
declares its linked permission, which the judge or `sysio@active` satisfies) and
`SyndicationConfig` (after `ShadowLiqTokens`:
`sysio.bond::setconfig` and one `sysio.synd::setconfig` per shadow pair, from
`Steps.registry.syndicationConfigRegistrations(outpostEpochDurationSec)`: free syndication;
one-million-token buckets whose per-second refill restores a full burst each minimum
consensus epoch duration of the pair's chain;
desyndication = floor(quantity × 5 / 10000) + flat fee, recovering gas for both
round-trip legs (Ethereum ≈507k gas; Solana 9k–104k lamports). At 9 decimals,
LIQETH flat/minimum = 5,000,000/100,000,000 and LIQSOL = 100,000/50,000,000;
flat < minimum). Break-even sizing assumes a syndication of min_desyndicate.
Outpost syndication minima are separately configured at 0.005 liqETH and
0.0025 liqSOL (1/20 of the depot return minima). `runQuotedDesyndicate` derives
`max_fee` from the live pair before the write; a governance increase between
read and submission is refused on chain. A flow that needs a
fee or another bucket sets its own `synd::setconfig` in `plan()` — governance, not
bootstrap-gated — and restores the row. Sweeping parked shadow and desyndicating
are `sysio.synd`'s actions (`Steps.contracts.sysio.synd.planSweep` /
`planDesyndicate`); `WireSyndicationTool` reads the depot's syndication state and
bonds an envelope's request (`planBondEnvelope`, `planApproveAndClaim`). On the
outposts, the Ethereum deploy config names the panic account (the persisted
random wallet `EthereumWallet.PanicWalletName`, created and funded by the
`EthereumOutpost` phase's `EthereumFundingTool` steps), `maxSyndicationPerTransfer` and
`yieldDeadband` (`verify-syndication-pool` reads them back), and
`enable-tracked-node-commits` turns on commit-correlated node escrow on `BAR` for every
local cluster (`planCommitNode` records each commitment's id under
`Steps.nodeOwner.commit.commitIdKey`); the Solana surface
runs `set-max-syndication --fresh` and `set_panic` to the harness panic keypair
(`SolanaFundingTool.PanicKeypairName`). The outpost writes a flow drives —
syndicating, donating custody, pulling the stop and paying a stored desyndication —
are `SolanaLiqSyndicationTool` (`planSetFrozen`, `planDonateToPool`,
`planPayPendingDesyndication`, which derives the relay's `pending_desyndication`
PDA) and `EthereumSyndicationTool` (`planSyndicate`, `planDonateToPool`,
`planSetPaused`, `planPayPendingDesyndication`).

Emergency-stop payout evidence uses the successful Ethereum receipt's matching
liqETH `Transfer` from the pool to the recipient; a payment may occupy any
transaction position in its block. Solana custody changes qualify as yield
claims only when every top-level instruction referencing the pool ATA calls
the actual liqsol-core program with the IDL-encoded `reportLiqYield` data.
Anchor log names alone are diagnostic, not custody attribution.

**Removed functionality.** The eight reserve/swap flow packages and their bootstrap
flags have been deleted. Only batch operators run OPP daemons. Syndication bond
providers act through `sysio.bond`; they do not run swap-underwriter daemons.

**Flow authoring — API nodes.** A flow that needs an API node sets `apiCount`
(and, if needed, `queryEngine`) in its `Scenario.defaults`; the nodes start in
the `ApiNodes` group right before `OperatorNodes`.

## Key Architecture (`packages/cluster-tool/src/`)

- **`orchestration/`** — the engine (`ClusterBuild*`), `ClusterBuildContext`
  (clients + `outputs` + `keyStore` + typed events), `OutputStore`,
  `ClusterBuildDefaults` (bootstrap phases), `steps/` palette, per-chain
  outpost bootstrappers, `outputs/` (typed cross-step values incl.
  `OperatorAccount`, `ClusterKeyStore`). On the Solana side the validator loads
  ALL FOUR wire-solana programs at genesis and
  `solana/SolanaLiqsolSurfaceSteps` runs wire-solana's own `anchor run init-*`
  scripts (one Step each, via `SolanaAnchorScriptTool`) BEFORE the OPP outpost
  bootstrap — `init-global-config` is what creates the `global_config` every
  OPP admin op is gated on.
- **`cluster/`** — slim `ClusterManager` (dirs/launch/destroy) +
  `processes/`: construction-safe `ManagedProcess` base (self-registers,
  graceful stop with cleared escalation timer) and
  `NodeopProcess`/`KiodProcess`/`AnvilProcess`/`SolanaValidatorProcess`
  (per-cluster disjoint `--dynamic-port-range` — REQUIRED for parallel runs).
- **`clients/`** — `WireClient` (typed contract client via
  `getSysioContract(name).actions/tables`, finality waits, `ClioRunner`),
  `EthereumClient`, `SolanaClient`, `KeyGenerator.create<T extends KeyType>`.
- **`config/`** — `ClusterBuildOptions` → `ClusterConfigProvider.resolve` →
  persisted `cluster-config.json`; `BindConfig` (file-locked, cross-process
  port registry, `findAvailable`/`findAvailableRange`); `NodeConfig.plan` +
  renderers.
- **`report/`** — `Report` + CSV/MD/HTML renderers + `StepExtraRecorder`
  (ALS-scoped per-step extra capture — use native `mapSeries` on recorder
  paths, Bluebird detaches ALS).
- **`flow/`** — `FlowScenario`/`FlowCLI` + shared scenario contexts +
  `oppEnvelopeScan`.
- **`Constants.ts`** — dev keys, emission defaults, and **`ProtocolTiming`**
  (the timing envelope every protocol-wait budget derives from — see
  STYLE.md "Timing Budgets"; no concurrency-derived scaling exists).

## Local Package Linking

`.pnpmfile.cjs` hooks resolve `@wireio/*` packages from sibling repos
(`../wire-libraries-ts/packages/` → `sdk-core`/`shared`/`shared-node`;
`wire-sysio/build/opp/typescript` → `@wireio/opp-typescript-models`). They
link automatically on `pnpm install` when the siblings exist. A feature
worktree developed against sibling WORKTREES points the hook at them —
`WIRE_LIBRARIES_TS_PATH=<libs-worktree> WIRE_SYSIO_PATH=<sysio-worktree> pnpm install`
— and the `Linked …` lines it prints are the record of what resolved.

> **Never depend on `@wireio/opp-solidity-models` here** — it is
> `wire-ethereum`-only (`opp-models-packages.md`).

## Environment Variables

| Variable | Role |
|---|---|
| `WIRE_CLUSTER_PATH` | Cluster data dir (seeds `--cluster-path`; the e2e gate's ONLY per-flow value) |
| `WIRE_BUILD_PATH` | wire-sysio build dir (binaries + contract artifacts) |
| `WIRE_ETH_PATH` / `WIRE_SOLANA_PATH` | Outpost repo roots |
| `WIRE_FLOW_TIMEOUT_SCALE` | EXPLICIT operator override of flow timing (default 1, clamped [1,5]); no code derives it |
| `WIRE_ETH_DEPLOYMENTS_PATH` | Per-cluster hardhat deployments dir (parallel-run isolation) |
| `WIRE_BIND_REGISTRY_PATH` | Bind-registry dir override for synthetic allocator/protocol fixtures; real socket tests share the host registry |
| `RUST_LOG` | Passed through to `solana-test-validator`; when unset the harness enables agave's program-log target so on-chain `msg!()` reaches `<ledger>/validator.log` |
| `LOG_LEVEL` | Logging verbosity (default `info`) |

## How future sessions should design and produce code here

1. **Design from the rules, not from habit.** Before proposing a shape, check
   STYLE.md's orchestration/naming/options sections and the manifest rules.
   Design decisions are NEVER justified by "fewer files" or "simpler" —
   semantic, typed, explicit structure wins (`design-not-driven-by-file-count-or-simplicity.md`).
2. **Names come from the author's standard** (`standard-names-not-invented.md`):
   `assert*` never `require*`, `create*`/`new*`/`append`, `plan*`/`run*` for
   orchestration, full words (`ethereum`, `WireKeyGenerator`), no
   abbreviations. A user correction IS the standard — sweep it everywhere in
   the same change.
3. **Search generated types before declaring any type**
   (`@wireio/opp-typescript-models` + `SysioContracts`); typed table
   accessors over raw `getTableRows`; enums first-class at every call site
   (`ProcessSignalName`, `ChainKind`, …); no `unknown`/`any` shortcuts.
4. **Every write is a Step; tools return orchestration units** — never a bare
   side-effecting async function (`tools-return-orchestration-units.md`).
5. **Timing = envelope, ceilings = loaded-host worst case, polls return
   early.** Never reintroduce derived timeout scaling.
6. **Resource hygiene**: race timers cleared on settle, sockets/children
   closed and awaited, `.unref()` only for long-lived module timers — never to
   hide a leak.
7. **Ship tests with every symbol, run them, and report honestly** — a claim
   of "done" requires green output in hand; gaps are surfaced, not silent
   (`execute-the-entire-plan.md`).
8. **VCS discipline**: local edits are always fine; commits and every remote
   write happen ONLY on explicit instruction — one commit per named ask, and a
   review comment on a pushed PR authorizes a working-tree fix, never a new
   commit/push.

## Classes of mistakes to avoid (learned the hard way)

- **"The package.json is clean" is not proof a dep edge is absent** — check
  `node_modules/.pnpm/`, the lockfile, and `.pnpmfile.cjs` before declaring.
- **Before writing a new helper or type, grep** — `sleep`, `pollUntil`, retry,
  slug/enum bridges, and most domain types already exist.
- **Don't bulk re-export a generated-types package** — import at the call site.
- **Stale commented-out code is dead weight** — delete it.
- **A timer/handle that outlives its purpose is a bug even when invisible** —
  the jest "worker failed to exit gracefully" warning was a real 30s-per-stop
  production leak.
- **Concurrent validators need disjoint dynamic port ranges** — UDP
  double-binding is silent and eats forwarded transactions; never remove the
  `--dynamic-port-range` wiring.
