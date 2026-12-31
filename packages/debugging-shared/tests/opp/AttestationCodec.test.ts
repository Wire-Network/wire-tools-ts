import {
  AttestationDecodeKind,
  AttestationDecoders,
  attestationBytes,
  decodeAttestation,
  jsonSafe
} from "@wireio/debugging-shared"
import {
  AttestationType,
  AutoConvertLIQ,
  BatchOperatorGroups,
  DesyndicateLIQ,
  LIQYield,
  NodeOwnerRegistration,
  NodeOwnerRejectReason,
  NodeOwnerResult,
  SwapOrderApproval,
  SwapOrderUpdate,
  SyndicateLIQ,
  type AttestationEntry
} from "@wireio/opp-typescript-models"

/**
 * Encode a small `BatchOperatorGroups` as protobuf bytes — used to drive a
 * realistic decode path through `decodeAttestation`. Empty `groups` is the
 * minimal valid shape.
 */
function encodeBatchOperatorGroups(): Uint8Array {
  return BatchOperatorGroups.toBinary({
    activeGroupIndex: 0,
    epochIndex: 0,
    groups: [],
    epochDurationSec: 0
  })
}

describe("AttestationDecoders registry", () => {
  it("registers the BatchOperatorGroups class for BATCH_OPERATOR_GROUPS", () => {
    expect(AttestationDecoders[AttestationType.BATCH_OPERATOR_GROUPS]).toBe(
      BatchOperatorGroups
    )
  })

  it.each([
    [AttestationType.SYNDICATE_LIQ, SyndicateLIQ],
    [AttestationType.LIQ_YIELD, LIQYield],
    [AttestationType.DESYNDICATE_LIQ, DesyndicateLIQ]
  ])("registers the syndication message for %s", (type, message) => {
    expect(AttestationDecoders[type]).toBe(message)
  })

  it.each([
    [AttestationType.NODE_OWNER_REG, NodeOwnerRegistration],
    [AttestationType.NODE_OWNER_REG_V2, NodeOwnerRegistration],
    [AttestationType.NODE_OWNER_RESULT, NodeOwnerResult]
  ])("registers the node-owner message for %s", (type, message) => {
    expect(AttestationDecoders[type]).toBe(message)
  })

  it("does not register a decoder for UNSPECIFIED", () => {
    expect(AttestationDecoders[AttestationType.UNSPECIFIED]).toBeUndefined()
  })

  it("every registered decoder exposes a `fromBinary` method", () => {
    Object.values(AttestationDecoders).forEach(decoder => {
      expect(typeof decoder?.fromBinary).toBe("function")
      expect(typeof decoder?.typeName).toBe("string")
      expect(Array.isArray(decoder?.fields)).toBe(true)
    })
  })
})

