import { ScalarType, type FieldInfo } from "@protobuf-ts/runtime"
import { OppValue } from "@wireio/explorer-shared"
import { AttestationType, Envelope, Message, SyndicateLIQ } from "@wireio/opp-typescript-models"

import { ChainCode, createEnvelope, createMessage, createSyndication, EpochIndex, Sequence, TotalSyndicated } from "./oppFixtures.js"

/** The decoded syndication every fixture carries. */
const DecodedSyndication = {
  [OppValue.AttestationTypeName]: AttestationType[AttestationType.SYNDICATE_LIQ],
  [OppValue.AttestationContentName]: { chainCode: ChainCode, sequence: Sequence, totalSyndicated: TotalSyndicated }
}

describe("OppValue", () => {
  it("decodes an envelope with its endpoints, bytes and attestations", () => {
    const { kind, value } = OppValue.envelope(Envelope.toBinary(createEnvelope()))
    expect(kind).toBe(OppValue.EnvelopeKind)
    expect(value).toMatchObject({
      endpoints: { start: { kind: "WIRE", id: 1 }, end: { kind: "EVM", id: 31_337 } },
      epochIndex: EpochIndex,
      previousEnvelopeHash: "0xabcd",
      messages: [{ payload: { version: 1, attestations: [DecodedSyndication] } }]
    })
  })

  it("decodes one message and a list of messages", () => {
    const bytes = Message.toBinary(createMessage())
    expect(OppValue.message(bytes)).toEqual({
      kind: OppValue.MessageKind,
      value: { payload: { version: 1, attestations: [DecodedSyndication] } }
    })
    const { kind, value } = OppValue.messages([bytes, bytes])
    expect(kind).toBe(OppValue.MessagesKind)
    expect(value).toHaveLength(2)
  })

  it("decodes an attestation by its type, and keeps undecodable bytes as hex with the reason", () => {
    expect(OppValue.attestation(AttestationType.SYNDICATE_LIQ, SyndicateLIQ.toBinary(createSyndication()))).toEqual({
      kind: OppValue.AttestationKind,
      value: DecodedSyndication
    })
    const { value } = OppValue.attestation(AttestationType.UNSPECIFIED, new Uint8Array([1, 2]))
    expect(value).toMatchObject({
      [OppValue.AttestationTypeName]: AttestationType[AttestationType.UNSPECIFIED],
      [OppValue.AttestationDataName]: "0x0102"
    })
    expect(value).toHaveProperty(OppValue.AttestationReasonName)
  })

  it("throws for bytes that are not the expected message", () => {
    expect(() => OppValue.envelope(new Uint8Array([0xff, 0xff, 0xff]))).toThrow()
  })

  it("renders only the chosen member of a oneof and enum values without a name as numbers", () => {
    const fields = [
        { no: 1, name: "a", localName: "a", jsonName: "a", kind: "scalar", T: ScalarType.STRING, repeat: 0, opt: false, oneof: "choice" },
        { no: 2, name: "b", localName: "b", jsonName: "b", kind: "scalar", T: ScalarType.STRING, repeat: 0, opt: false, oneof: "choice" },
        { no: 3, name: "c", localName: "c", jsonName: "c", kind: "enum", T: () => ["E", { 1: "ONE" }], repeat: 0, opt: false, oneof: undefined },
        { no: 4, name: "d", localName: "d", jsonName: "d", kind: "enum", T: () => ["E", { 1: "ONE" }], repeat: 0, opt: false, oneof: undefined }
      ] as FieldInfo[],
      type = { typeName: "test.Choice", fields }
    expect(OppValue.fromMessage(type, { choice: { oneofKind: "a", a: "x" }, c: 1, d: 9 })).toEqual({ a: "x", c: "ONE", d: 9 })
    expect(OppValue.fromMessage(type, { choice: { oneofKind: undefined } })).toEqual({})
  })
})

