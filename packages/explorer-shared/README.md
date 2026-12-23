# @wireio/explorer-shared

The library behind the **WIRE platform explorer**. It reads contracts and transactions on
the three chains a WIRE cluster runs (Ethereum, Solana and the WIRE depot) and decodes
them into readable form: function names and arguments, sender, value, fees, events, errors
and the full call tree.

- **Used by:** [`@wireio/explorer-tool-cli`](../explorer-tool-cli/README.md) (`wire-explorer`,
  `wex`), and later a visual app.
- **Module format:** CommonJS.
- **Talks to:** an Ethereum JSON-RPC node (anvil), a Solana RPC node
  (`solana-test-validator`) and a WIRE `nodeop` with `chain_api_plugin` and
  `trace_api_plugin`.
- **Writes nothing.** Every call is a read; the library never signs or sends a transaction.

---

## Layers

The package has two layers.

- **Generic.** Each chain backend takes an endpoint and the interface files you give it: an
  Ethereum ABI, an Anchor IDL or a WIRE contract ABI. It knows nothing about WIRE, so it
  works on any contract.
- **Platform.** Reads a cluster's own contracts from its configuration, labels our
  addresses, resolves Ethereum proxies to their implementation ABI, and decodes OPP
  envelopes inside arguments. It is built from the generic layer.

## Generic layer

### One inspector per chain

`ChainInspector.create(chain, { endpoint, interfaces })` returns the backend for a
`ChainKind` from `@wireio/opp-typescript-models` (`EVM`, `SVM` or `WIRE`). Every backend
offers the same three reads:

| Method | Ethereum | Solana | WIRE |
|---|---|---|---|
| `state(target, options)` | Calls every view function without arguments, or one call: `{ call: "balanceOf(0x…)" }` | Decodes every account the program owns (at most `limit` of each type), or one account | Reads every table in the contract's ABI, or one (`table`, `scope`) |
| `activity(window, options)` | Scans the window's blocks, reading each block's receipts with one `eth_getBlockReceipts` request (each receipt alone on a node without it, after one warning, and any receipt the answer cannot vouch for: one from another block of that number, or with no gas price), each transaction given only a receipt of the block that lists it (a receipt read alone is asked for again, `EthereumProvider.awaitBlockReceipt`, while the node places it in another block, and the scan fails if it still does), with at most `concurrency` requests in flight (default 4); a block read ahead past the first block after the window is not needed, so its failure does not fail the scan (`blocksThroughWindow`), and a block or receipts read that fails inside the window fails it only after the transactions of every block before it are yielded, whatever the concurrency. The transactions are yielded in the chain's order, each as soon as it and every earlier one are ready (`mapConcurrentIterable`), so a slow trace holds back only those after it; traces (`debug_traceTransaction`, `callTracer`, each trace a request of its own) each transaction it yields, to decode its call tree, and, with targets, each other one neither sent to a target nor holding an event of one, to find those that reach a target through an inner call. `directOnly` finds only those sent straight to a target, and the one that deployed it; `skipTracing` also those a target emitted an event in | Pages `getSignaturesForAddress` for each target (at least one target is required) | Finds the target's actions with `/v1/trace_api/get_actions`, then reads those blocks' traces; `onblock` is left out unless `includeOnblock` |
| `transaction(id)` | Transaction, receipt and call trace; the fee includes a blob transaction's blob gas | `getParsedTransaction` | `/v1/trace_api/get_transaction_trace` |

`activity` is an async iterable. When the window ends in the future (`follow`), it keeps
polling (`pollIntervalMs`, default 2 s) until the window ends or the `signal` aborts. It
polls for `arrivalGraceMs` past the end (12 s on Ethereum, 3 s on Solana, 2 s on WIRE by
default), because the window's last blocks can arrive after it.

### What a decoded transaction holds

