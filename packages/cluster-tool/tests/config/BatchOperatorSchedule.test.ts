import { z } from "zod"
import {
  BatchOperatorSchedule,
  BatchOperatorScheduleOptionsSchema,
  BatchOperatorScheduleSchema,
  FixedScheduleGroups,
  MaxBatchOperatorRoster,
  MaxOperatorsPerEpoch,
  MinimumOperatorsPerEpoch
} from "@wireio/cluster-tool/config"
// Direct module, not the root barrel (it re-exports FlowCLI → yargs@18, which
// jest cannot require as ESM on Node < 24.9).
import { Constants } from "@wireio/cluster-tool/Constants"

/**
 * The ONE place the batch-operator schedule is derived + validated, shared by
 * `ClusterConfigProvider.resolve` (fail-fast, before any port is claimed) and
 * `ClusterBuildDefaults.epochConfig` (the `epoch::setconfig` payload). Pure, so
 * every case here runs without a cluster.
 */
describe("BatchOperatorSchedule.resolve", () => {
  // The schema takes ONE options object; this keeps the cases readable.
  const resolve = (batchOperatorCount: number, operatorsPerEpoch?: number) =>
    BatchOperatorSchedule.resolve({ batchOperatorCount, operatorsPerEpoch })

  describe("derived shape (no overrides)", () => {
    // One group of the whole roster, assert(size % 2 == 1): exactly the ODD
    // rosters up to the group ceiling.
    it.each([1, 3, 5, 7])(
      "derives one group of the whole roster of %i",
      roster => {
        expect(resolve(roster)).toEqual({ operatorsPerEpoch: roster })
      }
    )

    it.each([2, 4, 6])("rejects an EVEN roster of %i", roster => {
      expect(() => resolve(roster)).toThrow(
        /batch-operator-count must be ODD and at most 7 — got/
      )
    })

    it.each([9, 21])(
      "rejects a roster of %i past the group ceiling",
      roster => {
        expect(() => resolve(roster)).toThrow(
          /batch-operator-count must be ODD and at most 7 — got/
        )
      }
    )

    it("names the default and the escape hatch in the roster error", () => {
      expect(() => resolve(20)).toThrow(
        /the default schedule is one group of every batch operator; pass --operators-per-epoch to seat a smaller group and keep the rest standing by/
      )
    })
  })

  describe("explicit size", () => {
    // An explicit size is held to what the DEPOT requires (size <= roster), not
    // to the derived shape: the rest of the roster stands by.
    it("seats a smaller group and leaves the rest of the roster standing by", () => {
      expect(resolve(4, 3)).toEqual({ operatorsPerEpoch: 3 })
    })

    it("accepts a group much smaller than the roster", () => {
      expect(resolve(21, 3)).toEqual({ operatorsPerEpoch: 3 })
    })

    it("accepts a group of the whole roster", () => {
      expect(resolve(5, 5)).toEqual({ operatorsPerEpoch: 5 })
    })

    it("rejects an EVEN explicit size", () => {
      expect(() => resolve(21, 4)).toThrow(/group SIZE must be ODD/)
    })

    it("rejects a group the roster cannot fill, naming both flags", () => {
      expect(() => resolve(3, 5)).toThrow(
        /group of operators-per-epoch 5 needs 5 ACTIVE batch operators.*batch-operator-count is 3.*--operators-per-epoch/s
      )
    })
  })

  describe("degenerate counts", () => {
    it.each([0, -3, 1.5])("rejects a group size of %p", size => {
      expect(() => resolve(21, size)).toThrow(
        /operatorsPerEpoch: operators-per-epoch must be a positive whole number/
      )
    })

    it("rejects NaN structurally, on its own field path", () => {
      // z.number() rejects NaN before the positive-whole refine runs.
      expect(() => resolve(21, Number.NaN)).toThrow(
        /operatorsPerEpoch: Invalid input: expected number, received NaN/
      )
    })

    it.each([0, -9, 2.5])("rejects a roster of %p", roster => {
      expect(() => resolve(roster)).toThrow(
        /batchOperatorCount: batch-operator-count must be a positive whole number/
      )
    })
  })

  describe("depot ceilings (sysio.epoch.hpp)", () => {
    // Review finding: these used to pass here and fail inside
    // `sysio.epoch::setconfig` after the whole cluster had been stood up.
    // The group-size ceiling sits below the harness roster cap, so a DERIVED
    // size is capped at it; an explicit size past it is rejected on its own
    // field.
    it("rejects an explicit size past MAX_OPERATORS_PER_EPOCH (7)", () => {
      expect(() => resolve(21, 9)).toThrow(
        /operatorsPerEpoch: operators-per-epoch exceeds the depot ceiling of 7/
      )
    })

    it("accepts an explicit size at the ceiling", () => {
      expect(resolve(21, MaxOperatorsPerEpoch)).toEqual({ operatorsPerEpoch: 7 })
    })

    it("accepts the smallest group, one relay", () => {
      expect(resolve(MinimumOperatorsPerEpoch)).toEqual({ operatorsPerEpoch: 1 })
    })

    it("accepts the largest legal DERIVED roster (one group of 7)", () => {
      expect(resolve(MaxOperatorsPerEpoch)).toEqual({ operatorsPerEpoch: 7 })
    })

    it("rejects a roster past the harness label space", () => {
      // The depot would take a roster of 27 (it seats the group and leaves the
      // rest standing by), but `Constants.batchOperatorLabel` wraps modulo 26,
      // so operator 27 would reuse the `batchop.a` handle.
      expect(() => resolve(27)).toThrow(
        /batchOperatorCount: batch-operator-count exceeds the harness ceiling of 26/
      )
    })

    it("gives every operator in the largest accepted roster a UNIQUE label", () => {
      const max = MaxBatchOperatorRoster
      expect(() => resolve(max, MinimumOperatorsPerEpoch)).not.toThrow()
      const names = Array.from({ length: max }, (_, index) =>
        Constants.batchOperatorLabel(index)
      )
      expect(new Set(names).size).toBe(max)
      // One past the cap is exactly where the collision starts.
      expect(Constants.batchOperatorLabel(max)).toBe(
        Constants.batchOperatorLabel(0)
      )
    })

    it("pins the constants against the contract", () => {
      expect(FixedScheduleGroups).toBe(1)
      expect(MinimumOperatorsPerEpoch).toBe(1)
      expect(MaxOperatorsPerEpoch).toBe(7)
      expect(MaxBatchOperatorRoster).toBe(26)
    })
  })

  describe("schema surface", () => {
    // The point of the zod standard: the shape IS the schema, validation is
    // safeParse, and failures carry structured issue PATHS (not just prose).
    it("safeParses a legal shape into the inferred type", () => {
      const result = BatchOperatorScheduleSchema.safeParse({
        batchOperatorCount: 21,
        operatorsPerEpoch: 7
      })
      expect(result.success).toBe(true)
      const schedule: BatchOperatorSchedule = result.data
      expect(schedule).toEqual({ operatorsPerEpoch: 7 })
    })

    it("reports cross-field failures on the field they belong to", () => {
      const result = BatchOperatorScheduleSchema.safeParse({
        batchOperatorCount: 21,
        operatorsPerEpoch: 4
      })
      expect(result.success).toBe(false)
      expect(result.error.issues.map(issue => issue.path.join("."))).toContain(
        "operatorsPerEpoch"
      )
    })

    it("rejects a non-numeric input structurally", () => {
      const result = BatchOperatorScheduleOptionsSchema.safeParse({
        batchOperatorCount: "21"
      })
      expect(result.success).toBe(false)
    })

    it("preserves the ZodError as the thrown error's cause", () => {
      // NestedError keeps the issue tree + stack, per nested-error-preserve-cause.
      try {
        BatchOperatorSchedule.resolve({ batchOperatorCount: 20 })
        throw new Error("expected resolve to throw")
      } catch (error) {
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).cause).toBeInstanceOf(z.ZodError)
      }
    })
  })
})
