import Path from "node:path"

import { SchemaCodec } from "@wireio/cluster-tool-shared"
import { match } from "ts-pattern"
import { z } from "zod"

import { BeaconClient } from "../clients/index.js"
import { NetworkEndpoint, type NetworkProfileEthereum } from "../profiles/index.js"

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

/** Where {@link BeaconBalanceReading}s came from. */
export namespace BeaconBalanceReading {
  /**
   * Whether a reading came from a source a network profile names: one of its
   * beacon nodes, or its snapshot directory. A reading does not name its
   * chain, so this is what tells whose it is.
   *
   * @param reading - The reading.
   * @param profile - The profile's liqETH deployment (its paths absolute).
   * @returns `true` when the profile names where the reading came from.
   */
  export function isFromProfile(reading: BeaconBalanceReading, profile: NetworkProfileEthereum): boolean {
    const { from } = reading,
      { beacon, yieldSnapshotsPath } = profile
    return match(reading.source)
      .with(BeaconBalanceSource.beacon, () => {
        const nodes = from.split(BeaconClient.DescriptionSeparator)
        return beacon.map(NetworkEndpoint.describe).some(node => nodes.includes(node))
      })
      .with(BeaconBalanceSource.snapshot, () => yieldSnapshotsPath != null && Path.dirname(from) === Path.resolve(yieldSnapshotsPath))
      .exhaustive()
  }
}