`DecodedTransaction` is the same shape on every chain: chain, id, block or slot, time,
status, sender, fee, error, balance changes and details, plus a tree of `DecodedCall`s.
Each call holds its kind, target, function, selector, named and typed arguments, accounts
(Solana), value, result, error, events, details and child calls.

| Chain | Calls | Events | Errors |
|---|---|---|---|
| Ethereum | The `callTracer` frame tree (`call`, `delegatecall`, `staticcall`, `create`…). Without tracing, the top-level call alone | Each frame's logs, decoded with any ABI that knows the topic | `Error(string)`, `Panic(uint256)` with its reason, or a custom error from the ABIs |
| Solana | Top-level instructions with their inner instructions (CPIs) nested by stack height | `Program data:` logs decoded with the IDL | `AnchorError` from the logs, an IDL error code, an Anchor framework code, or the runtime's own error |
| WIRE | Input actions with their inline actions and notifications, from `action_ordinal` / `creator_action_ordinal` | — | `decode_error` when the node could not decode an action. Failed WIRE transactions are never traced, so they cannot be shown |

Anything without an interface is still shown, raw: an unknown selector or discriminator, an
undecodable event, the action data as hex.

### Interfaces and labels

`ContractInterface.load(file)` reads an interface file and works out which kind it is: an
Ethereum ABI (a bare ABI array or a Hardhat artifact), an Anchor IDL, or a WIRE ABI.
`InterfaceResolver` holds the interfaces and binds them to addresses:

```ts
const interfaces = new InterfaceResolver()
  .add(ContractInterface.load("SyndicationPool.json"), "0x5FbDB2315678afecb367f032d93F642f64180aa3")
```

On Ethereum, an event or error is decoded with any loaded ABI that knows it, so events a
library contract emits still decode. The WIRE backend fetches an account's ABI from the
node (`get_raw_abi`) when none is bound. `bind(contractInterface, address)` binds an
interface added earlier to one more address: the platform layer binds each proxy's
interface to its implementation, so the implementation's `DELEGATECALL` frames decode too.

`interfaces.addressBook` holds the labels shown in place of bare addresses. A label is
used wherever its address appears: as a call target, an event emitter, the sender, and
as a value. Every backend runs its decoded transactions and state through
`labelTransaction` / `labelState`, which give each argument, account, result, event
field, error field and state entry whose value is a known address a `label` beside its
`value` (the value itself stays the address). A qualified label joins its parts with
`AddressBook.joinLabel` (`liqsol_core:global_state`).

Each backend also names its chain's built-in addresses, unless the book already names
them:

- Ethereum: the precompiles, `precompile:<name>` (`precompile:modexp`). A call to one is
  shown as a call of that name with its raw `input` and `output`, without a selector.
- Solana: the system, compute budget, stake, address lookup table, SPL Token, Token-2022
  and associated token account programs (`system`, `spl-token-2022`, …, as the RPC names
  the programs it parses), the sysvars (`sysvar:rent`) and the stake config
  (`stake:config`).

### Time windows

`TimeWindow.resolve({ from, to, duration })` turns spellings into a window. It takes any
two of the three:

| Spelling | Example |
|---|---|
| Wall clock today, local time | `18:35`, `18:35:10`, `6:35pm` |
| ISO 8601 | `2026-12-04T18:35:00Z` |
| Relative to now | `-10m`, `now` |
| Duration | `30s`, `5m`, `1h30m`, `250ms`, `2d` |

`{ duration: "5m" }` is the next five minutes (`follow` is set); `{ from: "18:35", to:
"18:45" }` is a past window.

`TimeWindow.parseInstant(text, now, TimeWindow.Zone.utc)` reads one instant in UTC instead:
a wall-clock time is today in UTC, and an absolute spelling must match
`TimeWindow.UtcDateTimePattern` — an ISO 8601 date, then optionally a time (`T` or a space,
a one- or two-digit hour) and `Z` or an offset; without a zone it is UTC. Any other absolute
spelling is refused, so nothing is read in the host's zone.

