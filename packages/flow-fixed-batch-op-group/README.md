# flow-fixed-batch-op-group

Production's fixed schedule (`batch_op_groups` 1) on both outposts: one group of three bootstrapped
batch operators, decided by two, beside a bootstrapped standby that serves both chains without a seat.
A fixed schedule keeps its one group across advances. Once a member leaves the serving pool, the next
advance draws the replacement (non-bootstrapped first, then the group's members, then by account),
announces it in `epochstate.next_group` and in that envelope, and the advance after puts it on duty.
Every outpost chain runs a 60 s minimum.

Each phase group shows its rules once, so a failure names the phase:

1. **GroupHolds** — every chain seats `batchop.a`, `batchop.b` and `batchop.c` in its one group, with
   nothing announced and the standby `batchop.d` seated nowhere. Kept due, every chain decides an epoch
   past a snapshot, and its group, announcement and standby are unchanged.
2. **MemberLeaves** — `batchop.a` leaves each chain (`sysio.opreg::leavechain`, one step per chain). It
   still owes the seat it holds.
3. **ReplacementTakesDuty** — kept due, each chain's next advance announces `batchop.b`, `batchop.c` and
   `batchop.d` while the old group stays on duty, and the advance after puts them on duty with nothing
   announced: the flow records the epoch of each announcement and requires the new group on duty in the
   epoch right after it. The relay of `batchop.c` is then stopped, so a strict majority of the new group
   needs the standby: kept due, every chain decides an epoch past a snapshot, which the depot and both
   outposts reach only by accepting `batchop.d`'s deliveries. The relay is relaunched, and every chain
   still holds the new group with `batchop.a` seated nowhere.

Waits that need an advance keep their chain due (`EpochAdvanceSteps.pollUntilKeepingDue`): the flow
queues nothing on either side.

Covered elsewhere, so not repeated here:

- A funded non-bootstrapped replacement's deliveries on both real outposts: `flow-batch-roster-replacement`.
- A non-bootstrapped operator displacing a bootstrapped member, a short or empty pool, and
  `resendroster` re-shipping the group: wire-sysio's contract tests.

## Timing

Waits derive from `ProtocolTiming` and the chain waited on: one epoch is at most 60 + 30 s.

| Phase group | Typical | Longest Step ceiling |
| --- | --- | --- |
| GroupHolds | 1-2 min (one advance of each chain) | 300 s (every chain decides past the snapshot) |
| MemberLeaves | under 1 min (two irreversible writes) | 60 s (one irreversible write) |
| ReplacementTakesDuty | 4-6 min (two advances of each chain, a relay stop, one more advance of each chain and a relaunch) | 450 s (a relay stop or relaunch) |

With the bootstrap the flow takes about 15 minutes.

## Running

```bash
node scripts/run-flow.mjs flow-fixed-batch-op-group \
  --cluster-path    <fresh-cluster-path> \
  --wire-build-path <wire-sysio>/build/release \
  --ethereum-path   <wire-ethereum> \
  --solana-path     <wire-solana>
node scripts/flow-heartbeat-monitor.mjs --cluster-path <same-cluster-path>
```

The stopped relay holds one seat of three, so no chain stalls and the monitor runs without
`--expect-epoch-freeze`. Between waits both chains are idle, which the monitor marks `i` and never
treats as a stall.

`pnpm run test:unit` runs the plan-structure tests and every check against fixture readings; it never
starts a cluster.
