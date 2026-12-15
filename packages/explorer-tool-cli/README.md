# @wireio/explorer-tool-cli

`wex` (also installed as `wire-explorer`) is the command line of the **WIRE platform
explorer**. It reads contracts and transactions on Ethereum, Solana and the WIRE depot
and prints them as readable text or JSON: functions and their arguments, sender, value,
fees, events, errors and the inner call tree.

- **Library:** all reading and decoding lives in
  [`@wireio/explorer-shared`](../explorer-shared/README.md); this package is the command
  line around it.
- **Writes nothing.** Every command is a read. `wex` never signs or sends a transaction.
- **Output:** command data goes to stdout and diagnostics to stderr, so
  `wex … --json | jq` works. Control characters in data read from a chain (which could
  otherwise move the cursor or rewrite what a terminal shows) print escaped: `\n`,
  `\u001b`.

---

## Install and tab completion

`wex` runs from this package's build. Put it on your `PATH` once, then install the
completion script for your shell:

```bash
pnpm --filter @wireio/explorer-tool-cli build
ln -s "$PWD/packages/explorer-tool-cli/bin/wire-explorer" ~/.local/bin/wex   # from wire-tools-ts

wex completion >> ~/.bashrc      # zsh: wex completion >> ~/.zshrc
exec $SHELL                      # or open a new terminal
```

`wex` needs Node 24.9 or later, like the rest of wire-tools-ts. If the `node` first on
your `PATH` is older (an older nvm default, for example), install a wrapper instead of the
link, naming a Node 24 binary:

```bash
printf '#!/usr/bin/env bash\nexec %s %s "$@"\n' \
  "$HOME/.nvm/versions/node/v24.21.0/bin/node" "$PWD/packages/explorer-tool-cli/bin/wire-explorer" \
  > ~/.local/bin/wex && chmod 0755 ~/.local/bin/wex
```

Tab then completes commands (`wex h<Tab>` → `history`), flags (`wex state --ch<Tab>`) and
the values of choice flags (`--chain <Tab>` → `EVM SVM WIRE`). The script is printed for
bash or zsh according to `$SHELL`, and it completes the name `wex`.

Help is built in: `wex --help` lists the commands, and `wex <command> --help` lists that
command's flags with worked examples.

## Commands

`wex` has two kinds of command:

- **Generic commands** (`state`, `history`, `tx`) read any contract through one node. You
  name the chain, the node and the interface files, or a network profile with `-n`, which
  names the node and the contracts of a liqETH deployment for you.
- **Platform commands** (`contracts`, `activity`, `inspect`, `trace`) read a whole WIRE
  cluster. You name the cluster directory and `wex` finds its contracts, their interfaces
  and the three nodes itself.
- **Staking views** (`staking summary`, the default, `staking validators`,
  `staking validator`, `staking operators`, `staking flows`, `staking rounds`,
  `staking submittal`, `staking yield`, `staking capture`, `staking record`) read a
  liqETH deployment on a
  live Ethereum network (mainnet, hoodi) or a local cluster's anvil. You name a network
  profile with `-n`.

## Generic commands

Each generic command reads one chain through one node. The connection flags are shared:

| Flag | Meaning |
|---|---|
| `--chain EVM\|SVM\|WIRE` | The chain the node serves. Required without `-n`. |
| `--rpc <url>` | The node's RPC URL: anvil, `solana-test-validator`, or a `nodeop` with `chain_api_plugin` and `trace_api_plugin`. Required without `-n`. |
| `-n, --network <profile>` | A [network profile](#network-profiles) in place of `--chain` and `--rpc`: the profile names the Ethereum node and the deployment's contracts. `--networks-file` names the profiles document. |
| `--abi <file>` | An interface file to decode with, repeatable: an Ethereum ABI or Hardhat artifact, an Anchor IDL, or a WIRE ABI. `--abi <address>=<file>` binds it to an address. |

The first `--abi` file that names no address is bound to the command's `--address`, so
`--address 0x… --abi Pool.json` needs no `0x…=` prefix. A Hardhat artifact or an Anchor
IDL that carries its own address binds to that address. On WIRE, an account without a
bound ABI is decoded with the ABI the node returns for it.

### Reading through a network profile

`-n <profile>` reads the profile's liqETH deployment the way the staking views do. `wex`
checks the node is on the profile's chain, reads the address book, and matches each
contract to its compiled artifact by the code it runs, so its calls, events and errors
decode with no `--abi`, and the deployment's addresses print as their names. Then:

- `--address` takes a contract's name from the address book as well as an address:
  `--address StakingModule`. A name is matched without regard to case, and every name the
  address book gives an address finds it. An address may be spelled any way ethers
  accepts: checksummed or not, without `0x`, or ICAP. A name of no contract is an error
  that lists the deployment's contracts.
- `--abi` takes a name as well as a file, so the command reads a contract through
  another version's interface. A value that is an existing file is read as a file; a
  name is looked up in this order:
  1. a contract's name as `wex` prints it: that contract's matched interface
     (`--abi WithdrawalQueue` is the deployed version, not v1's artifact of that name);
  2. a compiled artifact of that contract name: `--abi WithdrawalQueueV2`, even where the
     address book records `WithdrawalQueueV2` as another name of the deployed queue.
     Artifact names are matched with case, so a name typed in another case
     (`--abi withdrawalqueuev2`) finds the artifact through the address book's spelling
     of the name it matched;
  3. any other name the address book gives a contract: that contract's matched interface.

  `wex state -n hoodi-bdj5 --address WithdrawalQueue --abi WithdrawalQueueV2` reads the
  queue's views as version 2 declared them. In `--abi <address>=<file or name>`, the
  address may be spelled any way `--address` accepts; the interface binds to the
  checksummed address, over the deployed one.
- `history` without `--address` reads every contract of the deployment, not every
  transaction on the chain.

The deployment is on Ethereum, so `--chain` can be left out (`--chain EVM` is accepted).
`-n` with `--rpc`, or with another chain, is a usage error (exit 2).

```bash
# A contract's views, by name
wex state -n hoodi-bdj5 --address StakingModule

# Everything the deployment did in the last 10 minutes
wex history -n hoodi-bdj5 --from -10m --to now

# One transaction, its contracts and the deployer's wallet named
wex tx 0x65d4… -n hoodi-bdj5
```

Reading a long window of a public Ethereum node takes time. `history` reads every block in
the window and each block's receipts (one `eth_getBlockReceipts` request per block, or one
request per transaction on a node without it). On a node that traces, it then sends one
`debug_traceTransaction` request per transaction traced:

- every transaction it shows, to decode its call tree. Without `--address` it shows every
  transaction in the window, so every one is traced.
- with `--address`, also every other transaction in the window that neither was sent to an
  address nor holds an event of one, to find those that reach it through an inner call.
  `--direct-only` skips only this search: it shows the transactions sent straight to an
  address (or creating it), and still traces each of them.

At most `--concurrency` requests (default 4) are in flight at once. Each trace is sent as a
request of its own, never in a batch, since some nodes refuse debug methods in a batch.
Blocks are read up to `--concurrency` at a time, so a round can read a few blocks past the
window's end; a failure to read one of those does not fail the command. A failure to read a
block inside the window, or its receipts, fails the command only after it has shown every
transaction of the blocks before it, whatever the `--concurrency`. Each transaction
is shown with its own block's receipt: when the node places a transaction in another
block than the one that lists it (the chain reorganized between the reads), its receipt is
asked for again, and the command fails if the node still disagrees.

### `wex state` — current state

```bash
# Ethereum: every view function that takes no arguments, read at one block
wex state --chain EVM --rpc http://127.0.0.1:8545 \
  --address 0x5FbDB2315678afecb367f032d93F642f64180aa3 --abi OPPInbound.json

# Ethereum: one call
wex state --chain EVM --rpc http://127.0.0.1:8545 \
  --address 0x5FbD… --abi LiqEthToken.json --call 'balanceOf(0xf39F…)'

# Solana: every account the program owns, at most 5 of each type
wex state --chain SVM --rpc http://127.0.0.1:8899 \
  --address <program id> --abi liqsol_core.json --limit 5

# WIRE: one table in one scope
wex state --chain WIRE --rpc http://127.0.0.1:8888 \
  --address sysio.epoch --table epochstate

# A network profile's contract, by name
wex state -n hoodi-bdj5 --address StakingModule --call 'paused()'
```

| Flag | Chain | Meaning |
|---|---|---|
| `--address` | all | The contract address, program id or account, or WIRE account; with `-n`, also a contract's name. A name of several contracts is an error: name one by its address. |
| `--call 'fn(a, b)'` | EVM | Read one function instead of every argument-less view. |
| `--account <pubkey>` | SVM | Decode one account instead of every account the program owns. |
| `--table` / `--scope` | WIRE | Read one table (scope defaults to the contract account). |
| `--limit <n>` | SVM, WIRE | At most this many accounts per type, or rows per table. |
| `--empty-slots` | all | Print every slot of the state's lists, empty ones included. |

Contract storage often keeps fixed-capacity lists: an operator roster, a message
buffer's descriptors, a validator list with room for 200. In text, `state` prints only
the used slots of a list, each marked with its position, and counts the empty ones. From
`wex inspect liqsol_core --limit 2` on a `flow-ethereum-round-trip` cluster, which prints
278 lines this way and 4,254 with `--empty-slots`:

```
  account  OperatorRegistry  8kGDyYZ9pACv4cyCDjyHoLfkTEhaVAPccPaJQLrkUBNW
    …
    operators:
      - #0
        wire_name: 4157533645205143552
        sol_address: 2Ejf2Ec7tXn1CAmyD3ztz9spd3kXMx8b1LE4eWY5FWK4
        role: 2
        status: 3
        slashed_at: 0
        terminated_at: 0
      (127 empty slots)
    groups:
      - #0 { members: [#0 2Ejf2Ec7tXn1CAmyD3ztz9spd3kXMx8b1LE4eWY5FWK4, 15 empty slots], member_count: 1 }
      (7 empty slots)
  …
  account  ValidatorList  9UGknVgoyEMUrsNhA9WNmYGnHAyLdSRM2uHV7ExZ4vGc
    …
    validators: [200 empty slots]
```

A slot is empty when it is blank (zero, `false`, empty, all-zero bytes or an all-zero
address, or a record of those), or when it belongs to a run of three or more identical
records ending the list: that is how a program marks unused slots with a sentinel value
(a `ValidatorList` slot's `registry_index: 65535`). A list with no empty slot prints as
it is. `--empty-slots` prints every slot; `--json` always holds every slot.

### `wex history` — transactions in a time window

```bash
# What reached the outpost between 18:35 and 18:45 today (local time)
wex history --chain EVM --rpc http://127.0.0.1:8545 \
  --address 0x5FbD… --abi OPPInbound.json --from 18:35 --to 18:45

# The next 5 minutes on the depot, printed as they happen
wex history --chain WIRE --rpc http://127.0.0.1:8888 --address sysio.msgch --for 5m

# The last 10 minutes of a Solana program, as JSON Lines
wex history --chain SVM --rpc http://127.0.0.1:8899 \
  --address <program id> --abi liqsol_core.json --from -10m --to now --json
```

A window takes any two of `--from`, `--to` and `--for`:

| Spelling | Example |
|---|---|
| Wall clock today, local time | `18:35`, `18:35:10`, `6:35pm` |
| ISO 8601 | `2026-12-04T18:35:00Z` |
| Relative to now | `-10m`, `now` |
| Length (`--for`) | `30s`, `5m`, `1h30m` |

`--for` alone is the next stretch from now. A window that ends in the future is
**followed**: new transactions print as their blocks arrive until the window ends. The
chain is read a little longer (12 s on Ethereum, 3 s on Solana, 2 s on WIRE), so a block
made in the window's last moments is not missed for arriving after it.
Ctrl-C stops a followed window and exits 130; a second Ctrl-C exits at once.

| Flag | Chain | Meaning |
|---|---|---|
| `--address` | all | A contract to show transactions of, repeatable; with `-n`, also a contract's name. Required on Solana. Without it, Ethereum and WIRE show every transaction in the window, and `-n` every transaction of the deployment's contracts. |
| `--direct-only` | EVM | Only transactions sent straight to an `--address`, or creating it; each is still traced, to decode it. By default the other transactions in the window are checked too: one holding an event of the address is shown, and the rest are traced to find those that reach it through an inner call. |
| `--include-onblock` | WIRE | Keep each block's `onblock` transaction. |
| `--poll-ms <ms>` | all | How often a followed window checks for new blocks (default 2000). |
| `--concurrency <n>` | EVM | The most requests in flight at once while scanning: blocks, receipts and traces (default 4). Each block's receipts are one `eth_getBlockReceipts` request; a node without that method is asked for each receipt alone, after one warning, as is a receipt answered from another block of that number (the node is on another fork). Transactions are still shown in the chain's order. |

### `wex tx` — one decoded transaction

```bash
wex tx 0x9c1f… --chain EVM --rpc http://127.0.0.1:8545 --abi OPPInbound.json --abi SyndicationPool.json
wex tx 5Kq3… --chain SVM --rpc http://127.0.0.1:8899 --abi liqsol_core.json
wex tx 3f2a… --chain WIRE --rpc http://127.0.0.1:8888
wex tx 0x65d4… -n hoodi-bdj5
```

The id is a transaction hash (Ethereum), a signature (Solana) or a transaction id (WIRE).
On Ethereum an event or error is decoded with any loaded ABI that knows it, so pass every
ABI the transaction may touch. With `-n`, every contract of the profile's deployment is
loaded already.

## Platform commands

Each platform command takes the cluster directory with `-d <cluster-path>`, or reads
`$WIRE_CLUSTER_PATH` when the flag is not given. From the cluster's `cluster-config.json`,
`wex` builds a list of its contracts:

- **Ethereum:** every contract in the cluster's deployment address files. A proxy is
  decoded with its implementation's ABI: `wex` reads the EIP-1967 implementation slot and
  matches the implementation's bytecode (or, when a different build compiled it, its
  functions) against every version of the contract in the wire-ethereum build artifacts, so `LiqEthToken` is decoded as
  `LiqEthTokenV4` rather than `V1`.
- **Solana:** the four wire-solana programs with their IDLs, plus labels for the
  `liqsol_core` PDAs, the outpost's token accounts and records, and the cluster's mints.
- **WIRE:** every system contract account, decoded with the ABI the node returns.

Every address in the output is shown by name where the cluster knows it: as a call
target, a sender, an event emitter, and as an argument, account or state value, where the
name is printed before the address (`recipient  address  batchop.a 0x001C…`). Besides the
contracts, `wex` names:

- each proxy's implementation (`SyndicationPool:implementation`), decoded with the
  proxy's ABI;
- every Ethereum address and Solana account linked to a WIRE account in
  `sysio.authex::links`, by that account: the batch operators' outpost keys show as
  `batchop.a`, `batchop.b`, …;
- the Ethereum precompiles (`precompile:modexp`, called with its raw input and output);
- Solana's own programs and sysvars (`system`, `spl-token-2022`,
  `spl-associated-token-account`, `sysvar:rent`).

The generic commands name the precompiles and Solana's programs too, and any address
whose ABI `--abi` binds. OPP payloads are
decoded wherever they appear: Ethereum `epochIn` and `OPPEnvelope`, Solana `epoch_in` (a
single-chunk envelope) and WIRE `sysio.msgch::deliver` / `queueout`.