### Rendering

`ExplorerRenderer.transaction(format, transaction, options)` and
`ExplorerRenderer.state(format, state, options)` print the decoded model (and
`ExplorerRenderer.contracts` a list of contracts, see below):

- `OutputFormat.text`: an indented tree with labelled addresses and formatted amounts.
  Hex longer than a 32-byte word is shortened unless `fullValues`; `color` adds terminal
  colours. A contract's state prints only the used slots of its lists, each marked with
  its position (`#3`), and counts the empty ones, unless `emptySlots`. `ListSlots`
  decides which slots are empty: `ListSlots.isBlank` (zero, `false`, empty, all-zero
  bytes or an all-zero address, or a record or list of those) and `ListSlots.used` (the
  slots left after the blanks and a trailing run of at least
  `ListSlots.MinimumFillerRun` identical records, the way a program fills unused slots
  with a sentinel). Transactions print every element.
- `OutputFormat.json`: the same model with bigints as decimal strings and the chain by
  name. This is the contract a visual app reads.

## Platform layer

### The cluster's contracts

`ClusterContractRegistry.create(clusterPath)` reads `<clusterPath>/cluster-config.json`
and lists the cluster's contracts on each chain as `ClusterContract`s (chain, label,
address, aliases, interface and, for a proxy, its implementation).

It first probes each chain's node (`ClusterContractRegistry.probeNodes`, one HTTP
liveness check of each endpoint with the harness's `probeEndpoint`). A cluster none of
whose nodes answers is refused: `cluster <path> is not running: no node answers (EVM <host>,
SVM <host>, WIRE <host>)`. Nothing is read from a node that does not answer; one warning names
it, and its chain's contracts come from the cluster's records alone (an Ethereum proxy is
not resolved, and its artifact is matched by name). `assertEndpoint(chain)` gives a chain's
endpoint to every reader and throws `the cluster's <chain> node (<host>) does not answer`
for such a chain.

| Chain | Contracts | Interfaces |
|---|---|---|
| Ethereum | The deployment address files (`outpost-addrs.json`, `liqeth-addrs.json`) | The wire-ethereum build artifacts. A proxy's EIP-1967 implementation is read from the node and matched to an artifact of the address book's name for it, or of another version of that name, by bytecode (at least 90% equal), else by the function selectors in its code; with neither, the name's highest version is used. An address without code is left unbound. Every artifact is loaded, so an event or error from any contract decodes. The implementation is labelled `<proxy>:implementation` and bound to the proxy's interface. |
| Solana | The four wire-solana programs | Their IDLs. Labelled: each program's single-seed PDAs (`liqsol_core:outpost_global_state`), the outpost's accounts `SolanaLiqSyndicationTool.deriveBasePdas` derives (`liqsol_core:bucket_token_account`, its user records, the transfer hook's meta list, the OPP config and buffer) and the cluster's mints (`mint:LIQSOL`). |
| WIRE | Every system contract account | The ABI the node returns (`get_raw_abi`) |

The registry provides one `InterfaceResolver` with every interface and label, and each
answering chain's endpoint. `find(query)` looks a contract up by address, label or alias.

It also labels the external wallets linked to WIRE accounts
(`ClusterContractDiscovery.readLinkedWallets`): every row of `sysio.authex::links` whose
key is an Ethereum (`PUB_EM_`) or Solana (`PUB_ED_`) key labels the address that key
derives with the linked account. The batch operators' outpost keys therefore show as
`batchop.a`, and a user's linked wallet as their WIRE account. A key linked to several
accounts takes the lowest-keyed row's account. A contract's or PDA's name wins over a
wallet label. When the WIRE node does not answer, or its `links` read fails, the registry
logs a warning and labels no wallets.

### OPP payloads

`OppEnricher.enrich(transaction)` adds a decoded value to each argument that carries OPP
bytes, by the rules in `OppPayloadRules`:

| Chain | Function or event | Argument | Decoded as |
|---|---|---|---|
| Ethereum | `epochIn` | `envelopeData` | Envelope |
| Ethereum | `OPPEnvelope` | `data` | Envelope |
| Ethereum | `OutboundMessage` | `message` | Message |
| Ethereum | `publishOutboundEnvelope` | `messages` | Message list |
| Ethereum | `addAttestation`, `handleInternalAttestation` | `data` | Attestation of `attestationType` |
| Solana | `epoch_in` | `chunk_data` | Envelope, when the chunk holds all `total_bytes` |
| WIRE | `sysio.msgch::deliver` | `data` | Envelope |
| WIRE | `sysio.msgch::queueout` | `data` | Attestation of `attest_type` |

`OppValue` turns the generated protobuf messages into readable values: enum names, bytes
as hex, and each attestation decoded by its type (or kept as hex with the reason when it
cannot be).

### Compositions

- `PlatformActivity.stream(registry, window, options)` reads the window on every chain
  (or the chosen `chains` and `contracts`) and yields one decoded, enriched timeline: in
  time order for a past window, in arrival order when followed. Stopping early aborts
  every chain's reading.
- `PlatformTrace.transaction(registry, id)` finds the chain from the id's form (`0x` + 64
  hex digits for Ethereum, 64 hex digits for WIRE, a base58 signature for Solana) and
  returns the decoded, enriched transaction.

