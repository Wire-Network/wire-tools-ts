import { createHash } from "node:crypto"

import {
  EnvelopeChecksumHexChars,
  envelopeStorageChecksum,
  envelopeStorageKey,
  parseEnvelopeStorageKey,
  resolveEndpointsType
} from "@wireio/debugging-shared"
import { DebugOutpostEndpointsType } from "@wireio/opp-typescript-models"

describe("envelopeStorageChecksum", () => {
  it("keeps the leading hex digits of the bytes' sha256", () => {
    const bytes = new Uint8Array([10, 0, 18, 12]),
      sha256 = createHash("sha256").update(bytes).digest("hex")
    expect(EnvelopeChecksumHexChars).toBe(16)
    expect(envelopeStorageChecksum(bytes)).toBe(sha256.substring(0, EnvelopeChecksumHexChars))
    expect(envelopeStorageChecksum(bytes)).toMatch(/^[0-9a-f]{16}$/)
  })

  it("differs for different envelopes, including the empty one", () => {
    expect(envelopeStorageChecksum(new Uint8Array([1]))).not.toBe(envelopeStorageChecksum(new Uint8Array([2])))
    expect(envelopeStorageChecksum(new Uint8Array())).toBe("e3b0c44298fc1c14")
  })
})

describe("envelopeStorageKey", () => {
  it("pads the epoch and names the endpoints variant", () => {
    expect(envelopeStorageKey(42, DebugOutpostEndpointsType.OUTPOST_ETHEREUM_DEPOT, "abc123def4567890")).toBe(
      "00000042-OUTPOST_ETHEREUM_DEPOT-abc123def4567890"
    )
  })

  it("is read back by parseEnvelopeStorageKey, including epochs wider than the pad", () => {
    const key = envelopeStorageKey(123_456_789, DebugOutpostEndpointsType.DEPOT_OUTPOST_SOLANA, "0011223344556677")
    expect(parseEnvelopeStorageKey(key)).toEqual({
      key,
      epochIndex: 123_456_789,
      endpointsKey: "DEPOT_OUTPOST_SOLANA",
      checksum: "0011223344556677"
    })
  })
})

describe("parseEnvelopeStorageKey", () => {
  it("decomposes a well-formed key", () => {
    const parsed = parseEnvelopeStorageKey(
      "00000042-OUTPOST_ETHEREUM_DEPOT-abc123def4567890"
    )
    expect(parsed).toEqual({
      key: "00000042-OUTPOST_ETHEREUM_DEPOT-abc123def4567890",
      epochIndex: 42,
      endpointsKey: "OUTPOST_ETHEREUM_DEPOT",
      checksum: "abc123def4567890"
    })
  })

  it("returns null when there's no first dash", () => {
    expect(parseEnvelopeStorageKey("garbage")).toBeNull()
  })

  it("returns null when the second dash is missing", () => {
    expect(parseEnvelopeStorageKey("00000042-OUTPOST")).toBeNull()
  })

  it("returns null when the epoch prefix is non-numeric", () => {
    expect(
      parseEnvelopeStorageKey("epoch-OUTPOST_ETHEREUM_DEPOT-checksum")
    ).toBeNull()
  })
})

describe("resolveEndpointsType", () => {
  it("returns the matching enum variant", () => {
    expect(resolveEndpointsType("OUTPOST_ETHEREUM_DEPOT")).toBe(
      DebugOutpostEndpointsType.OUTPOST_ETHEREUM_DEPOT
    )
  })

  it("falls back to UNKNOWN for an unrecognized name", () => {
    expect(resolveEndpointsType("ZZZ_NEVER_HEARD_OF_IT")).toBe(
      DebugOutpostEndpointsType.UNKNOWN
    )
  })
})
