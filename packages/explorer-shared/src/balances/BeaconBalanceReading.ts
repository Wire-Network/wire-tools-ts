import { SchemaCodec } from "@wireio/cluster-tool-shared"
import { z } from "zod"

/** Where a stored balance came from (identity enum). */
export enum BeaconBalanceSource {
  /** Read from a beacon node. */
  beacon = "beacon",
  /** Imported from a yield crank's snapshot whose balances root the chain committed. */
  snapshot = "snapshot"
}

/** A non-negative integer written in decimal (a validator index, a balance in gwei). */
const DecimalPattern = /^\d+$/

/**
 * Validators' balances at one beacon slot, as the balance store keeps them: one
 * JSON line per reading. Only finalized states are stored, so a reading never
 * changes once written.
 */
export const BeaconBalanceReadingSchema = z.strictObject({
  /** The state's slot. */
  slot: z.number().int().nonnegative(),
  /** Where the balances came from. */
  source: z.enum(BeaconBalanceSource),
  /** The beacon nodes asked, in order (by host or variable), or the snapshot file that gave them. */
  from: z.string().min(1),
  /** When they were stored, as an ISO 8601 time. */
  storedAt: z.iso.datetime(),
  /** Validator index → balance in gwei. */
  balances: z.record(z.string().regex(DecimalPattern), z.string().regex(DecimalPattern))
})

/** Validators' balances at one beacon slot. */
export type BeaconBalanceReading = z.infer<typeof BeaconBalanceReadingSchema>

/** Validating codec for {@link BeaconBalanceReadingSchema} (one JSON line per reading in the store). */
export const BeaconBalanceReadingCodec = SchemaCodec.create<BeaconBalanceReading>(BeaconBalanceReadingSchema)