`ExplorerRenderer.contracts(format, contracts)` prints a registry's contracts as aligned
text or JSON.

### Following a transaction through OPP

`OppFollower.follow(registry, transaction, { maxHops })` returns an `OppTrace`: the
transaction, then one `OppHop` per envelope its data crossed a chain in, and the payloads
it could not follow with the reason. Each hop holds the envelope (epoch, direction,
checksum, time, attestation types, batch operators) and the destination chain's
transactions that delivered it and, on Solana, dispatched it.

1. **Where the data went.** `OppEnricher.payloads(transaction)` lists the transaction's
   OPP payloads, undecoded, with their member's other arguments. An envelope it delivers
   or emits is followed directly. An attestation or message it queued is looked up in the
   cluster's OPP store (`OppEnvelopeStore`, read from `<cluster>/data/opp-debugging/`) by
   type and bytes. The same bytes can cross more than once (a roster goes to each outpost,
   every epoch), so the envelope taken is the first one the transaction's chain sent, to
   the outpost the payload names, once the transaction had queued it. A failed transaction
   has no payloads and delivers or dispatches nothing, nor does a call that reverted inside
   a successful one (`DecodedTransaction.effectiveCalls`).
2. **Who delivered it.** An envelope is identified by its storage checksum, the leading
   16 hex digits of the sha256 of its bytes (`envelopeStorageChecksum` in
   `@wireio/debugging-shared`, the same key the debugging server files it under).
   `OppDeliveryRoutes` names each chain's receiving contract and member; the destination
   contract's transactions from a minute before the envelope's epoch timestamp to one
   protocol hop after it (`ProtocolTiming.SingleHopBudgetMs`) are matched by checksum.
3. **Solana chunks.** Solana deliveries arrive in `epoch_in` chunks. A sender's chunks
   for one epoch are put in `chunk_index` order and joined before hashing; the terminal
   call (`chunk_index == total_chunks`, no data) belongs to the same delivery. The
   epoch's later `dispatch_attestations` cranks are listed as dispatches.
4. **Further hops.** With `maxHops` above 1, the next hop starts from the deliveries and
   dispatches just found, for example the outbound envelope an Ethereum `epochIn` emitted
   when it reached consensus. An envelope already followed is not followed again.

