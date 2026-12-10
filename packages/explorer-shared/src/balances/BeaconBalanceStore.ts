import Fs from "node:fs"
import Path from "node:path"

import { withFileLock } from "@wireio/cluster-tool"
import { getLogger } from "@wireio/shared"
import { min, pickBy, sortBy, sortedUniq, uniqBy } from "lodash"

import { type BeaconBalanceReading, BeaconBalanceReadingCodec, type BeaconBalanceSource } from "./BeaconBalanceReading.js"

const log = getLogger(__filename)

/**
 * A network profile's recorded validator balances: what beacon nodes reported
 * at finalized slots (and balances imported from yield-crank snapshots), kept
 * because the nodes serve no state older than the newest finalized one. One
 * JSON-lines file per range of {@link BeaconBalanceStore.ShardSlots} slots;
 * every write happens under the store's file lock, so the recorder's timer and
 * any other run never store a balance twice.
 */
export class BeaconBalanceStore {
  /**
   * @param path - The store's directory (`<profile cache>/balances`).
   */
  constructor(readonly path: string) {}

  /**
   * The balances stored at a slot, across its readings: a validator's first
   * stored balance is the one kept.
   *
   * @param slot - The slot.
   * @returns Validator index → balance in gwei.
   */
  balancesAt(slot: number): Map<string, bigint> {
    return this.readingsAt(slot).reduce((balances, reading) => {
      Object.entries(reading.balances)
        .filter(([index]) => !balances.has(index))
        .forEach(([index, gwei]) => balances.set(index, BigInt(gwei)))
      return balances
    }, new Map<string, bigint>())
  }

  /**
   * One validator's stored balances across every slot, oldest first: at each
   * slot its first stored balance (as {@link balancesAt} keeps it).
   *
   * @param index - The validator index, in decimal.
   * @returns Its entries; none when the store holds no balance of it.
   */
  history(index: string): BeaconBalanceStore.Entry[] {
    const entries = this.shardStarts()
      .flatMap(start => this.readingsIn(this.shardFile(start)))
      .filter(reading => reading.balances[index] != null)
      .map(reading => ({ slot: reading.slot, gwei: BigInt(reading.balances[index]), source: reading.source, from: reading.from }))
    return uniqBy(sortBy(entries, entry => entry.slot), entry => entry.slot)
  }

  /**
   * The slots of a range at which the store has a reading from a source.
   *
   * @param source - The source.
   * @param first - The range's first slot.
   * @param last - The range's last slot.
   * @returns The slots, oldest first.
   */
  slots(source: BeaconBalanceSource, first: number, last: number): number[] {
    const slots = this.shardStarts()
      .filter(start => start >= BeaconBalanceStore.shardStart(first) && start <= last)
      .flatMap(start => this.slotsIn(start, source))
      .filter(slot => slot >= first && slot <= last)
    return sortedUniq(sortBy(slots))
  }

  /**
   * The oldest slot at which the store has a reading from a source.
   *
   * @param source - The source.
   * @returns The slot; nothing when the store has no such reading.
   */
  firstSlot(source: BeaconBalanceSource): number {
    return this.shardStarts().reduce<number>((found, start) => found ?? min(this.slotsIn(start, source)), undefined)
  }

  /**
   * The validators whose balance at a slot the store lacks.
   *
   * @param slot - The slot.
   * @param indexes - The validators wanted.
   * @returns Those of them without a stored balance, in their order.
   */
  missing(slot: number, indexes: string[]): string[] {
    const stored = this.balancesAt(slot)
    return indexes.filter(index => !stored.has(index))
  }

  /**
   * Store a reading's balances that the store lacks at its slot. A balance
   * already stored is kept; a different one for the same validator and slot
   * (two finalized reads cannot differ) is logged and left out.
   *
   * @param reading - The reading.
   * @returns The validators whose balance it stored, in the reading's order.
   */
  async store(reading: BeaconBalanceReading): Promise<string[]> {
    return withFileLock(Path.join(this.path, BeaconBalanceStore.LockName), async () => {
      const stored = this.balancesAt(reading.slot)
      Object.entries(reading.balances)
        .filter(([index, gwei]) => stored.has(index) && stored.get(index) !== BigInt(gwei))
        .forEach(([index, gwei]) =>
          log.warn(
            `[explorer] slot ${reading.slot} validator ${index}: ${reading.from} reports ${gwei} gwei, ` +
              `but ${stored.get(index)} is stored; the stored balance is kept`
          )
        )
      const newBalances = pickBy(reading.balances, (_gwei, index) => !stored.has(index)),
        indexes = Object.keys(newBalances)
      if (indexes.length > 0) {
        Fs.mkdirSync(this.path, { recursive: true })
        Fs.appendFileSync(
          this.shardFile(reading.slot),
          `${BeaconBalanceReadingCodec.serializeCompact({ ...reading, balances: newBalances })}\n`
        )
      }
      return indexes
    })
  }

  /** The first slot of each shard file the store has, oldest first. */
  private shardStarts(): number[] {
    const names = Fs.existsSync(this.path) ? Fs.readdirSync(this.path) : []
    return sortBy(
      names
        .filter(name => name.endsWith(BeaconBalanceStore.ShardExtension))
        .map(name => Number(Path.basename(name, BeaconBalanceStore.ShardExtension)))
    )
  }

  /** The slots of a shard's readings from a source, in the order they were stored. */
  private slotsIn(start: number, source: BeaconBalanceSource): number[] {
    return this.readingsIn(this.shardFile(start))
      .filter(reading => reading.source === source)
      .map(reading => reading.slot)
  }

  /** The readings stored at a slot, in the order they were stored. */
  private readingsAt(slot: number): BeaconBalanceReading[] {
    return this.readingsIn(this.shardFile(slot)).filter(reading => reading.slot === slot)
  }

  /** Every reading a shard file holds, in the order they were stored; none when the file does not exist. */
  private readingsIn(file: string): BeaconBalanceReading[] {
    return Fs.existsSync(file)
      ? Fs.readFileSync(file, "utf8")
          .split("\n")
          .filter(line => line.length > 0)
          .map(line => BeaconBalanceReadingCodec.deserialize(line))
      : []
  }

  /** The file holding a slot's readings. */
  private shardFile(slot: number): string {
    return Path.join(this.path, `${BeaconBalanceStore.shardStart(slot)}${BeaconBalanceStore.ShardExtension}`)
  }
}

export namespace BeaconBalanceStore {
  /** The store's directory under a profile's cache directory. */
  export const BalancesSubpath = "balances"
  /**
   * Slots per file: about 14 days of 12-second slots, at most 3,125 epoch
   * readings. Changing it moves where existing readings are looked for.
   */
  export const ShardSlots = 100_000
  /** The extension of a shard file. */
  export const ShardExtension = ".jsonl"
  /** The name whose `.lock` sibling guards every write. */
  export const LockName = "store"

  /** One validator's balance at one slot, as {@link BeaconBalanceStore.history} gives it. */
  export interface Entry {
    /** The slot. */
    slot: number
    /** The balance, in gwei. */
    gwei: bigint
    /** Where it came from. */
    source: BeaconBalanceSource
    /** The beacon nodes asked, or the snapshot file that gave it. */
    from: string
  }

  /**
   * The first slot of the file holding a slot's readings.
   *
   * @param slot - The slot.
   * @returns The slot rounded down to a multiple of {@link ShardSlots}.
   */
  export function shardStart(slot: number): number {
    return slot - (slot % ShardSlots)
  }
}
