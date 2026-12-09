import { Either } from "@3fv/prelude-ts"
import { NestedError } from "@wireio/shared"
import { z } from "zod"

/**
 * The group COUNT (`batch_op_groups`) of every chain's schedule, mirrored from
 * `sysio.epoch.hpp`'s `FIXED_SCHEDULE_GROUPS`: a chain runs one group, which
 * keeps its members and changes only with an announcement one advance ahead
 * (`epochstate.next_group`). `sysio.epoch::setconfig` refuses any other count.
 * Keep in lock-step with the contract.
 */
export const FixedScheduleGroups = 1
/**
 * Floor for the derived group SIZE — the depot rejects a zero size. The
 * smallest group the depot accepts: one relay.
 */
export const MinimumOperatorsPerEpoch = 1
/**
 * Depot ceiling on the group SIZE, mirrored from `sysio.epoch.hpp`'s
 * `MAX_OPERATORS_PER_EPOCH` (Ethereum's 7 operators) so an illegal topology
 * fails HERE instead of inside `sysio.epoch::setconfig` after the whole cluster
 * has been stood up. Keep in lock-step with the contract.
 */
export const MaxOperatorsPerEpoch = 7
/**
 * HARNESS ceiling on the roster — not a depot limit.
 * `Constants.batchOperatorLabel` names operators `batchop.<letter>` off a
 * 26-letter alphabet and wraps modulo its length, so index 26 would collide with
 * index 0: two operators would share one WIRE account, parallel provisioning
 * would try to create it twice, and their node/key config would reuse a single
 * identity. The depot itself would accept a larger roster (it seats the group
 * and leaves the rest standing by), so raising this means giving
 * `batchOperatorLabel` a unique suffix past 26 first — the way `producerName`
 * already does.
 */
export const MaxBatchOperatorRoster = 26

/**
 * A whole, positive count — the shape of every `uint32` the depot's
 * `epoch::setconfig` requires to be `> 0`.
 *
 * @param field - Flag name to quote in the message.
 * @returns The schema for that field.
 */
function positiveCountSchema(field: string) {
  return z.number().refine(value => Number.isInteger(value) && value > 0, {
    message: `${field} must be a positive whole number`
  })
}

/**
 * Caller-facing schedule inputs: the roster plus an optional explicit group
 * size. Single-field ceilings live here so an out-of-range flag is rejected on
 * its own field path instead of surfacing as a downstream arithmetic failure.
 */
export const BatchOperatorScheduleOptionsSchema = z.object({
  batchOperatorCount: positiveCountSchema("batch-operator-count").refine(
    value => value <= MaxBatchOperatorRoster,
    {
      message:
        `batch-operator-count exceeds the harness ceiling of ${MaxBatchOperatorRoster} — ` +
        `operator accounts are named batchop.<letter> off a ${MaxBatchOperatorRoster}-letter ` +
        `alphabet, so a larger roster would reuse identities`
    }
  ),
  operatorsPerEpoch: positiveCountSchema("operators-per-epoch")
    .refine(value => value <= MaxOperatorsPerEpoch, {
      message: `operators-per-epoch exceeds the depot ceiling of ${MaxOperatorsPerEpoch}`
    })
    // `nullish`, not `optional`: the persisted `ClusterConfig` stores an unset
    // override as NULL (it must survive the JSON round-trip), and callers pass
    // that value straight through.
    .nullish()
})

/** Caller-facing schedule inputs — the schema-inferred shape. */
export type BatchOperatorScheduleOptions = z.infer<
  typeof BatchOperatorScheduleOptionsSchema
>

/**
 * The largest ODD group SIZE the roster fills: `batchOperatorCount` capped at
 * {@link MaxOperatorsPerEpoch}, rounded DOWN to odd, floored at
 * {@link MinimumOperatorsPerEpoch}.
 *
 * CAPPED because `setconfig` rejects a larger group; ODD because the depot's
 * path-2 consensus threshold is a strict group majority (`opp-consensus.md`).
 * The derived shape is exact, so a roster this does not reproduce is refused.
 *
 * @param batchOperatorCount - Bootstrapped batch operators in the roster.
 * @returns The derived group size.
 */
function deriveOperatorsPerEpoch(batchOperatorCount: number): number {
  const fits = Math.min(batchOperatorCount, MaxOperatorsPerEpoch),
    odd = fits % 2 === 0 ? fits - 1 : fits
  return Math.max(MinimumOperatorsPerEpoch, odd)
}