| Chain | Receives with | Separate dispatch |
|---|---|---|
| Ethereum | `OPPInbound.epochIn(envelopeData)` | none: it runs inside the delivery that reaches consensus |
| Solana | `liqsol_core.epoch_in(chunk_data)`, chunked | `dispatch_attestations(epoch_index)` |
| WIRE | `sysio.msgch::deliver(data)` | none: it runs inline in the delivery that reaches consensus |

A trace can only reach what the cluster recorded: an attestation whose envelope the store
does not hold is reported as not followed, and a delivery older than the chain keeps (a
restarted anvil's traces, a small Solana ledger) is not found.
`ExplorerRenderer.trace(format, trace)` prints the trace as text or JSON.

## Staking layer

Reads a liqETH deployment on a live Ethereum network or a local anvil, named by a
network profile rather than a cluster directory.

- **Profiles.** `NetworkProfiles.load(file?)` reads the profiles document
  (`ExplorerPaths.networksFile()`: `$WEX_NETWORKS_FILE`, else
  `~/.config/wex/networks.json`); `.assert(name)` returns one profile with its paths made
  absolute. A `NetworkEndpoint` is `{ url }` or `{ env }`; `NetworkEndpoint.describe`
  names it by host or variable, never by its URL's path.
- **`EthereumProvider`** is the JSON-RPC provider of every Ethereum read
  (`ChainInspectorEVM.provider` and contract discovery). It sends a request, or a batch,
  again after a transient failure (`EthereumProvider.isTransient`: a 5xx or 429 answer, a
  timeout, a dropped connection), and names the node by its host in any failure, where
  ethers would print the whole URL. A request of the `debug_` or `trace_` namespaces
  (`EthereumProvider.UnbatchedMethodPattern`) is sent alone, never in ethers' JSON-RPC batch,
  since some nodes refuse those methods inside a batch (Alchemy's batches leave out its debug
  and trace APIs); every other request is batched. A read still unanswered after its tries fails:
  `ChainInspectorEVM` records a view's *revert* as its entry's error, never a read the
  node did not answer, which would otherwise end an array early or drop a figure.
- **`NetworkContractRegistry.create(network)`** checks the node's chain id against the
  profile, then reads the address book through the same discovery as a cluster: each
  proxy matched to its implementation artifact, labels and interfaces registered.
  It is a `PinnedContractRegistry`: as of one `block` (`create(network, environment, block)`,
  a whole number from 0 up; by default `PinDepth` below the latest, or 0 on a chain shorter
  than that), at which each proxy is matched to the implementation it had and from which
  every staking view and capture reads. State the node does not keep there is an error, not
  a guess at the version. `NetworkContractRegistry.Chain` is the chain a profile's
  deployment is on (Ethereum). For the generic commands' `-n`, `assertAddresses(query)`
  names the addresses of a contract by its name, any of its address book names, or its
  address in any spelling ethers accepts (checksummed or not, without `0x`, or ICAP; an
  address the book does not record is itself, checksummed), and `assertInterface(name)`
  names an interface: of the contract labelled with the name (as matched to its code),
  else the compiled artifact of that contract name (spelled as given, or as the address
  book spells the other name it matched, since names compare without case and artifact
  names with it), else of a contract the address book also calls by it, so an address
  book's earlier-version names (`WithdrawalQueueV2`, or `withdrawalqueuev2`) reach their
  own artifacts. Each refuses a name it cannot find, listing the
  deployment's contracts.
- **Events.** `EthereumLogScanner` scans `eth_getLogs` in address groups and block
  ranges no wider than its learned limit (`blockRangeLimit`), which halves the span of
  each request the node refuses and holds for the scanner's life; a request the node did
  not answer fails the scan without narrowing anything. `windows(…)` yields each
  answered request as it arrives; `scan(…)` collects them. `EthereumLogCache` keeps
  decoded-ready logs per address up to the finalized block, one JSON Lines file each,
  saving after every window, and scans only the blocks after them.
- **`BeaconClient`** reads the beacon API (genesis, spec, headers, finality checkpoints,
  validators, balances, pending deposits) from the first configured node that answers. A failure names each
  node by host only. A node URL's own query, such as an access key, goes with every request.
- **liqETH.** `LiqEthDeployment` finds the liqETH contracts in a registry with their
  matched versions. `LiqEthReader` makes each distinct call once at one block, recording
  every call and its decoded answer, and skips a call the contract's version lacks.
  `LiqEthCallPlan.read` drives it through validators, keys, operators, the yield oracle,
  withdrawals and roles, taking its arguments from the views and events.
  `LiqEthPendingKeys.read` walks KeyBondManager's pending-key list in storage, using the
  artifact's storage layout (`EthereumArtifactIndex.readStorageLayout`).
- **`LiqEthCapture.run(context, outputPath, options)`** writes all of it to a directory
  and returns its `Manifest`; `ExplorerRenderer.capture(format, manifest)` prints the
  manifest. The files go through a `StagedDirectory`: written to a temporary directory of
  the run's own, then put in place all at once, under a lock (`DirectoryPublication`). The
  files replaced are kept aside, with a journal, until the last is in place, so a capture
  that fails leaves an earlier one there unchanged, and one that is killed has it put back by
  the next (`recover`). They stay kept aside until all are put back, so a disk that cannot be
  read loses none. A capture that succeeds removes the files of the one it replaces, as
  listed in the manifest there once it holds the lock, that it did not write; when it
  cannot read that manifest or look at those files, or a file that manifest does not list is
  where one of its own is to be, it fails before it changes any. No file is
  written, moved or removed through a symbolic link (`ConfinedDirectory`).
  `wex staking capture` is its command line.
- **Keys.** `LiqEthDiscovery` finds every key digest: KeyBondManager's pending queue,
  its key records, the deposit events, and `readUploads` for keys uploaded before
  version 2, whose `KeyUploaded` events carry only a sequence number: it reads each
  upload's `uploadKey` call (`ChainInspectorEVM.transactionCall`), returning each key
  with its upload's transaction, and hashes its pubkey (`pubkeyDigest`). A registry also registers each Ethereum contract's earlier artifact
  versions, unbound and searched after the bound one, so events an earlier version emitted
  still decode.
- **Staking views.** `StakingInspector.create(chain, context, options)` is the one entry
  point (`assertSupported` refuses Solana, which has no views yet). `validators(options)`
  returns a `StakingValidator.List`: every key in its `StakingValidatorStage`, its queue
  place (the pool's, or the beacon chain's with the ETH ahead and the earliest activation),
  and its beacon record when a beacon node answers, both as of the slot of the block read. `operators(options)` returns a
  `StakingOperator.List`: bond, reservation, penalties, spare keys and a
  `StakingOperatorVerdict` per operator. `selectValidators` / `selectOperators` apply
  `--state`, `--operator` and `--can-add`. `ExplorerRenderer.validators` /
  `.operators` print them as tables (`TextTable`) or JSON.
- **Balance recording.** Beacon nodes serve no state older than the newest finalized
  epoch's first slot, so a balance must be kept while its epoch is that one. The slot
  comes from the epoch's number (`BeaconClient.finalityCheckpoints`,
  `BeaconTime.epochSlot`), never from the finalized block's header: the slot may have no
  block, and nodes drop the state of the block before it.
  `BeaconBalanceStore` (a profile's `balances/`, JSON Lines per `ShardSlots` slots, every
  write under a file lock) holds `BeaconBalanceReading`s: validator → gwei at a slot,
  from a beacon node (`BeaconBalanceSource.beacon`) or a confirmed crank snapshot
  (`snapshot`); a stored balance is never replaced. `StakingInspector.record()` runs one
  `LiqEthBalanceRecorder.record` pass and returns a `StakingBalanceRecord.List`: the
  finalized epoch's balances stored, the open and last round targets
  (`LiqEthYieldRounds.readTargets`) placed against it, and each snapshot of the profile's
  `yieldSnapshotsPath` (`LiqEthYieldSnapshots`) imported only when its slot is one its
  round's target allows (`LiqEthYieldSnapshots.slots`), the round is final at the finalized
  block, and `LiqEthYieldRounds.balancesRoot` over its balances equals the root its round's
  winning submission committed (`finalizedRounds`, `readCommittedRoot`). Each slot carries a
  `StakingBalanceRecordReason` and a `StakingBalanceRecordOutcome`; `recent` counts the
  last day's epochs and lists those the store has no beacon reading of
  (`LiqEthBalanceRecorder.recentEpochs`), and `StakingBalanceRecord.failure` says why a
  run did not keep all the finalized epoch's balances (`incomplete` when some are missing). The validators and
  operators views run the same pass without snapshots after a successful beacon read,
  logging a failure and going on. `ExplorerRenderer.balances` prints a run.