describe("decodeAttestation", () => {
  describe("swap order attestations", () => {
    const maximumUint64 = 18_446_744_073_709_551_615n,
      termsId = Uint8Array.of(0, 128, 255),
      approval = SwapOrderApproval.create({ orderId: maximumUint64, termsId }),
      update = SwapOrderUpdate.create({ orderId: maximumUint64, termsId, revision: 2n, minReturnDelta: maximumUint64, minNativeDelta: 1n }),
      conversion = AutoConvertLIQ.create({ termsId, revision: 2n, minNative: maximumUint64 })

    it("decodes wire fields five and six as independent threshold reductions", () => {
      const data = Uint8Array.of(0x28, 0x07, 0x30, 0x03)
      expect(decodeAttestation({ type: AttestationType.SWAP_ORDER_UPDATE, dataSize: data.length, data })).toMatchObject({
        kind: AttestationDecodeKind.decoded,
        value: { minReturnDelta: 7n, minNativeDelta: 3n, cancelled: false }
      })
    })

    it.each([
      [AttestationType.SWAP_ORDER_APPROVAL, SwapOrderApproval, approval, SwapOrderApproval.toBinary(approval)],
      [AttestationType.SWAP_ORDER_UPDATE, SwapOrderUpdate, update, SwapOrderUpdate.toBinary(update)],
      [AttestationType.AUTO_CONVERT_LIQ, AutoConvertLIQ, conversion, AutoConvertLIQ.toBinary(conversion)]
    ] as const)("should preserve bytes and uint64 values when decoding type %s", (type, message, value, data) => {
      expect(decodeAttestation({ type, dataSize: data.length, data })).toEqual({
        kind: AttestationDecodeKind.decoded,
        typeName: message.typeName,
        value
      })
    })

    it.each([
      AttestationType.SWAP_ORDER_APPROVAL,
      AttestationType.SWAP_ORDER_UPDATE,
      AttestationType.AUTO_CONVERT_LIQ
    ])("should retain the raw entry when type %s has truncated data", type => {
      const data = Uint8Array.of(0x80),
        entry = { type, dataSize: data.length, data }
      expect(decodeAttestation(entry)).toMatchObject({
        kind: AttestationDecodeKind.raw,
        reason: expect.stringMatching(/^decode failed/),
        entry
      })
    })
  })

  it("returns a `decoded` discriminator when the type has a decoder", () => {
    const bytes = encodeBatchOperatorGroups(),
      entry: AttestationEntry = {
        type: AttestationType.BATCH_OPERATOR_GROUPS,
        dataSize: bytes.length,
        data: bytes
      }
    const result = decodeAttestation(entry)
    expect(result.kind).toBe(AttestationDecodeKind.decoded)
    if (result.kind !== AttestationDecodeKind.decoded) return
    expect(result.typeName).toBe(BatchOperatorGroups.typeName)
  })

  it("accepts base64-encoded `data` from the Redux-serialized envelope", () => {
    const bytes = encodeBatchOperatorGroups(),
      entry = {
        type: AttestationType.BATCH_OPERATOR_GROUPS,
        dataSize: bytes.length,
        data: Buffer.from(bytes).toString("base64")
      }
    const result = decodeAttestation(entry)
    expect(result.kind).toBe(AttestationDecodeKind.decoded)
  })

  it("falls back to `raw` when no decoder is registered for the type", () => {
    const entry: AttestationEntry = {
      type: AttestationType.UNSPECIFIED,
      dataSize: 0,
      data: new Uint8Array()
    }
    const result = decodeAttestation(entry)
    expect(result.kind).toBe(AttestationDecodeKind.raw)
    if (result.kind !== AttestationDecodeKind.raw) return
    expect(result.reason).toMatch(/no decoder/)
  })

  it.each([
    60950, 60958, 3001, 3002, 3004, 43520, 60928, 60932, 60934, 60945, 60951,
    60952, 60955, 60962
  ])(
    "renders removed wire type %s as raw without blocking active decoding",
    type => {
      const entry: AttestationEntry = {
        type: type as AttestationType,
        dataSize: 1,
        data: new Uint8Array([0x0a])
      }
      expect(decodeAttestation(entry)).toEqual({
        kind: AttestationDecodeKind.raw,
        reason: `no decoder registered for AttestationType=${type}`,
        entry
      })
      const bytes = encodeBatchOperatorGroups()
      expect(
        decodeAttestation({
          type: AttestationType.BATCH_OPERATOR_GROUPS,
          dataSize: bytes.length,
          data: bytes
        }).kind
      ).toBe(AttestationDecodeKind.decoded)
    }
  )

  it("falls back to `raw` when decode throws on bogus bytes", () => {
    const entry: AttestationEntry = {
      type: AttestationType.BATCH_OPERATOR_GROUPS,
      dataSize: 4,
      data: new Uint8Array([0xff, 0xff, 0xff, 0xff])
    }
    const result = decodeAttestation(entry)
    expect(result.kind).toBe(AttestationDecodeKind.raw)
    if (result.kind !== AttestationDecodeKind.raw) return
    expect(result.reason).toMatch(/decode failed/)
  })

  it("recovers bytes from the legacy { type: 'Buffer', data: number[] } shape", () => {
    // What older Buffer-toJSON-leaked code paths leave in Redux. The decoder
    // should still produce a typed message rather than fall to `raw`.
    const bytes = encodeBatchOperatorGroups(),
      bufferShape = {
        type: "Buffer",
        data: Array.from(bytes)
      },
      entry = {
        type: AttestationType.BATCH_OPERATOR_GROUPS,
        dataSize: bytes.length,
        data: bufferShape
      }
    const result = decodeAttestation(entry)
    expect(result.kind).toBe(AttestationDecodeKind.decoded)
  })
})

