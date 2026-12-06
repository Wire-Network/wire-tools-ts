import { ScalarType, type EnumInfo, type FieldInfo } from "@protobuf-ts/runtime"
import {
  AttestationDecodeKind,
  AttestationDecoders,
  decodeAttestation,
  type AttestationMessageType
} from "@wireio/debugging-shared"
import { AttestationEntry, AttestationType, Envelope, Message } from "@wireio/opp-typescript-models"
import { mapValues } from "lodash"
import { match, P } from "ts-pattern"

import {
  DecodedValue,
  type DecodedEnrichment,
  type DecodedValueRecord
} from "../../model/index.js"

/**
 * OPP protobuf payloads as readable {@link DecodedValue}s. A message is rendered
 * by walking the `fields` its code generator describes — field names, enum
 * names, bytes as hex, nested messages — so no proto shape is declared here. An
 * `AttestationEntry` inside an envelope or message is decoded by its type
 * (`@wireio/debugging-shared`'s attestation decoders).
 */
export namespace OppValue {
  /** The heading of a decoded envelope. */
  export const EnvelopeKind = "OPP envelope"
  /** The heading of a decoded message. */
  export const MessageKind = "OPP message"
  /** The heading of a decoded message list. */
  export const MessagesKind = "OPP messages"
  /** The heading of a decoded attestation. */
  export const AttestationKind = "OPP attestation"

  /** The part of a generated message type a render walks. */
  export interface ReflectedMessageType {
    /** The proto message's full name. */
    readonly typeName: string
    /** The message's fields, as the code generator describes them. */
    readonly fields: readonly FieldInfo[]
  }

  /** The member of a decoded attestation naming its type. */
  export const AttestationTypeName = "type"
  /** The member of a decoded attestation holding its content. */
  export const AttestationContentName = "content"
  /** The member of an undecoded attestation explaining why. */
  export const AttestationReasonName = "undecoded"
  /** The member of an undecoded attestation holding its bytes. */
  export const AttestationDataName = "data"

  /**
   * An envelope's bytes, decoded.
   *
   * @param bytes - A serialized `sysio.opp.Envelope`.
   * @returns The envelope, with every message and attestation decoded.
   * @throws When the bytes are not an envelope.
   */
  export function envelope(bytes: Uint8Array): DecodedEnrichment {
    return { kind: EnvelopeKind, value: fromMessage(Envelope, Envelope.fromBinary(bytes)) }
  }

  /**
   * One message's bytes, decoded.
   *
   * @param bytes - A serialized `sysio.opp.Message`.
   * @returns The message, with its attestations decoded.
   * @throws When the bytes are not a message.
   */
  export function message(bytes: Uint8Array): DecodedEnrichment {
    return { kind: MessageKind, value: fromMessage(Message, Message.fromBinary(bytes)) }
  }

  /**
   * A list of messages' bytes, decoded.
   *
   * @param list - Serialized `sysio.opp.Message`s.
   * @returns The messages, each with its attestations decoded.
   * @throws When an item is not a message.
   */
  export function messages(list: Uint8Array[]): DecodedEnrichment {
    return { kind: MessagesKind, value: list.map(bytes => fromMessage(Message, Message.fromBinary(bytes))) }
  }

  /**
   * One attestation's bytes, decoded by its type.
   *
   * @param type - The attestation's type.
   * @param bytes - Its serialized payload.
   * @returns The attestation; its bytes as hex when the type has no decoder or the bytes do not decode.
   */
  export function attestation(type: AttestationType, bytes: Uint8Array): DecodedEnrichment {
    return { kind: AttestationKind, value: attestationValue({ type, dataSize: bytes.length, data: bytes }) }
  }

  /**
   * A decoded protobuf message as a record of its set fields, keyed by the
   * generated property name.
   *
   * @param type - The message's generated type.
   * @param message - The decoded message.
   * @returns The record; a field of a `oneof` other than the chosen one is left out.
   */
  export function fromMessage(type: ReflectedMessageType, message: object): DecodedValueRecord {
    const members = message as Record<string, unknown>
    return Object.fromEntries(
      type.fields.flatMap(field => {
        const value =
          field.oneof == null ? members[field.localName] : chosenOneofValue(members[field.oneof], field.localName)
        return value === undefined ? [] : [[field.localName, fromField(field, value)]]
      })
    )
  }

  /** The value of `localName` in a protobuf-ts `oneof` group, when it is the chosen member. */
  function chosenOneofValue(group: unknown, localName: string): unknown {
    return match(group)
      .with({ oneofKind: localName }, chosen => (chosen as Record<string, unknown>)[localName])
      .otherwise(() => undefined)
  }

  /** One field's value: each item of a repeated field, else the value itself. */
  function fromField(field: FieldInfo, value: unknown): DecodedValue {
    return match(value)
      .with(P.array(), list => list.map(item => fromSingle(field, item)))
      .otherwise(single => fromSingle(field, single))
  }

  /** One non-repeated field value by the field's kind. */
  function fromSingle(field: FieldInfo, value: unknown): DecodedValue {
    return match(field)
      .with({ kind: "scalar", T: ScalarType.BYTES }, () => DecodedValue.bytesToHex(value as Uint8Array))
      .with({ kind: "enum" }, ({ T }) => enumName(T(), value as number))
      .with({ kind: "message" }, ({ T }) => {
        const type = T()
        return type.typeName === AttestationEntry.typeName
          ? attestationValue(value as AttestationEntry)
          : fromMessage(type, value as object)
      })
      .with({ kind: "map" }, () => mapValues(value as Record<string, unknown>, DecodedValue.fromJson))
      .otherwise(() => DecodedValue.fromJson(value))
  }

  /** An enum value's generated name (prefix already stripped), or the number when it has none. */
  function enumName(info: EnumInfo, value: number): DecodedValue {
    const [, values] = info
    return values[value] ?? value
  }

  /** An attestation entry: its type's name and its decoded content, or its bytes and why they stayed raw. */
  function attestationValue(entry: AttestationEntry): DecodedValueRecord {
    const typeName = AttestationType[entry.type] ?? entry.type,
      decoded = decodeAttestation(entry)
    return match(decoded)
      .with({ kind: AttestationDecodeKind.decoded }, ({ value }) => ({
        [AttestationTypeName]: typeName,
        [AttestationContentName]: fromMessage(
          AttestationDecoders[entry.type] as AttestationMessageType,
          value as object
        )
      }))
      .otherwise(({ reason }) => ({
        [AttestationTypeName]: typeName,
        [AttestationReasonName]: reason,
        [AttestationDataName]: DecodedValue.bytesToHex(entry.data)
      }))
  }
}
