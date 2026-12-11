import { PublicKey } from "@solana/web3.js"
import { isEqual, isPlainObject, takeRightWhile } from "lodash"
import { match, P } from "ts-pattern"

import type { DecodedValue, DecodedValueList, DecodedValueRecord } from "./DecodedValue.js"

/** One used slot of a list: its position in the list and its value. */
export interface ListSlot {
  /** The slot's position in the list, from 0. */
  index: number
  /** The slot's value. */
  value: DecodedValue
}

/**
 * A list read as a fixed-capacity slot table, the way contract storage keeps
 * one (a Solana account's `[T; N]` array, an operator roster, a message
 * buffer's descriptors): the slots in use are kept, the empty ones are not.
 *
 * A slot is empty when its value is blank — zero, `false`, empty, all-zero
 * bytes or an all-zero address, or a record / list of blanks — or when it is
 * part of the trailing filler: a run of at least {@link ListSlots.MinimumFillerRun}
 * identical records ending the list, which is how a program fills the unused
 * slots it marks with a sentinel instead of zero (`registry_index: 65535`).
 */
export namespace ListSlots {
  /**
   * The fewest identical records ending a list that count as filler.
   * Lowering it reads shorter real runs as empty; raising it prints longer
   * sentinel-filled tails.
   */
  export const MinimumFillerRun = 3
  /** The all-zero Solana public key, as an unused account slot holds it. */
  export const ZeroSolanaAddress = PublicKey.default.toBase58()
  /** A hex string of zero bytes (`0x` for none): all-zero bytes, and the zero Ethereum address. */
  export const ZeroHexPattern = /^0x0*$/

  /**
   * Whether a value is blank: zero, `false`, the empty string, all-zero hex,
   * the all-zero Solana address, or a record / list whose members are all blank.
   *
   * @param value - A decoded value.
   * @returns Whether the value holds nothing.
   */
  export function isBlank(value: DecodedValue): boolean {
    // Matched as `unknown`: narrowing the recursive DecodedValue union is too deep for tsc.
    return match(value as unknown)
      .with(P.union("", ZeroSolanaAddress, 0, 0n, false), () => true)
      .with(P.string, text => ZeroHexPattern.test(text))
      .with(P.union(P.number, P.bigint, P.boolean), () => false)
      .with(P.array(), list => (list as DecodedValueList).every(isBlank))
      .otherwise(record => Object.values(record as DecodedValueRecord).every(isBlank))
  }

  /**
   * The slots of a list that are in use, in order, each with its position:
   * every element except the blank ones and the trailing filler.
   *
   * @param list - The list.
   * @returns The used slots; as many as the list has elements when none is empty.
   */
  export function used(list: DecodedValueList): ListSlot[] {
    const fillerStart = list.length - fillerRun(list).length
    return list.flatMap((value, index) => (index >= fillerStart || isBlank(value) ? [] : [{ index, value }]))
  }

  /** The trailing filler of a list: its final identical records, when there are enough of them. */
  function fillerRun(list: DecodedValueList): DecodedValueList {
    const last = list[list.length - 1],
      run = isPlainObject(last) ? takeRightWhile(list, element => isEqual(element, last)) : []
    return run.length >= MinimumFillerRun ? run : []
  }
}
