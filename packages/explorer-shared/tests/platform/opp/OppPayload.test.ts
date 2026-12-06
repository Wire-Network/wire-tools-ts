import { OppPayload, OppPayloadRule } from "@wireio/explorer-shared"

const Payload: OppPayload = {
  rule: OppPayloadRule.SolanaEpochIn,
  arguments: [
    { name: "epoch_index", type: "u32", value: 2 },
    { name: "chunk_data", type: "bytes", value: "0x0a00" }
  ]
}

describe("OppPayload", () => {
  it("reads a sibling argument by name", () => {
    expect(OppPayload.argument(Payload, "epoch_index")).toBe(2)
    expect(OppPayload.argument(Payload, "total_bytes")).toBeUndefined()
  })

  it("reads the argument its rule names", () => {
    expect(OppPayload.value(Payload)).toBe("0x0a00")
  })
})
