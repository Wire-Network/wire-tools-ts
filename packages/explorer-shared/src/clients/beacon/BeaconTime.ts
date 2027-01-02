import Assert from "node:assert"

import { ProtocolTiming } from "@wireio/cluster-tool"

import type { BeaconClient } from "./BeaconClient.js"

/**
 * The beacon chain's clock: slots and epochs as times, and times as slots and
 * epochs, from the chain's genesis time, slot length and epoch length. Built
 * from a beacon node's genesis and spec, or — with no beacon node — from the
 * same values a contract records (StakingModule's `GENESIS_TIME`,
 * `SECONDS_PER_SLOT`, `SLOTS_PER_EPOCH`).
 */
export class BeaconTime {
  /**
   * @param genesisTime - Unix time of slot 0, in seconds.
   * @param secondsPerSlot - A slot's length, in seconds.
   * @param slotsPerEpoch - Slots in an epoch.
   */
  constructor(
    readonly genesisTime: bigint,
    readonly secondsPerSlot: bigint,
    readonly slotsPerEpoch: bigint
  ) {
    Assert.ok(secondsPerSlot > 0n && slotsPerEpoch > 0n, "BeaconTime: a slot and an epoch must have a length")
  }

  /**
   * The clock a beacon node reports.
   *
   * @param genesis - The node's genesis.
   * @param spec - The node's configuration.
   * @returns The clock.
   * @throws When the spec lacks the slot or epoch length.
   */
  static fromBeacon(genesis: BeaconClient.Genesis, spec: BeaconClient.Spec): BeaconTime {
    const secondsPerSlot = spec[BeaconTime.SecondsPerSlotKey],
      slotsPerEpoch = spec[BeaconTime.SlotsPerEpochKey]
    Assert.ok(secondsPerSlot != null && slotsPerEpoch != null, `the beacon spec lacks ${BeaconTime.SecondsPerSlotKey} or ${BeaconTime.SlotsPerEpochKey}`)
    return new BeaconTime(BigInt(genesis.genesis_time), BigInt(secondsPerSlot), BigInt(slotsPerEpoch))
  }

  /** An epoch's length, in seconds. */
  get secondsPerEpoch(): bigint {
    return this.secondsPerSlot * this.slotsPerEpoch
  }

  /**
   * When a slot starts.
   *
   * @param slot - The slot.
   * @returns Its start.
   */
  slotTime(slot: bigint): Date {
    return BeaconTime.toDate(this.genesisTime + slot * this.secondsPerSlot)
  }

  /**
   * An epoch's first slot.
   *
   * @param epoch - The epoch.
   * @returns The slot, which may have no block.
   */
  epochSlot(epoch: bigint): bigint {
    return epoch * this.slotsPerEpoch
  }

  /**
   * When an epoch starts.
   *
   * @param epoch - The epoch.
   * @returns Its first slot's start.
   */
  epochTime(epoch: bigint): Date {
    return this.slotTime(this.epochSlot(epoch))
  }

  /**
   * The slot running at a time (slot 0 before genesis).
   *
   * @param time - The time.
   * @returns The slot.
   */
  slotAt(time: Date): bigint {
    const seconds = BigInt(Math.floor(time.getTime() / ProtocolTiming.MsPerSecond)) - this.genesisTime
    return seconds <= 0n ? 0n : seconds / this.secondsPerSlot
  }

  /**
   * The epoch running at a time (epoch 0 before genesis).
   *
   * @param time - The time.
   * @returns The epoch.
   */
  epochAt(time: Date): bigint {
    return this.slotAt(time) / this.slotsPerEpoch
  }
}

export namespace BeaconTime {
  /** The spec key of a slot's length. */
  export const SecondsPerSlotKey = "SECONDS_PER_SLOT"
  /** The spec key of an epoch's length in slots. */
  export const SlotsPerEpochKey = "SLOTS_PER_EPOCH"
  /** The epoch the beacon chain writes for "not set" (2^64 − 1). */
  export const FarFutureEpoch = 18_446_744_073_709_551_615n
  /**
   * Whether an epoch is set: neither zero (a contract's unset field) nor the far-future epoch.
   *
   * @param epoch - The epoch, if any.
   * @returns `true` for a real epoch.
   */
  export function isSet(epoch: bigint): boolean {
    return epoch != null && epoch !== 0n && epoch !== FarFutureEpoch
  }

  /**
   * A Unix time in seconds as a date.
   *
   * @param seconds - The time.
   * @returns The date.
   */
  export function toDate(seconds: bigint): Date {
    return new Date(Number(seconds) * ProtocolTiming.MsPerSecond)
  }

  /**
   * A date as a Unix time in whole seconds, the fraction dropped.
   *
   * @param time - The date.
   * @returns The time in seconds.
   */
  export function toSeconds(time: Date): bigint {
    return BigInt(Math.floor(time.getTime() / ProtocolTiming.MsPerSecond))
  }
}
