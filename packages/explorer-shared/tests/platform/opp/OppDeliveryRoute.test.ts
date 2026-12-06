import { EthereumOutpostBootstrapper, SolanaOutpostProgramTool } from "@wireio/cluster-tool"
import { OppDeliveryRoutes, OppPayloadKind, OppPayloadRule, OppPayloadRules } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { SysioContracts } from "@wireio/sdk-core"

/** The route to a chain. */
function routeTo(chain: ChainKind) {
  return OppDeliveryRoutes.find(route => route.chain === chain)
}

describe("OppDeliveryRoutes", () => {
  it("routes each chain's envelope to its receiving contract once", () => {
    expect(OppDeliveryRoutes.map(({ chain }) => chain)).toEqual([ChainKind.EVM, ChainKind.SVM, ChainKind.WIRE])
    expect(routeTo(ChainKind.EVM).contract).toBe(EthereumOutpostBootstrapper.OppInboundContractName)
    expect(routeTo(ChainKind.SVM).contract).toBe(SolanaOutpostProgramTool.ProgramName)
    expect(routeTo(ChainKind.WIRE).contract).toBe(
      SysioContracts.SysioContractAccount[SysioContracts.SysioContractName.msgch]
    )
  })

  it("delivers through a payload rule of the same chain that every payload scan uses", () => {
    OppDeliveryRoutes.forEach(({ chain, rule }) => {
      expect(rule.chain).toBe(chain)
      expect(OppPayloadRules).toContain(rule)
    })
    expect(routeTo(ChainKind.EVM).rule).toBe(OppPayloadRule.EthereumEpochIn)
    expect(routeTo(ChainKind.WIRE).rule).toBe(OppPayloadRule.WireDeliver)
  })

  it("places Solana's chunks and names its separate dispatch", () => {
    const solana = routeTo(ChainKind.SVM)
    expect(solana.rule.kind).toBe(OppPayloadKind.envelopeChunk)
    expect(solana.chunking).toEqual({ epochArgument: "epoch_index", indexArgument: "chunk_index", countArgument: "total_chunks" })
    expect(solana.dispatch).toEqual({ member: "dispatch_attestations", epochArgument: "epoch_index" })
    expect(routeTo(ChainKind.EVM).chunking).toBeUndefined()
    expect(routeTo(ChainKind.WIRE).dispatch).toBeUndefined()
  })
})