Before reading anything, `wex` checks that each chain's node answers. A cluster none of
whose nodes answers, such as a flow's cluster after the flow has ended, fails at once with
one line:

```
[wex] contracts failed: cluster /tmp/wire-flow is not running: no node answers (EVM 127.0.0.1:10545, SVM 127.0.0.1:10899, WIRE 127.0.0.1:10888)
```

When only some nodes answer, `wex` warns once for each chain whose node does not, and
lists that chain's contracts from the cluster's records only (an Ethereum proxy matched to
its artifact by name). A command that has to read that chain fails with
`the cluster's EVM node (127.0.0.1:10545) does not answer`.

### `wex contracts` — the cluster's contracts

```bash
wex contracts -d /tmp/wire-cluster
wex contracts -d /tmp/wire-cluster --chain EVM --json
```

Each line shows the contract's name, its address, the interface that decodes it, a proxy's
implementation address, and the other names `wex` accepts for it (an artifact version, a
WIRE contract's short name).

### `wex activity` — one timeline across the chains

```bash
# The next 5 minutes on all three chains, printed as they happen
wex activity -d /tmp/wire-cluster --for 5m

# Everything the cluster's contracts did between 18:35 and 18:45, in time order
wex activity -d /tmp/wire-cluster --from 18:35 --to 18:45

# Two contracts, the last 10 minutes, as JSON Lines
wex activity -d /tmp/wire-cluster --contract OPPInbound --contract sysio.msgch --from -10m --to now --json
```

A past window is sorted by time across the chains. A followed window prints each
transaction as its chain reports it. The window flags and `--direct-only`,
`--include-onblock`, `--poll-ms` and `--concurrency` work as for `history`.

| Flag | Meaning |
|---|---|
| `--chain EVM\|SVM\|WIRE` | Only this chain, repeatable. Default: all three. |
| `--contract <name>` | Only this contract, by name, alias or address, repeatable. Default: every contract of each chain. |

### `wex inspect` — one contract by name

```bash
# An Ethereum contract's views, read through its proxy's ABI
wex inspect OPPInbound -d /tmp/wire-cluster

# A WIRE table, then the contract's transactions in the last 10 minutes
wex inspect sysio.epoch -d /tmp/wire-cluster --table epochstate --from -10m --to now
```

`inspect` prints the contract's current state, as `state` would. It takes the same
`--call`, `--account`, `--table`, `--scope`, `--limit` and `--empty-slots` flags. When a window is given,
the contract's decoded transactions in it follow the state.

### `wex trace` — one transaction, any chain

```bash
wex trace 0x9c1f… -d /tmp/wire-cluster       # Ethereum: 0x + 64 hex digits
wex trace 3f2a… -d /tmp/wire-cluster         # WIRE: 64 hex digits
wex trace 5Kq3… -d /tmp/wire-cluster         # Solana: a base58 signature
```

`trace` works out the chain from the form of the id; `--chain` names it when the id alone
does not say. The transaction is decoded with every interface the cluster has, so an event
emitted by a library contract and an OPP envelope inside an argument are both readable.

#### Following the data to the next chain

```bash
# The envelope that carried this delivery's data, and every delivery of it on WIRE
wex trace 2f2b… -d /tmp/wire-cluster --follow

# Two hops: the envelope this epochIn delivered to Ethereum, then the envelope
# Ethereum sent back to WIRE when that delivery reached consensus
wex trace 0x0dbc… -d /tmp/wire-cluster --follow --hops 2
```

`--follow` prints the transaction, then one block per hop:

```text
hop 1  OPP envelope  epoch 1  WIRE → EVM  dd7030ca7c861fd0  2026-12-04 22:30:04.000
  attestations  OPERATORS, BATCH_OPERATOR_GROUPS
  batch operators  batchop.a, batchop.c, batchop.b
  delivered by 3 transactions on EVM
    EVM 0x1805…  block 400  2026-12-04 22:30:07.000  success
      …the delivery that did the most, decoded in full…
    also  0x0dbc…  block 400  2026-12-04 22:30:07.000  0x980a…  success
    also  0x92e5…  block 400  2026-12-04 22:30:07.000  0x6277…  success
```

| Flag | Meaning |
|---|---|
| `--follow` | Follow the transaction's data through OPP: the envelope that carried it (one it delivered or emitted, or the first stored envelope that took an attestation it queued off its chain) and the destination chain's transactions that delivered it. On Solana, the epoch's `dispatch_attestations` cranks are listed as well. |
| `--hops <n>` | How many hops to follow (default 1). Each hop starts from the transactions the hop before found. Requires `--follow`. |

Envelopes are matched by the sha256 of their bytes, the key the cluster's OPP store
(`<cluster>/data/opp-debugging/`) files them under. An attestation the store holds no
envelope for is listed under `not followed` with the reason.

## Staking views

The `wex staking` views read a network's liqETH deployment: its contracts, validator
keys, operators, yield rounds and withdrawals, and the beacon chain's records of its
validators. Each view names a **network profile** with `-n <profile>`.

### Network profiles

A profile names a network's Ethereum node, its liqETH address book, the block the
deployment started at, and optionally its beacon nodes. Profiles live in one document,
`~/.config/wex/networks.json` (`$XDG_CONFIG_HOME/wex/networks.json`); `--networks-file`
or `$WEX_NETWORKS_FILE` names another.

```json
{
  "networks": {
    "hoodi-bdj4": {
      "description": "Local test run bdj4 on hoodi",
      "ethereum": {
        "chainId": 560048,
        "rpc": { "url": "https://ethereum-hoodi-rpc.publicnode.com" },
        "beacon": [{ "url": "https://lodestar.dev.wire-dev.com" }, { "env": "WEX_HOODI_BEACON" }],
        "addressBook": "~/dev/testing/liqeth-addrs-hoodi-bdj4.json",
        "deployBlock": 3780844,
        "artifactsPath": "~/dev/wire-platform/wire-ethereum",
        "yieldSnapshotsPath": "~/dev/testing/yield_snapshots-bdj4",
        "labels": { "0x8950f8c02FC146068F05C795B6Bc313A90290800": "deployer" }
      }
    }
  }
}
```

| Field | Meaning |
|---|---|
| `chainId` | The chain the node must report; `wex` refuses a node on another chain. |
| `rpc` | The Ethereum node: `{ "url": … }`, or `{ "env": "NAME" }` to read the URL from `$NAME`. |
| `beacon` | Beacon nodes, tried in order (default none). The same two forms. |
| `addressBook` | The deployment's `liqeth-addrs` JSON (name → address). |
| `deployBlock` | The first block events are scanned from. |
| `artifactsPath` | The wire-ethereum checkout whose artifacts decode the contracts (default `$WIRE_ETH_PATH`). |
| `yieldSnapshotsPath` | A yield crank's snapshot directory (`snapshot_<ts>.json`), which `wex staking record` imports from (optional). |
| `labels` | Names to show for other addresses, such as the deployer's wallet. |

A relative path is taken from the profiles document's directory, and `~` is your home
directory. **Keep keyed URLs out of the document:** a URL that carries an access key
(such as a blockpi beacon URL) goes in an environment variable named with `env`. `wex`
prints only an endpoint's host, or the variable's name, never its path or query.

### `wex staking summary` — the pool in brief

```bash
# The bdj5 pool's validators, operators, flows and yield, from one read
wex staking summary -n hoodi-bdj5

# The same: the summary is the staking group's default view
wex staking -n hoodi-bdj5

# The same for mainnet, as JSON
wex staking summary -n mainnet --json
```

```
hoodi-bdj5  block 4176451  2026-12-08 22:50:12.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com
  validators           5 · 2 deposited · 3 active
  on the beacon chain  96.3451 ETH · 3 validators
  operators            2 · 0 can add a key · 0 spare keys
  funds coming in
    deposit reserve                 0.0000 ETH · 0 of 0 waiting keys can be deposited now
    on the way to the beacon chain  2 validators · 64.0000 ETH
  funds going out
    top-ups                         0
    exit requests                   0
    leaving the beacon chain        0 validators
    received from the beacon chain  0.0000 ETH
    landed, not yet swept           0.0000 ETH
    withdrawal requests             0 unclaimed · still needed 0.0000 ETH
  yield
    validator yield  0.343242 ETH over 13 rounds
    validator APR    last round 2.51% · 7 days 2.51% · 30 days 2.39% · since start 2.33%
    holder APR       last round 1.51% · 7 days 5.75% · 30 days 3.03% · since start 1.70%
    holders' index   1.002839973
    subsidy rate     2.83% a year (configured)
```

Each line is the headline of one view, from the same read: the validators by stage and
what the beacon chain holds of them (`staking validators`), the operators that can add a
key and the keys their bonds cover beyond the reserved ones (`staking operators`), the
flows (`staking flows`), and the yield with both rates over each period (`staking
yield`). A pool without a yield oracle prints `no yield oracle` under `yield`. Run the
view itself for the rows behind a line.

### `wex staking validators` — every key and its stage

```bash
# Every key of the bdj5 pool
wex staking validators -n hoodi-bdj5

# Only the keys still waiting, in the pool's queue or the beacon chain's
wex staking validators -n hoodi-bdj5 --state registered deposited

# One operator's validators, by label or address, as JSON
wex staking validators -n mainnet --operator deployer --json
```

```
hoodi-bdj5  block 4173787  2026-12-08 13:05:12.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com
  5 validators: 2 deposited · 3 active
  STAGE        INDEX  OPERATOR  PUBKEY             DEPOSITED         QUEUE                                                         BEACON STATUS   BALANCE (ETH)  EFFECTIVE (ETH)
  deposited        -  deployer  0xae184f6217…a93a  2026-12-08 12:22  beacon 13312/13317 · 2713203 ETH ahead · earliest 2027-01-24  -                           -                -
  deposited        -  X         0x864dec3c29…5708  2026-12-08 12:22  beacon 13313/13317 · 2713235 ETH ahead · earliest 2027-01-24  -                           -                -
  active     1657045  deployer  0xaf74b7b6a6…50e2  2026-10-12 17:11                                                                active_ongoing        32.0829          32.0000
  active     1657046  deployer  0xaaeb123785…3b7e  2026-10-12 17:11                                                                active_ongoing        32.1776          32.0000
  active     1657047  deployer  0x84efa662ef…cdeb  2026-10-12 17:11                                                                active_ongoing        32.0827          32.0000
```

Each key is in one **stage**, which `--state` selects (several may be named):

| Stage | Meaning |
|---|---|
| `registered` | Registered with its bond, waiting in the pool's queue to be deposited |
| `deposited` | Its 32 ETH was deposited; the beacon chain has not activated it yet |
| `activeUnrecorded` | Active on the beacon chain, but the pool has not recorded its validator index |
| `active` | Active, and recorded in the pool |
| `exiting` | Its exit was requested or is under way |
| `withdrawn` | Exited and its balance swept back |
| `slashed` | Slashed on the beacon chain |
| `invalid` | The pool marked the key invalid |
| `unregistered` | Removed from the pool before it was deposited |

- **Queue.** A registered key shows its place in the pool's queue (`pool 1/3`). A
  deposited key shows its place in the beacon chain's deposit queue, the ETH ahead of it,
  and the earliest date it can activate at the chain's churn limit. A deposited key that
  is in neither the beacon chain nor its queue is flagged in red: `not on the beacon chain
  or in its deposit queue`.
- **Beacon columns.** With a beacon node in the profile, each deposited key shows its
  beacon status, balance and effective balance, as of the block read. Without one, or when
  no beacon node answers, those columns are left out and the first line says why. Beacon
  nodes keep recent states only, so an older `--block` may have none.
- **Keys from every version.** Keys are found from KeyBondManager's queue and its
  records, the deposit events, and, for keys uploaded before version 2, the `uploadKey`
  transactions their `KeyUploaded` events name (version 1 recorded only a sequence
  number). Each contract's earlier versions are registered too, so their events still
  decode after an upgrade.
- **`--operator`** takes an address in any case, or a label from the profile.

### `wex staking validator` — one validator in depth

```bash
# Validator 1657046 of the bdj5 pool, by its index
wex staking validator 1657046 -n hoodi-bdj5

# A key with no index yet, by its public key (its key's id works too)
wex staking validator 0x864dec3c2970af1a380a516fe6f5734a1f38ece7911c78a303337fb6349ef5165e95271a0a3832c72e26826a9f8d5708 -n hoodi-bdj5

# The same validator, listing its last 30 stored balances, as JSON
wex staking validator 1657046 -n hoodi-bdj5 --readings 30 --json
```

```
hoodi-bdj5  block 4176452  2026-12-08 22:50:24.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com
  validator 1657046  active
    public key  0xaaeb123785cd543e0a9708002cf5b7c81a5b560cb2b11f03dee200cf48ba714fd093401e553981ee9c6edb4593143b7e
    key id      0xb7b1c9246ddd60f8462128d7e07c7cc69131a41770db104f4a030ceb940a23de
    index       1657046 · recorded by the pool
    operator    deployer 0x8950f8c02FC146068F05C795B6Bc313A90290800
    deposited   2026-10-12 17:11
    activation  epoch 129333 · 2026-10-13 02:41
    beacon      active_ongoing · balance 32.178213373 ETH · effective 32.0000 ETH
  3 events
    TIME              EVENT                    CONTRACT       DETAIL              TRANSACTION
    2026-10-12 17:11  Deposited                StakingModule                      0xdd127a4887…c56f
    2026-10-13 14:28  ActivationEpochRecorded  StakingModule  epoch 129333        0x8670fe6281…d6e0
    2026-10-13 14:28  ActivationProofVerified  StakingModule  proofTs 1791908388  0x8670fe6281…d6e0
    (KeyBondManager V2 and later emit no event when a key is registered)
  stored balances: showing 10 of 82 · first slot 4154592 · 2026-10-15 07:48
       SLOT  TIME              BALANCE (ETH)  SOURCE
    4547840  2026-12-08 21:38   32.178140381  beacon node
    …
    4548128  2026-12-08 22:35   32.178198588  beacon node
  earnings in 13 rounds · 0.177592 ETH earned in all
    TARGET               SLOT  BEFORE (ETH)  AFTER (ETH)  CHANGE (ETH)  TOP-UPS (ETH)  WITHDRAWALS (ETH)  EARNED (ETH)  NOTE
    2026-10-15 07:48  4154592     32.000000    32.003427      0.003427       0.000000           0.000000      0.003427  from its 32 ETH deposit
    …
    2026-12-08 13:44  4545470     32.087209    32.177592      0.090383       0.000000           0.000000      0.090383
```

- **The id** is a decimal validator index, a public key (`0x` + 96 hex digits) or the
  key's id (its digest, `0x` + 64 hex digits), in any letter case.
- **Facts.** Its key, key id, index (or the beacon chain's, when the pool has not recorded
  it), operator, deposit time, queue place, and when its activation, exit and
  withdrawable epochs fall, from StakingModule's record of the beacon chain's clock.
- **Events.** Every event the pool emitted about it, in order, each with the arguments
  that do not merely name it (`DETAIL`) and its transaction: the upload (version 1),
  deposit, index updates, activation records and proofs, deferrals and swaps, top-ups,
  exit requests, forced exits, withdrawal records and proofs, removal and invalidation.
  A key uploaded under version 1 is named in its events by the sequence number its upload
  took, which `wex` finds through the upload's transaction. KeyBondManager V2 and later
  emit no event when a key is registered, so such a key's events start at its deposit.
- **Stored balances.** The latest `--readings` (default 10) balances `wex staking record`
  stored for it, from a beacon node or a confirmed crank snapshot, with how many are
  stored and the first one. A validator without an index has none.
- **Earnings.** Its row of each finalized yield round, as `wex staking rounds --earnings`
  prints it, and the total earned. A pool whose StakingModule records no clock leaves out
  the times and the rounds, with a warning.

### `wex staking operators` — who can add a key

```bash
# Every operator, with its bond and whether it can add a key now
wex staking operators -n hoodi-bdj5

# Only the operators whose bond covers another key
wex staking operators -n mainnet --can-add
```

```
hoodi-bdj5  block 4173788  2026-12-08 13:05:24.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com
  2 operators · 0 can add a key
  OPERATOR  ADDRESS                                     BOND (liqETH)  RESERVED (liqETH)  SPARE KEYS  KEYS                   CAN ADD A KEY
  deployer  0x8950f8c02FC146068F05C795B6Bc313A90290800       128.1665           128.0000           0  1 deposited, 3 active  no: bond fully reserved
  X         0x22AbC0DA6dd4A6B36c7007eC06FDF8f89552A2E8        32.0000            32.0000           0  1 deposited            no: bond fully reserved
```

An operator is any account a bond, deposit or purse event names, or a key names as its
operator. For each, the view reads its
bond, the bond its keys reserve, any penalties, and the keys its spare bond still covers
(`excessKeyBondedCapacity`). The last column gives the verdict:

| Verdict | Meaning |
|---|---|
| `yes: N keys` | Its spare bond covers N more keys |
| `no: bond fully reserved` | Every bonded token is reserved by its keys |
| `no: penalties outstanding` | It owes penalties, which block new keys |
| `no: purse short of its bond` | The capacity call reverted because its purse holds less than its bond |
| `no: never bonded` | It has no bond purse (the contract never initialized it) |
| `no: capacity unreadable` | The capacity call reverted for another reason, shown in brackets |

### `wex staking flows` — funds coming in and going out

```bash
# What is waiting to be staked, on its way to the beacon chain, and leaving it
wex staking flows -n hoodi-bdj5

# The same for mainnet, as JSON
wex staking flows -n mainnet --json
```

```
hoodi-bdj5  block 4174782  2026-12-08 16:43:12.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com
  funds coming in
    deposit reserve                 0.0000 ETH · 0 of 0 waiting keys can be deposited now (32.0000 ETH each)
    stake buffer                    0.0000 ETH · top-ups draw on it
    on the way to the beacon chain  2 validators · 64.0000 ETH
      STAGE      INDEX  OPERATOR  PUBKEY             DEPOSITED         QUEUE                                                         BEACON STATUS  BALANCE (ETH)  EFFECTIVE (ETH)
      deposited      -  deployer  0xae184f6217…a93a  2026-12-08 12:22  beacon 13308/13329 · 2705011 ETH ahead · earliest 2027-01-24  -                          -                -
      deposited      -  X         0x864dec3c29…5708  2026-12-08 12:22  beacon 13309/13329 · 2705043 ETH ahead · earliest 2027-01-24  -                          -                -
  funds going out
    top-ups                                    0 top-ups · 0.0000 ETH
    exit requests                              0 requests
    partial exits requested, not yet received  0.0000 ETH
    leaving the beacon chain                   0 validators
    received from the beacon chain             0.0000 ETH
    landed, not yet swept                      0.0000 ETH
    withdrawal requests                        0 unclaimed · 0 claimed · covered 0.0000 ETH · still needed 0.0000 ETH
```

**Coming in:**
- **deposit reserve**: ETH StakingModule holds for operators' keys, and how many waiting
  keys it can deposit now, at 32 ETH each;
- **stake buffer**: ETH not yet staked, which top-ups draw on;
- **on the way to the beacon chain**: keys deposited but not yet active, with their place
  in the beacon chain's deposit queue (`pending_deposits`) and the earliest activation.
  The queue columns need a beacon node.

**Going out:**
- **top-ups**: extra ETH sent to an active validator, queued or applied;
- **exit requests** and **partial exits requested, not yet received**: from `ExitRequested`;
- **leaving the beacon chain**: validators exiting, with their withdrawable epoch;
- **received from the beacon chain** and **landed, not yet swept**: ETH that came back;
- **withdrawal requests**: the users' requests (unclaimed, claimed), the ETH that covers
  them, and the ETH still needed.

### `wex staking rounds` — yield rounds and what each validator earned

```bash
# The last 10 rounds, and each validator's earnings in the latest one
wex staking rounds -n hoodi-bdj5

# The last 3 rounds, with every listed round's earnings
wex staking rounds -n hoodi-bdj4 --last 3 --earnings

# The same for mainnet, as JSON
wex staking rounds -n mainnet --json
```

```
hoodi-bdj5  block 4174783  2026-12-08 16:43:24.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com
  13 rounds finalized · showing 3
  TARGET               SLOT  STATE      REPORTS          WINNER    YIELD (ETH)  STAKE (ETH)  PERIOD        INDEX  FINALIZED
  2026-11-11 17:34  4352224  finalized  1                deployer     0.000816    96.165150   4.1 h  1.001728814  2026-11-11 17:53
  2026-11-11 20:27  4353088  finalized  2 · 1 disproved  deployer     0.000581    96.165966   2.9 h  1.001734871  2026-11-11 20:53
  2026-12-08 13:44  4545470  finalized  1                deployer     0.176694    96.166548  26.7 d  1.002839973  2026-12-08 14:12
  earnings in the round of 2026-12-08 13:44 (slot 4545470)
    VALIDATOR  BEFORE (ETH)  AFTER (ETH)  CHANGE (ETH)  TOP-UPS (ETH)  WITHDRAWALS (ETH)  EARNED (ETH)
      1657045     32.039680    32.082924      0.043243       0.000000           0.000000      0.043243
      1657046     32.087209    32.177592      0.090383       0.000000           0.000000      0.090383
      1657047     32.039658    32.082726      0.043068       0.000000           0.000000      0.043068
```

| Flag | Meaning |
|---|---|
| `--last <n>` | How many finalized rounds to list, newest last (default 10). An open round is listed after them |
| `--earnings` | List every listed round's earnings, not only the latest finalized round's |

Each round shows its reports (`2 · 1 disproved` is a round where a false report was
challenged and lost), its winner, the yield the oracle applied, the stake that earned
it (the round's starting balances; absent for the first round), the period since the
previous round and the holders' index after it.

A validator's **earnings** come from the balances `wex` recorded at the two round targets
(see [`wex staking record`](#wex-staking-record--keep-each-epochs-balances)):

- **earned** = change − top-ups + withdrawals in the round;
- a validator activated during the round starts from its 32 ETH deposit
  (note `from its 32 ETH deposit`);
- a validator that left counts the balance it left with as withdrawn in the round that
  balance was paid out (its recorded balance fell to nothing), which can be rounds after
  its withdrawable epoch; until that payout is proven to the pool, the note says so and
  its earnings are unknown;
- **ORACLE** appears only when the winning report's balances differ from the ones `wex`
  recorded;
- a missing balance is named in the note (`no balance recorded at slot …`): run the
  recorder through the round, and import the crank's snapshots, to have it.

Known limits: a partial withdrawal is counted at the amount its `ExitRequested` asked for,
a top-up at the time it was sent, and the beacon chain's automatic sweeps of balance
above 32 ETH (0x01 credentials) are not seen.

### `wex staking submittal` — one yield-oracle round, report by report

```bash
# The round open now, or the last one: its reports, reveals, disproofs, bonds and resolves
wex staking submittal -n hoodi-bdj5

# The round open at 06:30 UTC on 13 December 2026, or the last to end before it
wex staking submittal -n mainnet --at "2026-12-13 06:30"

# The round open two hours ago, as JSON
wex staking submittal -n hoodi-shared --at -2h --json
```

```
hoodi-bdj5  block 4173675  2026-12-13 07:00:00 UTC
  oracle         YieldOracle 0x00000000000000000000000000000000000000A1 · bond 1.0000 ETH · windows challenge 20m, reveal 10m, resolution 10m
  rounds played  37 · showing the round at 2026-12-13 06:30:00 UTC
  round          1 · target 2026-12-13 06:00:00 UTC (slot 4550000)
  state          finalized
  started        2026-12-13 06:04:12 UTC  0x1111111111…1111
  ended          2026-12-13 06:44:13 UTC  0xffffffffff…ffff
  contested      yes
  winner         deployer 0x8950f8c02FC146068F05C795B6Bc313A90290800 · slash pot taken 1.000000 ETH · yield 0.011345 ETH
  windows
    WINDOW      FROM                     TO                       LENGTH
    challenge   2026-12-13 06:04:12 UTC  2026-12-13 06:24:12 UTC     20m
    reveal      2026-12-13 06:24:13 UTC  2026-12-13 06:34:12 UTC     10m
    resolution  2026-12-13 06:34:13 UTC  2026-12-13 06:44:12 UTC     10m
  reports
    report 1 · deployer 0x8950f8c02FC146068F05C795B6Bc313A90290800
      submitted  2026-12-13 06:04:12 UTC  0x1111111111…1111
      root       0xababababab…abab
      sums       gain 0.012345 ETH · loss 0.001000 ETH · 2 activated
      reveal     owed · revealed 2026-12-13 06:25:00 UTC  0x3333333333…3333
      bond       returned · 1.0000 ETH · 2026-12-13 06:44:13 UTC  0xffffffffff…ffff
    report 2 · 0x22AbC0DA6dd4A6B36c7007eC06FDF8f89552A2E8
      submitted  2026-12-13 06:10:00 UTC  0x2222222222…2222
      sums       yield 0.099000 ETH
      reveal     owed · not revealed
      disproved  2026-12-13 06:40:00 UTC  0x5555555555…5555 · by deployer · validator 1657045 · claimed 32.100000000 ETH
      bond       slashed · 1.0000 ETH · 2026-12-13 06:40:00 UTC  0x5555555555…5555
  resolve calls
    TIME                     SENDER    FINALIZED  BONDS RETURNED  BONDS SLASHED  TRANSACTION
    2026-12-13 06:44:13 UTC  deployer  yes                     1              0  0xffffffffff…ffff
```

| Flag | Meaning |
|---|---|
| `--at <time>` | The moment whose round to show (default now). See the spellings below |

**Every time is UTC**, printed with `UTC`, in the view and in `--at`:

- a date-time without a zone (`2026-12-13 06:30`, `2026-12-13 6:30`, `2026-12-13T06:30:10`) is UTC;
- a clock time alone (`06:30`, `6:30pm`, `06:30:10`) is that time today, UTC;
- a relative time (`-2h`, `-30m`) counts back from now, and `now` is now;
- ISO 8601 with `Z` or an offset (`2026-12-13T08:30+02:00`, `2026-12-13T08:30+0200`) is read as written.

Any other spelling (`2026/12/13 06:30`, `Dec 13 2026`) is refused rather than read in the
computer's own time zone, and an `--at` that is not a time exits 2.

**Which round.** The oracle numbers its rounds per target: a round that ends without a
winner is reopened for the same target as round 2, 3, …, and a finalized round starts the
count again at 1. So the view finds a round by time, not by number: it shows the round
whose first report landed before `--at` and which had not ended by then. A time between
rounds shows the last round to end before it, and with no `--at` the view shows the round
open now, or the last one. A round's first report starts it, and the transaction that
finalized, reopened or expired it ends it; the moment a reopen ends one round and opens the
next belongs to the round that ended. The chain is still read at the pinned block (`--block`,
by default 3 below the latest), so a later `--at` shows the round open at that block.

What it shows:

- **The oracle**: its bond and each window's length, and how many rounds it has played.
- **The round**: its number and target (the slot whose balances it reports), its state —
  open, finalized, reopened (with why: no report was revealed and left undisproved, or more
  than one was by the end of the resolution window) or expired — its start and end, any
  time a pause added to its windows, whether a second report contested it, and a finalized
  round's winner, the slash pot the winner took (YieldOracleV1 has none) and the yield the
  winning report gave.
- **An open round**: the window it is in at the block read, the first second a resolve can
  finalize it (after its challenge window, or after its resolution window when a report owes a
  reveal), the first second anyone may expire it (YieldOracleV3), and a pause. When no resolve
  can finalize it any more — no valid report (revealed and not disproved) once its reveal window
  is over, or more than one once its resolution window is — it says so, and gives the first
  second a new report for its target can reopen it instead: the second after that window, or
  the disproof that left no valid report. YieldOracleV1 takes no report after the challenge
  window, so for it the view gives no such time: there only a resolve reopens a round, once all
  its competing reports are disproved.
- **Its windows**: when the challenge, reveal and resolution windows open and close
  (YieldOracleV1 has no reveal window: its reports are revealed in the resolution window).
- **Each report**: its submitter and transaction, the root it committed, its sums (YieldOracleV3:
  gain, loss and validators activated; V2: the yield), whether it owed a reveal and when it
  revealed, its disproof (who sent it, the validator and the balance the report claimed), and
  what became of its bond: still locked, returned or slashed, and when. YieldOracleV1 pays a
  losing report's bond straight to the winner, so there the bond reads `paid to the winner`,
  with the winner's name.
- **Each resolve call**: who sent it, whether it finalized the round, and how many bonds it
  returned and slashed (a resolve settles the bonds of earlier rounds of the same target too),
  and, when a YieldOracleV1 call paid any to the winner, how many. The YieldOracleV1 call that
  reopens a round is listed with the round it closed, with no bond settled.

Not shown yet: calls that reverted (a resolve sent too early, a second report from the same
submitter) leave no event, so the view cannot see them; and a report's figures are not yet
checked against the balances `wex staking record` stores at the round's target.

### `wex staking yield` — total and average yield

```bash
# Validator yield over every round, and the APR over the last round, 7 days, 30 days and since the start
wex staking yield -n hoodi-bdj5

# The same for mainnet, as JSON
wex staking yield -n mainnet --json
```

```
hoodi-bdj5  block 4174749  2026-12-08 16:36:24.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com
  validator yield  0.343242 ETH over 13 rounds · average 0.026403 ETH a round
  holders' index   1.002839973 (since 2026-10-08 23:54)
  subsidy rate     2.83% a year (configured)
  PERIOD       FROM              TO                ROUNDS  VALIDATOR YIELD (ETH)  VALIDATOR APR  HOLDER APR  SHIFTED TO HOLDERS (ETH)  DEPOSIT FEES (ETH)
  last round   2026-11-11 20:53  2026-12-08 14:12       1               0.176694          2.51%       1.51%                  0.000000            0.000000
  7 days       2026-12-01 16:36  2026-12-08 16:36       1               0.176694          2.51%       5.75%                  0.000000            0.000000
  30 days      2026-11-08 16:36  2026-12-08 16:36       5               0.309748          2.39%       3.03%                  0.000000            0.000000
  since start  2026-10-08 23:54  2026-12-08 16:36      13               0.343242          2.33%       1.71%                  0.000000            0.000000
  APR: an annual rate, simple. Validators: yield over the stake that earned it, times the time staked (rounds with a recorded stake). Holders: the rise of their index (validator yield, deposit fees and value shifted to them).
```

Two rates sit side by side for each period:

- **VALIDATOR APR**: the validators' yield over the stake that earned it, times the time it
  was staked, for the rounds in the period that have a recorded stake;
- **HOLDER APR**: how much the liqETH holders' index rose in the period, annualized. The
  index rises with validator yield, deposit fees and value shifted to the holders (the
  subsidy, `distributeYield`), and the pool holds more than the staked ETH, so it differs
  from the validators' rate.

Both are simple annual rates, not compounded. The index moves only when a round finalizes
or a fee or shift lands, so a short period that contains a round written up from a long
gap (bdj5's 7 days above: one round covering 26.7 days) shows a high holder rate. The
**subsidy rate** line is DepositManager's configured `dailyRateBPS` (annual, despite its
name); if its read fails the line says `not read` with the reason.

### Reading options

Every staking view takes:

| Flag | Meaning |
|---|---|
| `-n`, `--network` | The network profile (required) |
| `--networks-file` | The profiles document (default `$WEX_NETWORKS_FILE`, else `~/.config/wex/networks.json`) |
| `--chain` | The pool's chain: `EVM` (default). `SVM` exits 1: Solana staking is not supported yet |
| `--block` | The number of the block to read at, 0 or more (default 3 below the latest, or 0 on a chain shorter than that). The contracts' versions and the beacon records are those of that block; an Ethereum node that does not keep its state fails the command |
| `--refresh` | Scan the profile's events again from `deployBlock` (the balance store is never cleared) |
| `--concurrency` | Reads in flight at once, 1 or more (default 4) |
| `--json` | Print JSON (bigints as decimal strings) |

### `wex staking capture` — copy a deployment

```bash
# Copy the bdj4 deployment's state, events, transactions and beacon records
wex staking capture -n hoodi-bdj4 --out ~/dev/testing/bdj4-capture/wex

# Copy mainnet as of block 24,600,000, and print the manifest as JSON
wex staking capture -n mainnet --out /tmp/mainnet --block 24600000 --json
```

The capture reads at one block, by default 3 below the latest. An earlier copy in the
directory stays as it was until this one is complete; then its files are replaced all at
once, and those this copy does not hold are removed. Files no copy wrote are left alone: when
one has the name of a file this copy is to write, the copy fails and changes nothing. If
the files cannot all be replaced, those of the earlier copy are put back; if `wex` is killed
while it replaces them, the next copy into the directory does so first. Two copies into one
directory do not mix: the last to finish is the one kept. A copy that cannot read the earlier
one's manifest, or look at the files it lists, fails and changes nothing. A copy that is
killed may leave its unfinished files in a `.wex-staged-…` directory, which the next one on
the same machine removes. A directory inside `--out` that is a symbolic link is refused. It writes:

| Path | Holds |
|---|---|
| `manifest.json` | The network, block, endpoints (hosts only), each contract's matched version, what was written, the calls these versions lack, any beacon read that failed, and the path of every other file |
| `contracts.json` | Every contract of the address book, with its interface and proxy implementation |
| `views/<Contract>.json` | Every view that takes no arguments, decoded |
| `calls/<Contract>.<function>.json` | Every call made with arguments, by key, validator index, operator, round, submitter, request id, role and array position |
| `storage/pendingKeys.json` | The keys waiting in KeyBondManager's pending queue, read from storage |
| `events/raw.jsonl`, `events/decoded.jsonl` | Every event the contracts emitted since `deployBlock` |
| `transactions/<hash>.json` | Every transaction that emitted one of those events, decoded |
| `beacon/*.json` | Genesis, spec, the finality checkpoints, the validators and balances at head and at finalized, and the pending deposits that are ours |

- **Event cache.** Every staking view scans events once and keeps them under
  `~/.cache/wex/<profile>/<chain id>/logs/` (`$XDG_CACHE_HOME/wex/…`), so two networks
  documents may give one profile name to different chains. A later run scans only the
  blocks after the last finalized block it kept; `--refresh` scans again from
  `deployBlock`. The cache is saved after each answered request, so an interrupted first
  scan continues where it stopped. The scanner halves its block range when the node
  refuses one and keeps that limit for the rest of the run, so a node that accepts 10,000
  blocks per request is asked at most that many after its first refusals.
- **Retries.** A read the Ethereum node does not answer (a 5xx or 429 answer such as `504
  Gateway Timeout`, a timeout, a dropped connection) is tried up to 5 times, 2 seconds
  apart, with a warning each time. A read that still has no answer fails the command, or,
  where the command can go on without it, leaves that part out with a warning. It is never
  shown as a contract's revert.
- **Versions.** Each proxy is matched to the artifact of the implementation it had at the
  block read, by bytecode or, when a different build compiled it, by functions. A deployment
  on older versions, or read before an upgrade, is decoded with its own ABIs. Calls a version
  does not have are listed in the manifest as skipped.
- **`--concurrency`** sets how many reads are in flight at once (default 4), from the first
  look at the contracts on. Public nodes limit request rates.

### `wex staking record` — keep each epoch's balances

```bash
# Store the bdj5 validators' balances at the finalized epoch, and import the crank's
# snapshots the chain confirms
wex staking record -n hoodi-bdj5

# The same as JSON
wex staking record -n mainnet --json
```

Beacon nodes serve no state older than the newest finalized epoch's first slot: they answer
404 or an error for any earlier one, or not at all. A validator's balance is therefore
readable only for the 6.4 minutes its epoch is the finalized one. `wex staking record` keeps
it in the profile's **balance store**,
`~/.cache/wex/<profile>/<chain id>/balances/` (one JSON Lines file per 100,000 slots).

Earlier versions kept both caches one directory up, without the chain id. They are no longer
read, because nothing in them tells which chain they are from. Events are scanned again. To
keep the balances, move them to the chain you know they are from, before the new version's
first run. Stop the recorder's service as well as its timer: a run in progress would otherwise
finish after the move and write to the old directory. The next run stores what a stopped one
missed while its epoch is still the finalized one; the stopped run shows as failed until then.

```bash
systemctl --user stop wex-staking-record@hoodi-bdj5.timer wex-staking-record@hoodi-bdj5.service
mkdir -p ~/.cache/wex/hoodi-bdj5/560048
mv -n ~/.cache/wex/hoodi-bdj5/balances ~/.cache/wex/hoodi-bdj5/560048/
# update wex, then
systemctl --user start wex-staking-record@hoodi-bdj5.timer
```

Each run:

- stores every pool validator's balance at the newest finalized epoch's first slot, unless
  the store has it. That slot may have no block, and the epoch is read all the same;
- says what became of the open round's and the last round's targets: already stored, not
  finalized yet, or unavailable (older than the finalized slot, so no request is made). A
  round usually targets an epoch's first slot; when that slot or the next has no block, the
  yield crank targets an earlier slot, whose balances only its snapshot holds;
- imports each snapshot in the profile's `yieldSnapshotsPath` whose balances the store
  lacks, once the chain confirms it: its balances must give its own `yieldRoot`, and that
  root must be the one its round's winning submission committed (the `yieldRoot` argument
  of the winner's `submitDailyYield`, found through the `Finalized` and `YieldSubmitted`
  events), and its slot must be one its round's target allows, since the root does not cover
  the slot. A snapshot the chain contradicts is **rejected**; one whose round was never
  finalized, is not final on the chain yet, or whose root could not be read, is
  **unconfirmed**. A snapshot already stored is not listed.

```text
hoodi-bdj5  block 4174117  2026-12-08 14:12:36.000  beacon lodestar.dev.wire-dev.com, ethereum-hoodi-beacon-api.publicnode.com
  3 validators · 3 balance(s) stored
     SLOT  TIME              WANTED AS            OUTCOME         STORED
  4545470  2026-12-08 12:04  last round's target  already stored     0/3
  4546112  2026-12-08 14:12  finalized epoch      stored             3/3
```

A run also counts the last day's epochs that no run stored, and gives the newest, as in
`2 of the last 225 epochs not stored, the newest 2026-12-08 11:34`. Their balances cannot be
read any more. `--json` lists each one under `recent.missed`.

A run **exits 1** when it could not record all the finalized epoch's balances: no beacon node
answered, the one that did had no balances, or it had them for only some of the validators
(the outcome is then `incomplete`). It prints its table first. A validator the pool recorded
moments ago may not be in the finalized state yet, so runs are incomplete until it is, an
epoch or two later. A profile naming no beacon node only imports snapshots, and exits 0.

The validators and operators views store a missing finalized balance too, while they read
the beacon chain (without importing snapshots). The store is never cleared: `--refresh`
rebuilds only the event cache. Two runs at once never store a balance twice.

**Record every epoch.** The finalized epoch moves every 6.4 minutes, so a run every 2 minutes
gives each epoch three tries. The package ships systemd user units for that,
`etc/systemd/wex-staking-record@.service` and `.timer`; the instance name is the profile. Run
this in the package's directory (`packages/explorer-tool-cli` in a checkout,
`$(npm root -g)/@wireio/explorer-tool-cli` after a global install):

```bash
cp etc/systemd/wex-staking-record@.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now wex-staking-record@hoodi-bdj5.timer
journalctl --user -u wex-staking-record@hoodi-bdj5.service    # each run's table
systemctl --user status wex-staking-record@hoodi-bdj5.service # failed when the last run exited 1
```

The service runs `~/.local/bin/wex`; edit `ExecStart` if yours is elsewhere. The recorder
only reads: it sends no transaction.

## Watching a platform test

A flow's cluster runs only while the flow does, so point `wex` at it during the run;
afterwards every command reports that the cluster is not running. Start
the flow and its heartbeat with the two canonical scripts (`scripts/run-flow.mjs` and
`scripts/flow-heartbeat-monitor.mjs`) and a fresh `--cluster-path`, then use that path as
`-d`. This sequence was run against `flow-ethereum-round-trip` (an Ethereum syndication,
its arrival on the depot, and its redemption back to Ethereum):

```bash
C=/tmp/wire-flow-round-trip          # the flow's --cluster-path

# 1. The cluster's contracts, once bootstrap reaches epoch 1
wex contracts -d $C

# 2. Everything on all three chains as it happens (Ctrl-C to stop)
wex activity -d $C --for 10m

# 3. The user's syndication on Ethereum
wex activity -d $C --chain EVM --contract SyndicationPool --from -10m --to now
#    → EVM 0xc926…  call SyndicationPool syndicate  (Syndicated, addAttestation SYNDICATE_LIQ)

# 4. Where it went: the envelope that carried it and the depot's handling
wex trace 0xc926… -d $C --follow
#    → hop 1  OPP envelope  epoch 2  EVM → WIRE
#      sysio.msgch::deliver → evalcons → sysio.synd::onsynd → sysio.liq::mint → closeenv → sysio.bond::requestkeep

# 5. The redemption on the depot, followed to the Ethereum payout and Ethereum's reply
wex activity -d $C --chain WIRE --contract sysio.synd --from -10m --to now
wex trace cf1c… -d $C --follow --hops 2
#    → desyndicate → sysio.liq::burn → emitdesynd → sysio.msgch::queueout DESYNDICATE_LIQ
#      hop 1  OPP envelope  epoch 3  WIRE → EVM: epochIn → SyndicationPool.OPPAttestationIn
#             → Desyndicated(recipient, requestId) → LiqEthToken.transfer(recipient, net of fee)
#      hop 2  OPP envelope  epoch 3  EVM → WIRE: the outpost's next reply to the depot
```

Each `trace` prints the whole transaction first (every call, argument, event and inline
action, decoded), then the hops. Add `--json` to any command to feed another tool.

## Output

| Flag | Meaning |
|---|---|
| `--json` | JSON instead of text. Bigints are decimal strings. `history`, `activity` and `inspect` print one document per line. |
| `--color` / `--no-color` | Terminal colours in text. Default: on when stdout is a terminal. |
| `--full` | Print hex values longer than 32 bytes in full instead of shortened. |
| `--log-level <level>` | Diagnostics on stderr: `trace`, `debug`, `info` (default), `warn`, `error`, `fatal`. |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | The command finished, including a history that found no transactions. |
| 1 | The command failed: the node refused, an interface file did not load or describes another chain, the cluster directory holds no cluster, the cluster is not running or a node the command reads does not answer, a contract name is not the cluster's, the transaction was not found, or `staking record` could not record all the finalized epoch's balances. |
| 2 | The command line is not valid: an unknown command or flag, a missing required flag, a flag value `wex` cannot read (such as `--at yesterday`), or a platform command without `-d` or `$WIRE_CLUSTER_PATH`. |
| 130 | Interrupted with Ctrl-C. |

## Limits

- **Failed WIRE transactions** never reach a block or the trace store, so `wex` cannot
  show them. Failed Ethereum and Solana transactions are fully decoded.
- **WIRE activity waits for the trace store.** A block the node has no trace of yet is asked
  for again on the next poll. A block without a trace while a later one has its own, or still
  without one when the window closes, is left out, with a warning.
- **A Solana node may not know when a transaction ran.** It is then not shown in a history,
  whose window it may be outside, with a warning; `tx` shows its time as `unknown time`.
- **A Solana node may list a transaction it does not have.** It is asked for again on each
  poll. One the node still does not have when the window closes is left out, with a warning;
  `tx` fails on it.
- **Ethereum history traces every transaction** with `debug_traceTransaction`. anvil
  supports it; a node without it falls back to receipt logs for each transaction.
- **Solana history keeps what the validator keeps.** A `solana-test-validator` started
  with a small `--limit-ledger-size` forgets old signatures.
- **A restarted anvil has no traces of its earlier transactions.** anvil reloads its
  state but not its trace history, so a transaction from before the restart is decoded
  from its receipt: the top-level call and its events, without inner calls.
- **A Solana envelope split across several `epoch_in` chunks** is shown chunk by chunk;
  only a single-chunk envelope is decoded inline. `trace --follow` does join a sender's
  chunks to match them to their envelope.
- **A capture holds what the nodes keep.** Public Ethereum nodes do not trace, so a
  capture's transactions are decoded from their receipts. A transaction that emitted no
  event (such as `KeyBondManager.registerKey`) is not in `transactions/`; its effect is in
  the calls. Public beacon nodes keep only recent states, so a capture holds head and
  finalized balances, not past ones.
- **A failure inside a normal reply is not retried.** Some Ethereum nodes report a rate
  limit or an internal error as a JSON-RPC error in an HTTP 200 reply. For a contract read
  that looks the same as a revert, so it is shown as one and not tried again.
- **`trace --follow` reaches only what the cluster recorded.** An attestation is followed
  through the envelope the OPP store holds for it, and a delivery is found only while its
  chain still keeps the transaction.

## Development

```bash
pnpm --filter @wireio/explorer-tool-cli build
pnpm --filter @wireio/explorer-tool-cli test        # jest: arguments, commands, context, a stand-in cluster
pnpm --filter @wireio/explorer-tool-cli test:unit   # node:test: the built bin, real yargs, a stub WIRE node
```

The jest suites stub the inspector and record yargs flag registration (yargs 18 is
ESM-only, so jest cannot load it). `test:unit` runs the built `bin/wire-explorer` as a
child process against a `node:http` stand-in for a WIRE node on a port from the bind
registry.