/**
 * The depot's batch-operator schedule, DERIVED from the options and
 * cross-validated in the same pass. A chain runs one group
 * ({@link FixedScheduleGroups}) of `operators_per_epoch` members; the spec:
 *
 * ```
 * assert(group_size % 2 == 1)
 * assert(group_size <= roster)
 * ```
 *
 * On the DERIVED path (no explicit size) the group holds every bootstrapped
 * batch operator, which admits exactly the ODD rosters up to
 * {@link MaxOperatorsPerEpoch} — `1, 3, 5, 7`. An explicit size takes the caller
 * onto what the depot actually enforces (`size <= roster`, since
 * `schbatchgps` seats the group from the ACTIVE pool), so
 * `{ count: 4, operatorsPerEpoch: 3 }` (one group of three and a standby) is
 * legal.
 *
 * Cross-field rules live in the transform because each needs the resolved
 * size and the roster; single-field ceilings stay on
 * {@link BatchOperatorScheduleOptionsSchema}.
 */
export const BatchOperatorScheduleSchema =
  BatchOperatorScheduleOptionsSchema.transform((options, ctx) => {
    const { batchOperatorCount, operatorsPerEpoch } = options,
      isDerived = operatorsPerEpoch == null,
      size = operatorsPerEpoch ?? deriveOperatorsPerEpoch(batchOperatorCount)

    if (size % 2 !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["operatorsPerEpoch"],
        message:
          `batch-op group SIZE must be ODD — got operators-per-epoch ${size} ` +
          `(an even group has no strict majority, so the depot's path-2 consensus threshold is undefined)`
      })
    }
    // DERIVED path: the default shape is exact, one group of the whole roster,
    // so the roster must fit one group. Checked before the generic fits rule so
    // the actionable message wins.
    if (isDerived && size !== batchOperatorCount) {
      ctx.addIssue({
        code: "custom",
        path: ["batchOperatorCount"],
        message:
          `batch-operator-count must be ODD and at most ${MaxOperatorsPerEpoch} — got ${batchOperatorCount}; ` +
          `the default schedule is one group of every batch operator; ` +
          `pass --operators-per-epoch to seat a smaller group and keep the rest standing by`
      })
    } else if (size > batchOperatorCount) {
      // What `schbatchgps` actually asserts: the ACTIVE pool must fill the
      // group, and every bootstrapped operator is ACTIVE on registration — so
      // the roster size IS the available pool.
      ctx.addIssue({
        code: "custom",
        path: ["batchOperatorCount"],
        message:
          `a batch-operator group of operators-per-epoch ${size} needs ${size} ACTIVE batch operators ` +
          `but batch-operator-count is ${batchOperatorCount} — raise --batch-operator-count ` +
          `or lower --operators-per-epoch`
      })
    }

    return { operatorsPerEpoch: size }
  })

/**
 * The resolved schedule: the SIZE (`operators_per_epoch`) of the chain's one
 * group. `sysio.epoch::setconfig` takes it as `batch_operator_minimum_active`
 * too, which it requires to equal the size. Schema-inferred — never
 * hand-declared.
 */
export type BatchOperatorSchedule = z.infer<typeof BatchOperatorScheduleSchema>

export namespace BatchOperatorSchedule {
  /**
   * Resolve + validate the schedule, throwing a {@link NestedError} that
   * PRESERVES the `ZodError` (its issue tree and stack survive) with one
   * `path: message` line per issue — the same shape `SchemaCodec` produces.
   *
   * Called by `ClusterConfigProvider.resolve` before any port is claimed AND by
   * `ClusterBuildDefaults.epochConfig` when building the `epoch::setconfig`
   * payload, so the CLI/flow boundary and the step can never disagree.
   *
   * @param options - The roster plus any explicit group size.
   * @returns The validated schedule.
   * @throws NestedError when a depot or harness invariant would be violated.
   */
  export function resolve(
    options: BatchOperatorScheduleOptions
  ): BatchOperatorSchedule {
    const result = BatchOperatorScheduleSchema.safeParse(options)
    // safeParse rides `Either`, never a bare `if (result.success)`; the Left is
    // only ever thrown, so `.ifLeft(throw).getOrThrow()`.
    return (
      result.success
        ? Either.right<z.ZodError, BatchOperatorSchedule>(result.data)
        : Either.left<z.ZodError, BatchOperatorSchedule>(result.error)
    )
      .ifLeft(error => {
        const detail = error.issues
          .map(
            issue =>
              `${issue.path.length ? issue.path.join(".") : "(root)"}: ${issue.message}`
          )
          .join("; ")
        throw new NestedError(
          `batch-operator schedule is invalid — ${detail}`,
          { cause: error, context: { options } }
        )
      })
      .getOrThrow()
  }
}
