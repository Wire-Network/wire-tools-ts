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

  it("checks frozen depth and cross-pool agreement without floating point", () => {
    const hubPricing = {
        observedAt: "2026-12-30T14:23:53Z",
        nativeUsd: { ETHEREUM: "1000", SOLANA: "50" },
        assumedNativePerLiq: "1"
      },
      pools = [
        {
          ...ethereum,
          initialChainAmount: "10000000000",
          initialWireAmount: "10000000000"
        },
        {
          ...solana,
          initialChainAmount: "200000000000",
          initialWireAmount: "10001000000"
        }
      ],
      seed = { ...document, hubPricing, pools }
    expect(codec.check(seed)).toBe(true)
    expect(
      codec.check({
        ...seed,
        pools: [pools[0], { ...pools[1], initialWireAmount: "10001000001" }]
      })
    ).toBe(false)
    expect(
      codec.check({
        ...seed,
        pools: [{ ...pools[0], initialChainAmount: "9999999999" }, pools[1]]
      })
    ).toBe(false)
    expect(
      codec.check({
        ...seed,
        pools: [{ ...pools[0], initialChainAmount: "x" }, pools[1]]
      })
    ).toBe(false)
    expect(
      codec.check({
        ...seed,
        hubPricing: { ...hubPricing, observedAt: "today" }
      })
    ).toBe(false)
    expect(
      codec.check({
        ...seed,
        hubPricing: { ...hubPricing, assumedNativePerLiq: "2" }
      })
    ).toBe(false)
    expect(
      codec.check({
        ...seed,
        hubPricing: { ...hubPricing, nativeUsd: { SOLANA: "50" } }
      })
    ).toBe(false)
    ;["0", "1e2", ".1", "1.0000000000000000001", 1].forEach(price => {
      expect(
        codec.check({
          ...seed,
          hubPricing: {
            ...hubPricing,
            nativeUsd: { ETHEREUM: price, SOLANA: "50" }
          }
        })
      ).toBe(false)
    })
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
