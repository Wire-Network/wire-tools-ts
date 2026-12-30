import {
  OutpostChainCodename,
  type MockLiqPoolSeedConfig
} from "@wireio/cluster-tool-shared"

/** Reversed chain order and four distinct values exercise chain lookup and accounting. */
export const MockLiqPoolSeedFixture = {
  version: 1,
  pools: [
    {
      chainCode: OutpostChainCodename.SOLANA,
      initialChainAmount: "75000000001",
      initialWireAmount: "11000000002"
    },
    {
      chainCode: OutpostChainCodename.ETHEREUM,
      initialChainAmount: "3000000003",
      initialWireAmount: "13000000004"
    }
  ]
} satisfies MockLiqPoolSeedConfig
