import { createHash } from "node:crypto"

import { asOption } from "@3fv/prelude-ts"
import { DebugOutpostEndpointsType } from "@wireio/opp-typescript-models"

import { endpointsTypeToKey } from "../utils/ProtobufHelpers.js"

/**
 * Hex digits of an envelope's sha256 kept as its storage checksum (the last
 * segment of its storage key). Changing it changes every storage key, so the
 * server's new files and every reader's lookups must move together.
 */
export const EnvelopeChecksumHexChars = 16

/** The hash the storage checksum is taken from. */
export const EnvelopeChecksumAlgorithm = "sha256"

/**
 * The checksum an envelope is stored under: the first
 * {@link EnvelopeChecksumHexChars} hex digits of the sha256 of its bytes.
 *
 * @param bytes The serialized envelope, exactly as delivered.
 * @returns The checksum, lower-case hex.
 */
export function envelopeStorageChecksum(bytes: Uint8Array): string {
  return createHash(EnvelopeChecksumAlgorithm)
    .update(bytes)
    .digest("hex")
    .substring(0, EnvelopeChecksumHexChars)
}

/**
 * Zero-pad width of the epoch index at the front of a storage key, so the
 * store's files sort by epoch. Changing it renames every new file; readers
 * parse any width.
 */
export const EnvelopeEpochIndexPadWidth = 8

/**
 * The storage key an envelope is filed under, without extension:
 * `<epochIndex zero-padded>-<endpoints variant name>-<checksum>`.
 *
 * @param epochIndex - The envelope's epoch index.
 * @param endpointsType - The chains it runs between.
 * @param checksum - Its {@link envelopeStorageChecksum}.
 * @returns The key; {@link parseEnvelopeStorageKey} reads it back.
 *
 * @example envelopeStorageKey(42, DebugOutpostEndpointsType.OUTPOST_ETHEREUM_DEPOT, "abc123def4567890")
 *   // "00000042-OUTPOST_ETHEREUM_DEPOT-abc123def4567890"
 */
export function envelopeStorageKey(
  epochIndex: number,
  endpointsType: DebugOutpostEndpointsType,
  checksum: string
): string {
  return `${String(epochIndex).padStart(EnvelopeEpochIndexPadWidth, "0")}-${endpointsTypeToKey(endpointsType)}-${checksum}`
}

/**
 * Decomposed form of a canonical envelope storage key. Filenames are written
 * by the server as `<epochIndex>-<endpointsKey>-<checksum>.{data,metadata}`.
 */
export interface ParsedEnvelopeStorageKey {
  /** The original, fully-formed key (round-trips back to the filename). */
  key: string
  /** Numeric epoch index extracted from the zero-padded prefix. */
  epochIndex: number
  /** Endpoints enum variant name as stored in the filename. */
  endpointsKey: string
  /** Truncated sha256 checksum suffix. */
  checksum: string
}

/**
 * Parse a storage key of the form `"<epochIndex>-<endpointsKey>-<checksum>"`.
 *
 * @param key Filename-style storage key without its extension.
 * @returns The parsed components, or `null` if the key is malformed.
 *
 * @example parseEnvelopeStorageKey("00000042-OUTPOST_ETHEREUM_DEPOT-abc123def4567890")
 */
export function parseEnvelopeStorageKey(
  key: string
): ParsedEnvelopeStorageKey {
  const firstDash = key.indexOf("-")
  if (firstDash < 0) return null
  const lastDash = key.lastIndexOf("-")
  if (lastDash <= firstDash) return null

  const epochStr = key.substring(0, firstDash),
    endpointsKey = key.substring(firstDash + 1, lastDash),
    checksum = key.substring(lastDash + 1),
    epochIndex = parseInt(epochStr, 10)
  if (isNaN(epochIndex)) return null

  return { key, epochIndex, endpointsKey, checksum }
}

/**
 * Reverse-map an endpoints enum name back to its numeric value. Falls back
 * to `UNKNOWN` when no matching member exists — e.g. a peer on an older
 * protobuf schema wrote a name we no longer recognize.
 */
export function resolveEndpointsType(
  endpointsKey: string
): DebugOutpostEndpointsType {
  return asOption(
    (DebugOutpostEndpointsType as Record<string, unknown>)[endpointsKey]
  )
    .filter((v): v is number => typeof v === "number")
    .map(v => v as DebugOutpostEndpointsType)
    .getOrElse(DebugOutpostEndpointsType.UNKNOWN)
}
