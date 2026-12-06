import { OppPayloadKind, OppPayloadRule, OppPayloadRules } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { uniqBy } from "lodash"

describe("OppPayloadRules", () => {
  it("names each chain's payload arguments once", () => {
    expect(uniqBy(OppPayloadRules, ({ chain, member, argument }) => `${chain}/${member}/${argument}`)).toHaveLength(OppPayloadRules.length)
    expect(new Set(OppPayloadRules.map(({ chain }) => chain))).toEqual(new Set([ChainKind.EVM, ChainKind.SVM, ChainKind.WIRE]))
  })

  it("names the type argument of every attestation and the length argument of every chunk", () => {
    OppPayloadRules.filter(({ kind }) => kind === OppPayloadKind.attestation).forEach(rule => expect(rule.typeArgument).toBeTruthy())
    OppPayloadRules.filter(({ kind }) => kind === OppPayloadKind.envelopeChunk).forEach(rule =>
      expect(rule.totalBytesArgument).toBeTruthy()
    )
  })

  it("covers the envelope entry points of every chain", () => {
    expect(OppPayloadRules.map(({ member }) => member)).toEqual(
      expect.arrayContaining(["epochIn", "OPPEnvelope", "epoch_in", "sysio.msgch::deliver", "sysio.msgch::queueout"])
    )
  })

  it("lists each chain's named delivery rule", () => {
    expect(OppPayloadRules).toEqual(
      expect.arrayContaining([OppPayloadRule.EthereumEpochIn, OppPayloadRule.SolanaEpochIn, OppPayloadRule.WireDeliver])
    )
    expect([OppPayloadRule.EthereumEpochIn, OppPayloadRule.SolanaEpochIn, OppPayloadRule.WireDeliver].map(({ chain }) => chain)).toEqual([
      ChainKind.EVM,
      ChainKind.SVM,
      ChainKind.WIRE
    ])
  })

  it("identifies payload kinds by their own names", () => {
    Object.entries(OppPayloadKind).forEach(([key, value]) => expect(value).toBe(key))
  })
})
