import { Either } from "@3fv/prelude-ts"
import type { FieldInfo } from "@protobuf-ts/runtime"
import {
  AttestationType,
  AutoConvertLIQ,
  BatchOperatorGroups,
  DesyndicateLIQ,
  LIQYield,
  NodeOwnerRegistration,
  NodeOwnerResult,
  OperatorAction,
  Operators,
  SwapOrderApproval,
  SwapOrderUpdate,
  SyndicateLIQ,
  type AttestationEntry
} from "@wireio/opp-typescript-models"
import identity from "lodash/identity.js"
import { match, P } from "ts-pattern"

/**
 * The part of a `protobuf-ts` `MessageType` an attestation decode uses:
 * `fromBinary` to decode, `typeName` to label the result, and the generated
 * `fields` a reader walks to render the decoded message.
 */
export interface AttestationMessageType {
  /** The proto message's full name (`sysio.opp.attestations.SyndicateLIQ`). */
  readonly typeName: string
  /** The message's fields, as the code generator describes them. */
  readonly fields: readonly FieldInfo[]
  /** Decode the message from its protobuf bytes. */
  fromBinary(bytes: Uint8Array): unknown
}

/**
 * Every `AttestationType` mapped to the generated message that decodes its
 * `data` bytes. A type without an entry (`UNSPECIFIED`, a type this map does not
 * know) decodes to an {@link AttestationDecodeKind.raw} result. The keys are
 * `AttestationType` members, so a rename in the generated package is a compile
 * error here.
 */
export const AttestationDecoders: Partial<Record<AttestationType, AttestationMessageType>> = {
  [AttestationType.OPERATOR_ACTION]: OperatorAction,
  [AttestationType.OPERATORS]: Operators,
  [AttestationType.BATCH_OPERATOR_GROUPS]: BatchOperatorGroups,
  // Outpost → depot: a node-owner claim (actor, keys, account, tier) from BAR's
  // commitNode. The V2 claim also carries the commitment's id.
  [AttestationType.NODE_OWNER_REG]: NodeOwnerRegistration,
  [AttestationType.NODE_OWNER_REG_V2]: NodeOwnerRegistration,
  // Depot → outpost: a tracked commitment's result.
  [AttestationType.NODE_OWNER_RESULT]: NodeOwnerResult,
  // Outpost → depot: a syndication into the depot, and the pool's yield report.
  [AttestationType.SYNDICATE_LIQ]: SyndicateLIQ,
  [AttestationType.LIQ_YIELD]: LIQYield,
  // Depot → outpost: the payout a desyndication orders.
  [AttestationType.DESYNDICATE_LIQ]: DesyndicateLIQ,
  [AttestationType.SWAP_ORDER_APPROVAL]: SwapOrderApproval,
  [AttestationType.SWAP_ORDER_UPDATE]: SwapOrderUpdate,
  [AttestationType.AUTO_CONVERT_LIQ]: AutoConvertLIQ
}

/** Whether an attestation's `data` decoded into its typed message. */
export enum AttestationDecodeKind {
  /** Decoded with its type's generated message. */
  decoded = "decoded",
  /** Left as it was; {@link RawAttestationFallback.reason} says why. */
  raw = "raw"
}

/** A successful decode: the typed message. */
export interface DecodedAttestationMessage {
  /** {@link AttestationDecodeKind.decoded}. */
  kind: AttestationDecodeKind.decoded
  /** The proto `typeName` of the message that decoded the entry. */
  typeName: string
  /** The decoded message; its class depends on the attestation type. */
  value: unknown
}

/**
 * An object that might be the `Buffer.toJSON()` form
 * (`{ type: "Buffer", data: number[] }`). Both members are `unknown` because the
 * value arrives untrusted from a JSON round trip; {@link attestationBytes}
 * narrows them.
 */
export interface BufferJsonCandidate {
  /** `"Buffer"` in the `Buffer.toJSON()` form. */
  type?: unknown
  /** The byte values in the `Buffer.toJSON()` form. */
  data?: unknown
}

/**
 * Every encoding an attestation's `data` can arrive in: the `Uint8Array` off the
 * wire, the base64 string a JSON round trip produces, or the
 * `{ type: "Buffer", data: number[] }` that `Buffer.toJSON()` leaves.
 * {@link attestationBytes} accepts all three.
 */
