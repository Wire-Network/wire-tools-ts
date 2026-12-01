# flow-economic-clock

`sysio.epoch` runs two clocks. The consensus epoch (`epochcfg` / `epochstate`) advances on outpost
consensus and stops while paused. The economic clock (`economycfg` / `economystate`) opens epochs on
a fixed wall-clock grid through the batch operators' `tickeconomy` crank; emissions accrue and pay,
and collateral withdrawals mature, on it. The flow runs consensus at 60 s and the economic clock at
240 s, so consensus advances about four times per economic epoch. A withdrawal requested as an
economic epoch opens passes its consensus guard within two 90 s effective consensus epochs (180 s),
a consensus epoch before the next economic tick (240 s).

Each phase group asserts its own claim, so a failure names the phase:

1. **ClocksIndependent** — `economycfg` and `epochcfg` carry the resolved durations, every economic
   epoch is a pay epoch and `t5state` starts on the economic grid. Three economic epochs open, each at
   `start_time + (N - 1) × 240 s`, spanning 240 s. Between the first and the last (480 s) consensus
   advances at least `floor(window / 90 s)` epochs, and more than the economic clock does. Every
   economic epoch writes one `epochlog` row that spent its period (a positive `compute_amount`;
   `total_emission` is the period budget even when nothing is spent), with consecutive payment
   counts. The producer's `payclaims` is positive and `claimpay` pays it in full.
2. **WithdrawalWaitsOnBothClocks** — a non-bootstrapped batch operator bonds 2 WIRE. No collateral
   minimum is configured, so it stays `UNKNOWN`, no schedule seats it, and it needs no relay. It
   withdraws 0.5 WIRE as an economic epoch opens. The queue row's `eligible_at_economic_epoch` and
   `eligible_at_consensus_epoch` are each two epochs past the request. The queue is flushed only on
   economic ticks, so once consensus reaches its field the flow waits for the next economic epoch.
   Consensus reaches its field within two effective consensus epochs (180 s) of the request, and
   that economic epoch opens 240 s after the one the request followed. It must open before
   `eligible_at_economic_epoch`, so its flush ran with only the consensus guard passed; after it the
   row is still queued and nothing is credited. If it opens at the economic field instead, the flow
   fails rather than pass without exercising the economic wait. The remit claim is credited only
   once the economic wait has passed too. Governance then pauses consensus (`sysio.epoch::pause`,
   signed `sysio.chalg@active`, as an open dispute does) and the operator withdraws again. When the
   economic clock reaches its field the row is still queued: the tick that reached the field flushed
   with consensus paused short of its guard. After `unpause` it matures and the claim holds both
   withdrawals.
3. **HeldEmissions** — as an economic epoch opens, `sysio`'s spendable WIRE (balance less
   `payclaimtot.outstanding` and `t5state.unsettled_batch_emission`) moves to `econ.holder`. The next
   pay epoch opens a `BALANCE_INSUFFICIENT` `blocklog` episode. `t5state` still accrues the attempted
   period total and no `epochlog` row is written. While held, the depot sends an envelope to each
   outpost and accepts its answer at the same consensus epoch (`sysio.msgch::envlog`), another
   economic epoch opens and is held, and consensus advances. After the refund the next economic epoch
   pays one `epochlog` row: everything pending after the last held epoch plus its own share, with
   `compute_amount`, `capex_amount` and `governance_amount` each `floor(total × bps / 10000)` of the
   `emitcfg` split, so a payout that spent nothing fails. The episode is erased and nothing stays
   pending.
4. **AndonCord** — with the `sysio.andon` cord pulled, an economic epoch spends its period (a
   positive `compute_amount` in its `epochlog` row) and the producer's `claimpay` pays in full. The
   cord is still pulled after the claim, then it is cleared.

## Timing

Waits derive from `ProtocolTiming`: one economic epoch is 240 + 30 s, one consensus epoch 60 + 30 s.

| Phase group | Typical | Longest Step ceiling |
| --- | --- | --- |
| ClocksIndependent | 8-12 min (three economic epochs) | 1110 s (the three-epoch await) |
| WithdrawalWaitsOnBothClocks | 21-28 min (two requests, two to three economic epochs each) | 1110 s (each remit-claim verify) |
| HeldEmissions | 12-16 min (about three economic epochs) | 570 s (each economic-epoch await and the hold and release awaits) |
| AndonCord | 4-5 min (one economic epoch) | 570 s (the economic-epoch await) |

With the bootstrap the flow takes about 62 minutes.

## Running

```bash
node scripts/run-flow.mjs flow-economic-clock \
  --cluster-path    <fresh-cluster-path> \
  --wire-build-path <wire-sysio>/build/release \
  --ethereum-path   <wire-ethereum> \
  --solana-path     <wire-solana>
node scripts/flow-heartbeat-monitor.mjs --cluster-path <same-cluster-path> --expect-epoch-freeze
```

The second withdrawal pauses consensus for about eight minutes on purpose, so arm the monitor with
`--expect-epoch-freeze`. While it is paused the elected operator's `chkcons` is refused with
`epoch advancement is paused`.

`pnpm run test:unit` runs the plan-structure tests and every check against fixture readings; it
never starts a cluster.
