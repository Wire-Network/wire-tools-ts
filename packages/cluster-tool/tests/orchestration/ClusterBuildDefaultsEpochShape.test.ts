import {
  OutpostChainCodename,
  OutpostChainCodenames,
  type ClusterConfig
} from "@wireio/cluster-tool-shared"
import { MinBatchOperatorGroups } from "@wireio/cluster-tool/config"
import { ClusterBuildDefaults, Steps } from "@wireio/cluster-tool/orchestration"
import { PersistedFixture } from "../config/clusterConfigFixture.js"

/**
 * The resolved config for a topology, off the fixture. Pure — no `resolve`, so
 * no port claiming and no host-global bind lock (see `epochConfig`'s JSDoc).
 */
function config(overrides: Partial<ClusterConfig>): ClusterConfig {
  return { ...PersistedFixture, ...overrides }
}

describe("ClusterBuildDefaults.epochConfig — batch-op group shape", () => {
  // The spec: groups = 1, a fixed schedule; assert(group_size % 2 == 1);
  // total = size. Every admissible roster is odd and fits one group, so the
  // group holds the whole roster and `minimum_active` lands exactly ON it —
  // never above it, which is what `sysio.epoch::schbatchgps` asserts against.
  // The roster/ceiling/override matrix lives in BatchOperatorSchedule.test.ts
  // (pure, no cluster). What matters HERE is that epochConfig emits the shape
  // that resolver produced, into the real `epoch::setconfig` payload.
  it.each([1, 3, 5, 7])("emits one group of the whole roster of %i", batchOperatorCount => {
    const data = ClusterBuildDefaults.epochConfig(
      config({ batchOperatorCount }),
      OutpostChainCodename.ETHEREUM
    )
    expect(data.operators_per_epoch).toBe(batchOperatorCount)
    expect(data.batch_op_groups).toBe(MinBatchOperatorGroups)
    expect(data.batch_operator_minimum_active).toBe(batchOperatorCount)
  })

  it("emits a rotating window from an explicit group COUNT", () => {
    const data = ClusterBuildDefaults.epochConfig(
      config({ batchOperatorCount: 9, batchOpGroups: 3 }),
      OutpostChainCodename.ETHEREUM
    )
    expect(data.operators_per_epoch).toBe(3)
    expect(data.batch_op_groups).toBe(3)
    expect(data.batch_operator_minimum_active).toBe(9)
  })

  it("names the chain and carries that chain's own epoch duration", () => {
    const perChain = config({
      batchOperatorCount: 3,
      epochDurationSec: 90,
      outpostEpochDurationSec: { [OutpostChainCodename.ETHEREUM]: 60, [OutpostChainCodename.SOLANA]: 150 }
    })
    expect(ClusterBuildDefaults.epochConfig(perChain, OutpostChainCodename.ETHEREUM)).toMatchObject({
      chain_code: OutpostChainCodename.ETHEREUM,
      epoch_duration_sec: 60
    })
    expect(ClusterBuildDefaults.epochConfig(perChain, OutpostChainCodename.SOLANA)).toMatchObject({
      chain_code: OutpostChainCodename.SOLANA,
      epoch_duration_sec: 150
    })
  })

  it("leaves every chain's traffic wait and late-delivery window to the contract default, half the minimum", () => {
    OutpostChainCodenames.forEach(chain => {
      const data = ClusterBuildDefaults.epochConfig(config({ batchOperatorCount: 3 }), chain)
      expect(data.traffic_wait_sec).toBe(Steps.contracts.sysio.epoch.DefaultShareOfMinimumSec)
      expect(data.late_window_sec).toBe(Steps.contracts.sysio.epoch.DefaultShareOfMinimumSec)
    })
    expect(Steps.contracts.sysio.epoch.DefaultShareOfMinimumSec).toBe(0)
  })

  it("sizes every chain's schedule the same from the batch-operator topology", () => {
    const shapes = OutpostChainCodenames.map(chain => {
      const { chain_code: _chain, epoch_duration_sec: _duration, ...shape } =
        ClusterBuildDefaults.epochConfig(config({ batchOperatorCount: 3 }), chain)
      return shape
    })
    expect(shapes[1]).toEqual(shapes[0])
  })

  it("honors explicit group SIZE + COUNT overrides", () => {
    const data = ClusterBuildDefaults.epochConfig(
      config({
        batchOperatorCount: 21,
        operatorsPerEpoch: 3,
        batchOpGroups: 3
      }),
      OutpostChainCodename.ETHEREUM
    )
    expect(data.operators_per_epoch).toBe(3)
    expect(data.batch_op_groups).toBe(3)
    expect(data.batch_operator_minimum_active).toBe(9)
  })

  it("keeps the group size ODD when the roster does not divide by a group-COUNT override", () => {
    // 21 / 5 = 4.2 → floor 4 → rounded DOWN to 3: still odd, and 3 × 5 = 15 ≤ 21.
    const data = ClusterBuildDefaults.epochConfig(
      config({ batchOperatorCount: 21, batchOpGroups: 5 }),
      OutpostChainCodename.ETHEREUM
    )
    expect(data.operators_per_epoch).toBe(3)
    expect(data.batch_operator_minimum_active).toBe(15)
  })

  it("rejects an EVEN group-size override — the spec's assert(group_size % 2 == 1)", () => {
    expect(() =>
      ClusterBuildDefaults.epochConfig(
        config({ batchOperatorCount: 21, operatorsPerEpoch: 4 }),
        OutpostChainCodename.ETHEREUM
      )
    ).toThrow(/group SIZE must be ODD/)
  })

  it("rejects an override pair the roster cannot fill, naming both flags", () => {
    // 7 × 5 = 35 ACTIVE operators demanded by a 21-operator roster: this used to
    // compose fine and revert ~15 minutes later inside `schbatchgps`.
    expect(() =>
      ClusterBuildDefaults.epochConfig(
        config({
          batchOperatorCount: 21,
          operatorsPerEpoch: 7,
          batchOpGroups: 5
        }),
        OutpostChainCodename.ETHEREUM
      )
    ).toThrow(/needs 35 ACTIVE batch operators.*batch-operator-count is 21/s)
  })
})
