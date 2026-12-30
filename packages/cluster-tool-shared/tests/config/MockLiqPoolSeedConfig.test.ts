import {
  MockLiqPoolSeedConfigSchemaCodec as codec,
  OutpostChainCodename,
  PoolSeedLimit
} from "@wireio/cluster-tool-shared"

describe("local LIQ pool seed document", () => {
  const ethereum = {
      chainCode: OutpostChainCodename.ETHEREUM,
      initialChainAmount: "1",
      initialWireAmount: "999999999999999"
    },
    solana = { ...ethereum, chainCode: OutpostChainCodename.SOLANA },
    document = { version: 1, pools: [ethereum, solana] } as const

  it("preserves both admissible limits as integer strings", () => {
    expect(PoolSeedLimit).toBe(1_000_000_000_000_000n)
    expect(
      codec.deserialize(
        codec.serialize({ ...document, pools: [...document.pools] })
      )
    ).toEqual(document)
  })

  it.each([
    "0",
    "-1",
    "01",
    "1.0",
    "1e9",
    " 1",
    "",
    "1000000000000000",
    1,
    null
  ])("rejects invalid atoms %p on either leg", value => {
    expect(
      codec.check({
        ...document,
        pools: [{ ...ethereum, initialChainAmount: value }, solana]
      })
    ).toBe(false)
    expect(
      codec.check({
        ...document,
        pools: [ethereum, { ...solana, initialWireAmount: value }]
      })
    ).toBe(false)
  })

  it.each([
    { ...document, version: 2 },
    { ...document, pools: [ethereum] },
    { ...document, pools: [ethereum, ethereum] },
    { ...document, pools: [ethereum, solana, solana] },
    { ...document, pools: [ethereum, { ...solana, chainCode: "unknown" }] },
    { ...document, pools: [ethereum, { ...solana, fee: 30 }] }
  ])("refuses partial, ambiguous or unsupported documents", value => {
    expect(codec.check(value)).toBe(false)
  })
})