- **Flows of funds.** `StakingInspector.flows()` returns `StakingFlows` (`LiqEthFlows`):
  coming in, the deposit reserve and the keys it can fund now, the stake buffer and the
  deposits on their way to the beacon chain with their queue places; going out, top-ups
  (`StakingTopUpState`), exit requests, validators leaving (`StakingExitKind`), ETH
  received and not yet swept, and the withdrawal requests (`StakingWithdrawalState`) with
  the ETH that covers them. `ExplorerRenderer.flows` prints them.
- **Yield rounds.** `StakingInspector.rounds({ last, allEarnings })` returns a
  `StakingRound.List` (`LiqEthRounds`): each round's reports (disproved ones flagged),
  winner, yield (V3's `YieldApplied` gain less loss, else the token's index event), index,
  period and stake, the open round last. `LiqEthRounds.readClock` maps targets to slots
  from StakingModule's `GENESIS_TIME` / `SECONDS_PER_SLOT` / `SLOTS_PER_EPOCH`. A round's
  `StakingRound.Earnings` per validator come from the balance store at its two targets
  (`StakingEarningsBasis.recorded`, or `deposit` for a validator activated in it): change,
  top-ups, withdrawals (a full exit's balance at its withdrawable epoch included) and
  earned; `oracle` carries the winning report's change only where it differs, read from
  V3's `YieldRevealed` or V2's `yieldReveal` call (`readReveal`). `ExplorerRenderer.rounds`
  prints a rounds table and each listed round's earnings.
- **One oracle round.** `StakingInspector.submittal({ at })` returns a `StakingSubmittal`
  (`LiqEthSubmittal`), read at the pinned block without the beacon chain (its source is a
  `StakingChainSource`). `LiqEthSubmittal.play` rebuilds the oracle's rounds from its events in
  chain order: a first `YieldSubmitted` or a `WindowReopened` opens one, `Finalized`, the next
  round's `WindowReopened` or V3's `YieldRoundExpired` ends it; the round number restarts at 1
  after a finalized round and counts on through a reopen or an expiry, so a round is found by
  time, never by number (`LiqEthSubmittal.select`: the last round whose first report landed
  before `at`). The events may begin after the oracle's first round, so the first round they
  hold takes the number the first event naming it gives — a reopen, an expiry, `YieldApplied`,
  `YieldRoundResumed` or a disprove's `BondSlashed`, else `curMeta` while it is the only round
  and open — and the events are played with it. A reopen keeps its round's target, which
  YieldOracleV1's `WindowReopened` does not name, so the round takes the target of the one it
  closed. An open round no resolve can finalize (no valid report after the reveal window, or
  more than one after the resolution window) carries its `reopenReason` and `reopenableFrom`
  instead of `resolvableFrom`; a round whose last valid report was disproved is reopenable from
  that disproof. An open YieldOracleV1 round (`LiqEthSubmittal.FirstOracleVersion`) follows that
  version's own rules: no reveal window, a lone report finalized even when disproved, and never
  a `reopenableFrom`, since it takes no report after the challenge window. Each report follows
  its `BondLocked`, `YieldRevealed`, `YieldDisproved` and the `BondSlashed` / `BondUnlocked` that
  settled its bond; a transaction that settles bonds and is no submit, disprove, reopen or
  expiry is a resolve call, and so is the one that emits YieldOracleV1's `WindowReopened`, which
  settles none. That version has no slash pot: its finalize pays the winner the other submitters'
  bonds (`BondUnlocked` with a `winner` who is not the `loser`), so such a bond is `awarded`, with
  its `recipient`, rather than `returned`, and the round has no `reward` (V1's `winnerReward` is
  the sum of the bonds it unlocked, the winner's own included). `LiqEthSubmittal.read` adds the
  blocks' times, each submit, disprove and resolve transaction's sender and call
  (`ChainInspectorEVM.sentCall`: V3's gain and loss sums or V2's yield, the disproved
  validator and V3's claimed balance), the window lengths and bond, and for the open round
  YieldOracleV3's `windowEnds`, `pausedAt`, `ROUND_EXPIRY_GRACE` and each report's
  `revealRequired`. `ExplorerRenderer.submittal` prints every time in UTC.
- **Yield.** `StakingInspector.yield()` returns `StakingYield` (`LiqEthYield`): the
  validators' yield over every finalized round and its average a round, the holders'
  index, DepositManager's configured subsidy rate (or why it was not read), and one
  `StakingYield.Window` per `StakingYieldWindow` (the last round, 7 and 30 days, since the
  start): the rounds in it, their yield, the validators' rate on their stake
  (`LiqEthYield.annualRate` over stake × period), the holders' rate from their index
  (`indexAt`), the value shifted to the holders (`ValueShiftedFrom`) and the deposit fees.
  `ExplorerRenderer.yieldOf` prints it.
- **One validator.** `StakingInspector.validator(id, { readings })` returns a
  `StakingValidatorDetail` (`LiqEthValidatorDetail`); `findValidator` takes a decimal
  index, a public key or a key's id, in any letter case. The detail holds the validator,
  when its activation, exit and withdrawable epochs fall (from StakingModule's clock), and
  every event the pool emitted about it: `LifecycleRules` lists each liqETH event about one
  validator with the arguments that can name it (`Naming`: the key's id, a list of ids,
  the public key, or the index), and `identityOf` gives the ids a key goes by: its digest,
  and under version 1 the sequence number its upload took (the `KeyUploaded` event in its
  `uploadKey` transaction). KeyBondManager V2 and later emit no event when a key is
  registered, so such a key's events start at its deposit. Its balances are the latest
  `readings` (default `StakingValidatorDetail.DefaultReadings`) the profile's
  `BeaconBalanceStore` holds (`history(index)`, oldest first, the first stored kept), and
  its earnings are its row of each finalized round, as `rounds` gives them; without a
  clock, times and rounds are left out with a warning. `ExplorerRenderer.validator` prints
  it as facts, then tables of its events, balances and earnings.
- **Summary.** `StakingInspector.summary()` returns a `StakingSummary`
  (`StakingSummary.create`) from one read: the validators by stage, how many the beacon
  chain reports and their balance, the operators that can add a key and their spare keys,
  each flow as a count or amount, and, when the pool has a yield oracle, the yield, index,
  subsidy rate and each window's validator and holder rates. `ExplorerRenderer.summary`
  prints it.

## Development

```bash
pnpm --filter @wireio/explorer-shared build
pnpm --filter @wireio/explorer-shared test
```

The tests replace each node's RPC with fixtures built by the chain's own encoders
(ethers, Anchor's Borsh coders, sdk-core's serializer), so they need no running cluster.
