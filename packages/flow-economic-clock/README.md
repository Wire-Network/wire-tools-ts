# flow-economic-clock

`sysio.epoch` runs two kinds of clock. Each outpost chain runs its own depot-paced consensus epoch
(its `epochcfg` / `epochstate` row): it advances on that outpost's consensus only once it is due (it
has traffic, its minimum has passed since its epoch start and its traffic wait since that traffic), so
an idle chain stays in its epoch, and it stops while the chain is paused. The one economic clock
(`economycfg` / `economystate`) opens epochs on a fixed wall-clock grid through the batch operators'
`tickeconomy` crank; emissions accrue and pay, and collateral withdrawals mature, on it. The flow runs
every chain's consensus at a 60 s minimum and the economic clock at 240 s, so a chain kept due
advances about four times per economic epoch. A withdrawal requested as an economic epoch opens
passes every chain's consensus guard within two epochs of that chain, each closing within the 90 s
envelope while the chain is kept due (180 s), a consensus epoch before the next economic tick
(240 s).

The flow queues nothing to either outpost. Its chains' epochs are driven by keep-due traffic
(`sysio.epoch::notetraffic`) that the keep-due pump (`EpochAdvanceSteps.pollUntilKeepingDue`) gives
a chain whenever it is idle, and only during the steps that need consensus to move: the five-epoch
observation, the hold's envelope round trip and the hold's economic epoch. Between them the chains
are idle.

Each phase group asserts its own claim, so a failure names the phase:

1. **ClocksIndependent** — `economycfg` and each chain's `epochcfg` row carry the resolved durations,
   every economic epoch is a pay epoch and `t5state` starts on the economic grid. Five economic epochs
   open, each at `start_time + (N - 1) × 240 s`, spanning 240 s, while every chain is kept due.
   Between the first and the last (960 s) each chain's consensus advances at least
   `floor(window / 90 s)` epochs and at most `floor(window / 60 s) + 1` (two advances are at least one
   minimum apart), and more than the economic clock does. The window leaves the lower bound about two
   epochs under the worst real count: a kept-due 60 s epoch really closes within about 73 s (the
   keep-due pump's latency, the relay's `chkcons` poll and a block on top of the minimum). Every
   economic epoch writes one `epochlog` row that spent its period (a positive `compute_amount`;
   `total_emission` is the period budget even when nothing is spent), with consecutive payment
   counts. The producer's `payclaims` is positive and `claimpay` pays it in full.
2. **WithdrawalWaitsOnBothClocks** — a non-bootstrapped batch operator joins every outpost chain
   (`sysio.opreg::joinchain`, `SERVING`) and bonds 2 WIRE. No collateral minimum is configured, so
   it stays `UNKNOWN`, no schedule seats it, and it needs no relay. It withdraws 0.5 WIRE as an
   economic epoch opens. The queue row's `eligible_at_economic_epoch` is two economic epochs past
   the request, and its `consensus_waits` name every chain it serves, each two of that chain's
   epochs past the request. A chain's wait passes once the chain reaches that epoch or decides its
   current epoch (its winner accepted, no dispute open on it). The queue is flushed only on economic
   ticks, so once every chain has passed its wait the flow waits for the next economic epoch. Every
   chain passes its wait within two of its epochs of the request, each within the 90 s envelope
   while it is kept due (180 s), and that economic epoch opens 240 s after the one the request
   followed. It must open before `eligible_at_economic_epoch`, so its flush ran with only the
   consensus guards passed; after it the row is still queued and nothing is credited. If it opens at
   the economic field instead, the flow fails rather than pass without exercising the economic wait.
   The remit claim is credited only once the economic wait has passed too. Once Ethereum's current
   epoch is decided and Ethereum is idle (no traffic, so it stays on that epoch), governance pauses
   Ethereum (`sysio.epoch::pause(ETHEREUM)`, signed `sysio.chalg@active`) on that epoch and the
   operator withdraws again. When the economic clock reaches its field the row has already matured:
   Ethereum is still paused on its decided epoch, at its index from before the request and short of
   the request's epoch for it, and the claim holds both withdrawals. Governance then unpauses
   Ethereum.
3. **HeldEmissions** — as an economic epoch opens, `sysio`'s spendable WIRE (balance less
   `payclaimtot.outstanding` and `t5state.unsettled_batch_emission`) moves to `econ.holder`. The next
   pay epoch opens a `BALANCE_INSUFFICIENT` `blocklog` episode. `t5state` still accrues the attempted
   period total and no `epochlog` row is written. While held, with every chain kept due, the depot
   sends an envelope to each outpost and accepts its answer at the same consensus epoch of that chain
   (`sysio.msgch::envlog`), another economic epoch opens and is held, and every chain's consensus
   advances within its minimum's bounds. After the refund the next economic epoch pays one `epochlog`
   row: everything pending after the last held epoch plus its own share, with `compute_amount`,
   `capex_amount` and `governance_amount` each `floor(total × bps / 10000)` of the `emitcfg` split, so
   a payout that spent nothing fails. The
   episode is erased and nothing stays pending.
4. **AndonCord** — with the `sysio.andon` cord pulled, an economic epoch spends its period (a
   positive `compute_amount` in its `epochlog` row) and the producer's `claimpay` pays in full. The
   cord is still pulled after the claim, then it is cleared.

## Timing

Waits derive from `ProtocolTiming`: one economic epoch is 240 + 30 s, one consensus epoch of a chain
kept due at most 60 + 30 s from its traffic.

| Phase group | Typical | Longest Step ceiling |
| --- | --- | --- |
| ClocksIndependent | 16-20 min (five economic epochs) | 1650 s (the five-epoch await) |
| WithdrawalWaitsOnBothClocks | 21-28 min (two requests, two to three economic epochs each) | 1110 s (each remit-claim verify) |
| HeldEmissions | 12-16 min (about three economic epochs) | 570 s (each economic-epoch await and the hold and release awaits) |
| AndonCord | 4-5 min (one economic epoch) | 570 s (the economic-epoch await) |

With the bootstrap the flow takes about 65 minutes.

## Running

```bash
node scripts/run-flow.mjs flow-economic-clock \
  --cluster-path    <fresh-cluster-path> \
  --wire-build-path <wire-sysio>/build/release \
  --ethereum-path   <wire-ethereum> \
  --solana-path     <wire-solana>
node scripts/flow-heartbeat-monitor.mjs --cluster-path <same-cluster-path> --expect-epoch-freeze
```

The second withdrawal pauses Ethereum's consensus for about eight minutes on purpose, so arm the
monitor with `--expect-epoch-freeze`: a paused chain that has traffic is due but cannot advance.
While it is paused the elected operators' Ethereum `chkcons` is refused with `epoch advancement is
paused`. Idle chains between the kept-due steps are marked `i` by the monitor and are never a stall.

`pnpm run test:unit` runs the plan-structure tests and every check against fixture readings; it
never starts a cluster.