describe("attestationBytes", () => {
  it("returns bytes as they are, decodes base64 and rebuilds Buffer JSON", () => {
    const bytes = new Uint8Array([1, 2, 3])
    expect(attestationBytes(bytes)).toBe(bytes)
    expect(attestationBytes("AQID")).toEqual(bytes)
    expect(attestationBytes({ type: "Buffer", data: [1, 2, 3] })).toEqual(bytes)
  })

  it("returns undefined for any other shape", () => {
    expect(attestationBytes(42)).toBeUndefined()
    expect(attestationBytes({ type: "Buffer", data: "nope" })).toBeUndefined()
  })
})

describe("decodeAttestation of a syndication", () => {
  it("decodes a SYNDICATE_LIQ payload", () => {
    const value = SyndicateLIQ.create({ chainCode: 7n, sequence: 3n, totalSyndicated: 1_000n }),
      bytes = SyndicateLIQ.toBinary(value),
      result = decodeAttestation({ type: AttestationType.SYNDICATE_LIQ, dataSize: bytes.length, data: bytes })
    expect(result).toEqual({ kind: AttestationDecodeKind.decoded, typeName: SyndicateLIQ.typeName, value })
  })
})

describe("decodeAttestation of a tracked node commitment", () => {
  const commitId = new Uint8Array(32).fill(7)

  it("decodes a NODE_OWNER_REG_V2 claim with its commitment id", () => {
    const value = NodeOwnerRegistration.create({ tier: 3, tokenId: 3n, tokenAmount: 1n, commitId }),
      bytes = NodeOwnerRegistration.toBinary(value)
    expect(
      decodeAttestation({ type: AttestationType.NODE_OWNER_REG_V2, dataSize: bytes.length, data: bytes })
    ).toEqual({ kind: AttestationDecodeKind.decoded, typeName: NodeOwnerRegistration.typeName, value })
  })

  it("decodes the depot's NODE_OWNER_RESULT refusal", () => {
    const value = NodeOwnerResult.create({
        commitId,
        accepted: false,
        reason: NodeOwnerRejectReason.ACCOUNT_EXISTS
      }),
      bytes = NodeOwnerResult.toBinary(value)
    expect(
      decodeAttestation({ type: AttestationType.NODE_OWNER_RESULT, dataSize: bytes.length, data: bytes })
    ).toEqual({ kind: AttestationDecodeKind.decoded, typeName: NodeOwnerResult.typeName, value })
  })
})

describe("jsonSafe", () => {
  it("stringifies BigInt fields", () => {
    expect(jsonSafe({ x: BigInt(42) })).toEqual({ x: "42" })
  })

  it("base64-encodes Uint8Array fields", () => {
    expect(jsonSafe({ x: new Uint8Array([0xde, 0xad, 0xbe, 0xef]) })).toEqual({
      x: "3q2+7w=="
    })
  })

  it("base64-encodes Buffer fields (Buffer.toJSON would otherwise mask them)", () => {
    // Buffer extends Uint8Array; Buffer.prototype.toJSON used to win over
    // the JSON.stringify replacer. The recursive walk catches it directly.
    expect(jsonSafe({ x: Buffer.from([0xde, 0xad, 0xbe, 0xef]) })).toEqual({
      x: "3q2+7w=="
    })
  })

  it("recurses through nested arrays + objects", () => {
    expect(
      jsonSafe({
        outer: {
          list: [Buffer.from([0x01, 0x02]), { nested: BigInt(99) }]
        }
      })
    ).toEqual({
      outer: {
        list: ["AQI=", { nested: "99" }]
      }
    })
  })

  it("passes plain JSON values through unchanged", () => {
    expect(jsonSafe({ a: 1, b: "hi", c: [true, null] })).toEqual({
      a: 1,
      b: "hi",
      c: [true, null]
    })
  })
})