export type SerializedAttestationData = AttestationEntry["data"] | string | BufferJsonCandidate

/**
 * An `AttestationEntry` with only `data` widened to
 * {@link SerializedAttestationData}: every other field stays the generated
 * type's, and a real `AttestationEntry` satisfies it unchanged.
 */
export interface SerializedAttestationEntry extends Omit<AttestationEntry, "data"> {
  /** The attestation's payload, in any {@link SerializedAttestationData} encoding. */
  data: SerializedAttestationData
}

/** A decode that did not happen: the entry as it was, and why. */
export interface RawAttestationFallback {
  /** {@link AttestationDecodeKind.raw}. */
  kind: AttestationDecodeKind.raw
  /** Why the entry was not decoded. */
  reason: string
  /** The entry, undecoded. */
  entry: SerializedAttestationEntry
}

/** The outcome of {@link decodeAttestation}, discriminated by `kind`. */
export type DecodedAttestation = DecodedAttestationMessage | RawAttestationFallback

/** Why an entry stays raw: its type has no decoder. */
export const NoDecoderReason = "no decoder registered for AttestationType="
/** Why an entry stays raw: its `data` is in no known encoding. */
export const UnrecognizedEncodingReason = "unrecognized data encoding"
/** Why an entry stays raw: its bytes did not decode. */
export const DecodeFailedReason = "decode failed: "
/** The `type` of the `Buffer.toJSON()` form. */
export const BufferJsonType = "Buffer"

/**
 * Decode an attestation entry's `data` with its type's generated message. The
 * result is {@link AttestationDecodeKind.raw} when the type has no decoder, the
 * data is in no known encoding, or the bytes do not decode.
 *
 * @param entry - The attestation entry (from an envelope, or a JSON round trip of one).
 * @returns The typed message, or the entry with the reason it stayed raw.
 */
export function decodeAttestation(entry: SerializedAttestationEntry): DecodedAttestation {
  const decoder = AttestationDecoders[entry.type],
    bytes = attestationBytes(entry.data),
    raw = (reason: string): RawAttestationFallback => ({ kind: AttestationDecodeKind.raw, reason, entry })
  return decoder == null
    ? raw(`${NoDecoderReason}${entry.type}`)
    : bytes == null
      ? raw(UnrecognizedEncodingReason)
      : Either.try(() => decoder.fromBinary(bytes) as object).match<DecodedAttestation>({
          Left: error => raw(`${DecodeFailedReason}${error.message}`),
          Right: value => ({ kind: AttestationDecodeKind.decoded, typeName: decoder.typeName, value })
        })
}

/**
 * An attestation's `data` as bytes: a `Uint8Array` (or `Buffer`) as it is, a
 * base64 string decoded, a `Buffer.toJSON()` object rebuilt.
 *
 * @param data - The entry's `data`.
 * @returns The bytes, or `undefined` for any other shape.
 */
export function attestationBytes(data: unknown): Uint8Array {
  return match(data)
    .with(P.instanceOf(Uint8Array), identity<Uint8Array>)
    .with(P.string, text => new Uint8Array(Buffer.from(text, "base64")))
    .with({ type: BufferJsonType, data: P.array(P.number) }, ({ data: values }) => Uint8Array.from(values))
    .otherwise(() => undefined)
}

/**
 * A value made safe for `JSON.stringify`: bigints become decimal strings and
 * `Uint8Array`s (`Buffer`s included) base64. It walks the value itself because
 * `Buffer.prototype.toJSON()` runs before any `JSON.stringify` replacer and
 * would turn a `Buffer` into `{ type: "Buffer", data: [...] }` first.
 *
 * @param value - Any value, typically a decoded proto message.
 * @returns The same structure with bigints and bytes converted.
 */
export function jsonSafe(value: unknown): unknown {
  return match(value)
    .with(P.nullish, identity)
    .with(P.bigint, big => big.toString())
    .with(P.instanceOf(Uint8Array), bytes => Buffer.from(bytes).toString("base64"))
    .with(P.array(), list => list.map(jsonSafe))
    .with(P.when(isObject), object =>
      Object.fromEntries(Object.entries(object).map(([key, member]) => [key, jsonSafe(member)]))
    )
    .otherwise(identity)
}

/** Whether a value is a non-null object. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
