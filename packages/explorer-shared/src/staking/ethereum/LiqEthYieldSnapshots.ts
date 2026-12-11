import Fs from "node:fs"
import Path from "node:path"

import { Either } from "@3fv/prelude-ts"
import { SchemaCodec } from "@wireio/cluster-tool-shared"
import { z } from "zod"

import { BeaconTime } from "../../clients/index.js"
import { fileUtils } from "../../utils/index.js"
import { LiqEthYieldRounds } from "./LiqEthYieldRounds.js"

/** A non-negative integer written in decimal. */
const DecimalPattern = /^\d+$/

/** A 32-byte word as `0x` + 64 hex digits. */
const WordPattern = /^0x[0-9a-fA-F]{64}$/

/**
 * The fields of a yield crank's snapshot (`snapshot_<ts>.json`, written by
 * wire-ethereum's `submitDailyYield` crank when it submits) that the balance
 * import reads. A snapshot carries more (previous balances, sums, and on the
 * live oracle exit and top-up arrays); those are left unread.
 */
export const LiqEthYieldSnapshotSchema = z.object({
  /** The round's target, in seconds. */
  ts: z.number().int().positive(),
  /** The beacon slot whose state the balances were read from. */
  slot: z.number().int().nonnegative(),
  /** The balances root the crank submitted. */
  yieldRoot: z.string().regex(WordPattern),
  /** The validator indexes, in the round's order. */
  indexes: z.array(z.string().regex(DecimalPattern)).min(1),
  /** Their balances at {@link slot}, in gwei. */
  curBalances: z.array(z.string().regex(DecimalPattern)).min(1)
})

/** The fields of a yield crank's snapshot the import reads. */
export type LiqEthYieldSnapshot = z.infer<typeof LiqEthYieldSnapshotSchema>

/** Validating codec for {@link LiqEthYieldSnapshotSchema}. */
export const LiqEthYieldSnapshotCodec = SchemaCodec.create<LiqEthYieldSnapshot>(LiqEthYieldSnapshotSchema)

/** A yield crank's snapshot directory, and the check that the chain confirms a snapshot's balances. */
export namespace LiqEthYieldSnapshots {
  /** A snapshot's file name: `snapshot_<target>.json`. */
  export const FilePattern = /^snapshot_\d+\.json$/

  /** One snapshot and the file it was read from. */
  export interface File {
    /** The file's name, in the directory. */
    name: string
    /** The snapshot. */
    snapshot: LiqEthYieldSnapshot
  }

  /** A file named like a snapshot that is not a valid one. */
  export interface Unreadable {
    /** The file's name, in the directory. */
    name: string
    /** Why it could not be read. */
    error: string
  }

  /** What a snapshot directory holds. */
  export interface Directory {
    /** The snapshots, oldest target first. */
    files: File[]
    /** The files named like snapshots that could not be read. */
    unreadable: Unreadable[]
  }

  /**
   * The snapshots in a directory, by target; a file that is not a valid
   * snapshot is reported by name instead. A missing directory holds none.
   *
   * @param path - The directory.
   * @returns The snapshots and the unreadable files.
   */
  export function read(path: string): Directory {
    const names = fileUtils.readNames(path).filter(name => FilePattern.test(name)).sort(),
      results = names.map(name =>
        Either.try(() => LiqEthYieldSnapshotCodec.deserialize(Fs.readFileSync(Path.join(path, name), "utf8"))).match({
          Left: (error): File | Unreadable => ({ name, error: error.message }),
          Right: (snapshot): File | Unreadable => ({ name, snapshot })
        })
      )
    return {
      files: results.filter((result): result is File => "snapshot" in result).sort((a, b) => a.snapshot.ts - b.snapshot.ts),
      unreadable: results.filter((result): result is Unreadable => "error" in result)
    }
  }

  /**
   * A snapshot's balances by validator.
   *
   * @param snapshot - The snapshot.
   * @returns Validator index → balance in gwei.
   * @throws When it lists more validators than balances or the other way round.
   */
  export function balances(snapshot: LiqEthYieldSnapshot): Record<string, string> {
    assertPaired(snapshot)
    return Object.fromEntries(snapshot.indexes.map((index, position) => [index, snapshot.curBalances[position]]))
  }

  /**
   * The root a snapshot's balances give ({@link LiqEthYieldRounds.balancesRoot}):
   * it confirms the balances when it equals the root their round committed.
   *
   * @param snapshot - The snapshot.
   * @returns The root, as lower-case hex.
   * @throws When it lists more validators than balances or the other way round.
   */
  export function root(snapshot: LiqEthYieldSnapshot): string {
    assertPaired(snapshot)
    return LiqEthYieldRounds.balancesRoot(snapshot.indexes.map(BigInt), snapshot.curBalances.map(BigInt))
  }

  /**
   * The slots a round's balances may be read at: the one its target falls in,
   * and, when that is an epoch's first, the one before it too, whose state the
   * yield crank read before it read the exact slot's.
   *
   * @param target - The round's target, in seconds.
   * @param time - The chain's slot clock.
   * @returns The slots, the target's first.
   */
  export function slots(target: bigint, time: BeaconTime): bigint[] {
    const slot = time.slotAt(BeaconTime.toDate(target))
    return slot > 0n && slot === time.epochSlot(slot / time.slotsPerEpoch) ? [slot, slot - 1n] : [slot]
  }

  /** Refuse a snapshot whose validators and balances do not pair up. */
  function assertPaired(snapshot: LiqEthYieldSnapshot): void {
    if (snapshot.indexes.length !== snapshot.curBalances.length) {
      throw new Error(`snapshot ${snapshot.ts} lists ${snapshot.indexes.length} validators but ${snapshot.curBalances.length} balances`)
    }
  }
}
