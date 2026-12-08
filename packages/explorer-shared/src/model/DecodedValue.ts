import { identity, isPlainObject, mapValues } from "lodash"
import { match, P } from "ts-pattern"

/**
 * A value decoded from a contract interface into a readable, JSON-ready form:
 * integers stay exact as `bigint`, byte strings become `0x` hex, addresses and
 * public keys become their canonical text spelling, and structs / tuples / lists
 * nest as records and lists.
 */
export type DecodedValue =
  | string
  | number
  | boolean
  | bigint
  | DecodedValueList
  | DecodedValueRecord

/** An ordered list of {@link DecodedValue}s — an array, a tuple without names, a vector. */
export interface DecodedValueList extends Array<DecodedValue> {}

/** A record of named {@link DecodedValue}s — a struct, a named tuple, a table row. */
export interface DecodedValueRecord {
  [name: string]: DecodedValue
}

/**
 * One named, typed value: a function or instruction argument, an event field, a
 * return value, or a chain-specific fact (gas used, compute units, CPU time).
 */
export interface DecodedArgument {
  /** The interface's name for the value; the positional index when it has none. */
  name: string
  /** The interface's type spelling (`uint256`, `address`, `u64`, `pubkey`, `asset`, …). */
  type: string
  /** The decoded value. */
  value: DecodedValue
  /**
   * The readable name of the value, when it is an address the decoder's
   * address book knows by another name (`SyndicationPool`, a linked wallet's
   * WIRE account, `liqsol_core:global_state`).
   */
  label?: string
  /**
   * A further decoding of an opaque value — an OPP envelope inside a `bytes`
   * argument, for example — added by a platform enricher.
   */
  enrichment?: DecodedEnrichment
}

/** A further decoding of an opaque {@link DecodedArgument} value. */
export interface DecodedEnrichment {
  /** What the opaque value was decoded as (`OPP Envelope`, `OPP attestations`, …). */
  kind: string
  /** The decoded content. */
  value: DecodedValue
}

export namespace DecodedValue {
  /** The prefix of every hex spelling this package produces. */
  export const HexPrefix = "0x"
  /** Radix of a hex digit. */
  export const HexRadix = 16
  /** Hex digits per byte. */
  export const HexDigitsPerByte = 2

  /**
   * Bytes as a `0x`-prefixed lower-case hex string.
   *
   * @param bytes - The bytes.
   * @returns `0x` followed by two hex digits per byte (`0x` for no bytes).
   */
  export function bytesToHex(bytes: Uint8Array | ReadonlyArray<number>): string {
    return (
      HexPrefix +
      Array.from(bytes, byte =>
        byte.toString(HexRadix).padStart(HexDigitsPerByte, "0")
      ).join("")
    )
  }

  /**
   * A plain JSON value (as an RPC or an ABI decoder returns it) as a
   * {@link DecodedValue}: nullish becomes the empty string, byte arrays become
   * hex, arrays become lists, plain objects become records; primitives are kept
   * and anything else (a class instance) becomes its string spelling.
   *
   * @param json - The JSON value.
   * @returns The decoded value.
   */
  export function fromJson(json: unknown): DecodedValue {
    return match(json)
      .with(P.nullish, () => "")
      .with(P.union(P.string, P.number, P.boolean, P.bigint), identity)
      .with(P.instanceOf(Uint8Array), bytesToHex)
      .with(P.array(), list => list.map(fromJson))
      .with(P.when(isPlainObject), record =>
        mapValues(record as Record<string, unknown>, fromJson)
      )
      .otherwise(String)
  }

  /**
   * The JSON-serialisable form of a {@link DecodedValue}: every `bigint` becomes
   * its decimal string, so `JSON.stringify` neither throws nor loses precision.
   *
   * @param value - A decoded value.
   * @returns The value with no `bigint` left in it.
   */
  export function toJsonSafe(value: DecodedValue): unknown {
    // Matched as `unknown`: narrowing the recursive DecodedValue union is too deep for tsc.
    return match(value as unknown)
      .with(P.bigint, big => big.toString())
      .with(P.union(P.string, P.number, P.boolean), identity)
      .with(P.array(), list => list.map(toJsonSafe))
      .otherwise(record => mapValues(record as DecodedValueRecord, toJsonSafe))
  }

  /**
   * A decoded integer as a `bigint` (an ABI decoder gives a `uint256` as a
   * bigint, a small one sometimes as a number).
   *
   * @param value - A decoded value.
   * @returns The integer; `undefined` for anything that is not a number.
   */
  export function toBigInt(value: DecodedValue): bigint {
    // Matched as `unknown`: narrowing the recursive DecodedValue union is too deep for tsc.
    return match(value as unknown)
      .with(P.bigint, identity)
      .with(P.number, number => BigInt(number))
      .otherwise(() => undefined)
  }
}
