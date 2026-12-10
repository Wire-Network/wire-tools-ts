import {
  CallKind,
  OppEnricher,
  OppPayloadKind,
  OppPayloadPassage,
  OppPayloadRule,
  OppValue,
  TransactionStatus,
  type DecodedArgument,
  type DecodedCall,
  type DecodedTransaction
} from "@wireio/explorer-shared"
import { OutpostChainCodename } from "@wireio/cluster-tool-shared"
import { AttestationType, ChainKind, Envelope, Message, SyndicateLIQ } from "@wireio/opp-typescript-models"
import { SlugName } from "@wireio/sdk-core"

import { createEnvelope, createMessage, createSyndication, toHex } from "./oppFixtures.js"

/** A call to `fn` with `args`, and optionally events and child calls. */
function createCall(fn: string, args: DecodedArgument[], fields: Partial<DecodedCall> = {}): DecodedCall {
  return {
    kind: CallKind.call,
    to: { address: "0x01" },
    function: fn,
    arguments: args,
    accounts: [],
    result: [],
    events: [],
    calls: [],
    details: [],
    ...fields
  }
}

/** A transaction on `chain` made of `calls`. */
function createTransaction(chain: ChainKind, calls: DecodedCall[]): DecodedTransaction {
  return {
    chain,
    id: "0xabc",
    block: 1,
    time: new Date(0),
    status: TransactionStatus.success,
    sender: { address: "0x02" },
    calls,
    balanceChanges: [],
    details: []
  }
}

/** A `bytes` argument. */
function bytesArgument(name: string, value: string): DecodedArgument {
  return { name, type: "bytes", value }
}

const EnvelopeHex = toHex(Envelope.toBinary(createEnvelope())),
  EnvelopeBytes = Envelope.toBinary(createEnvelope()),
  SyndicationHex = toHex(SyndicateLIQ.toBinary(createSyndication()))

describe("OppEnricher", () => {
  it("decodes an Ethereum epochIn envelope and leaves the other arguments alone", () => {
    const epochIndex = { name: "epochIndex", type: "uint32", value: 2n },
      [call] = OppEnricher.enrich(
        createTransaction(ChainKind.EVM, [createCall("epochIn", [epochIndex, bytesArgument("envelopeData", EnvelopeHex)])])
      ).calls
    expect(call.arguments[0]).toBe(epochIndex)
    expect(call.arguments[1].enrichment).toEqual(OppValue.envelope(EnvelopeBytes))
  })

  it("decodes payloads in events and in nested calls", () => {
    const nested = createCall("outer", [], {
        calls: [createCall("addAttestation", [{ name: "attestationType", type: "uint16", value: 60_963n }, bytesArgument("data", SyndicationHex)])],
        events: [{ emitter: { address: "0x01" }, name: "OPPEnvelope", arguments: [bytesArgument("data", EnvelopeHex)] }]
      }),
      [call] = OppEnricher.enrich(createTransaction(ChainKind.EVM, [nested])).calls
    expect(call.events[0].arguments[0].enrichment?.kind).toBe(OppValue.EnvelopeKind)
    expect(call.calls[0].arguments[1].enrichment).toEqual(
      OppValue.attestation(AttestationType.SYNDICATE_LIQ, SyndicateLIQ.toBinary(createSyndication()))
    )
  })

  it("decodes message events and outbound message lists", () => {
    const messageHex = toHex(Message.toBinary(createMessage())),
      [call] = OppEnricher.enrich(
        createTransaction(ChainKind.EVM, [
          createCall("publishOutboundEnvelope", [{ name: "messages", type: "bytes[]", value: [messageHex, messageHex] }], {
            events: [{ emitter: { address: "0x01" }, name: "OutboundMessage", arguments: [bytesArgument("message", messageHex)] }]
          })
        ])
      ).calls
    expect(call.arguments[0].enrichment?.kind).toBe(OppValue.MessagesKind)
    expect(call.events[0].arguments[0].enrichment?.kind).toBe(OppValue.MessageKind)
  })

  it("decodes a Solana epoch_in chunk only when it holds the whole envelope", () => {
    const chunk = (data: string, totalBytes: number) =>
        createCall("epoch_in", [{ name: "total_bytes", type: "u32", value: totalBytes }, bytesArgument("chunk_data", data)]),
      [whole, part, empty] = OppEnricher.enrich(
        createTransaction(ChainKind.SVM, [
          chunk(EnvelopeHex, EnvelopeBytes.length),
          chunk(EnvelopeHex, EnvelopeBytes.length + 10),
          chunk("0x", EnvelopeBytes.length)
        ])
      ).calls
    expect(whole.arguments[1].enrichment?.kind).toBe(OppValue.EnvelopeKind)
    expect(part.arguments[1].enrichment).toBeUndefined()
    expect(empty.arguments[1].enrichment).toBeUndefined()
  })

  it("decodes WIRE deliveries and queued attestations named by their ABI spelling", () => {
    const [deliver, queueout] = OppEnricher.enrich(
      createTransaction(ChainKind.WIRE, [
        createCall("sysio.msgch::deliver", [bytesArgument("data", EnvelopeHex)]),
        createCall("sysio.msgch::queueout", [
          { name: "attest_type", type: "AttestationType", value: "ATTESTATION_TYPE_SYNDICATE_LIQ" },
          bytesArgument("data", SyndicationHex.slice(2))
        ])
      ])
    ).calls
    expect(deliver.arguments[0].enrichment?.kind).toBe(OppValue.EnvelopeKind)
    expect(queueout.arguments[1].enrichment?.kind).toBe(OppValue.AttestationKind)
  })

  it("leaves a payload that does not decode without an enrichment", () => {
    const [call] = OppEnricher.enrich(
      createTransaction(ChainKind.EVM, [createCall("epochIn", [bytesArgument("envelopeData", "not hex")])])
    ).calls
    expect(call.arguments[0].enrichment).toBeUndefined()
  })

  it("returns a transaction of a chain without rules unchanged", () => {
    const transaction = createTransaction(ChainKind.UNKNOWN, [createCall("epochIn", [bytesArgument("envelopeData", EnvelopeHex)])])
    expect(OppEnricher.enrich(transaction)).toBe(transaction)
  })

  it("takes its rules as a parameter", () => {
    const rules = [{ chain: ChainKind.EVM, member: "custom", argument: "blob", kind: OppPayloadKind.envelope, passage: OppPayloadPassage.arrived }],
      [call] = OppEnricher.enrich(createTransaction(ChainKind.EVM, [createCall("custom", [bytesArgument("blob", EnvelopeHex)])]), rules).calls
    expect(call.arguments[0].enrichment?.kind).toBe(OppValue.EnvelopeKind)
  })

  describe("payloads", () => {
    it("finds every payload in call-tree order with its member's arguments", () => {
      const epochIndex = { name: "epochIndex", type: "uint32", value: 2n },
        envelopeData = bytesArgument("envelopeData", EnvelopeHex),
        attestation = [{ name: "attestationType", type: "uint16", value: 60_963n }, bytesArgument("data", SyndicationHex)],
        event = { emitter: { address: "0x01" }, name: "OPPEnvelope", arguments: [bytesArgument("data", EnvelopeHex)] },
        transaction = createTransaction(ChainKind.EVM, [
          createCall("epochIn", [epochIndex, envelopeData], {
            events: [event],
            calls: [createCall("addAttestation", attestation)]
          }),
          createCall("unrelated", [bytesArgument("data", EnvelopeHex)])
        ]),
        payloads = OppEnricher.payloads(transaction)
      expect(payloads.map(({ rule }) => rule.member)).toEqual(["epochIn", "OPPEnvelope", "addAttestation"])
      expect(payloads[0].arguments).toEqual([epochIndex, envelopeData])
      expect(payloads[1].arguments).toBe(event.arguments)
      expect(payloads[2].rule.kind).toBe(OppPayloadKind.attestation)
    })

    it("only applies the transaction's chain's rules, and the rules it is given", () => {
      const deliver = createCall("sysio.msgch::deliver", [bytesArgument("data", EnvelopeHex)])
      expect(OppEnricher.payloads(createTransaction(ChainKind.EVM, [deliver]))).toEqual([])
      expect(OppEnricher.payloads(createTransaction(ChainKind.WIRE, [deliver]), [OppPayloadRule.EthereumEpochIn])).toEqual([])
      expect(OppEnricher.payloads(createTransaction(ChainKind.WIRE, [deliver]), [OppPayloadRule.WireDeliver])).toHaveLength(1)
    })

    it("skips a reverted call with everything inside it, and a failed transaction, but still decodes them for display", () => {
      const envelopeData = bytesArgument("envelopeData", EnvelopeHex),
        error = { name: "OPP_LateDelivery", arguments: [] as DecodedArgument[] },
        caught = createCall("try", [], { error, calls: [createCall("epochIn", [envelopeData])] }),
        transaction = createTransaction(ChainKind.EVM, [createCall("multicall", [], { calls: [caught] })]),
        failed = { ...createTransaction(ChainKind.EVM, [createCall("epochIn", [envelopeData])]), status: TransactionStatus.failed }
      expect(OppEnricher.payloads(transaction)).toEqual([])
      expect(OppEnricher.payloads(failed)).toEqual([])
      expect(OppEnricher.enrich(failed).calls[0].arguments[0].enrichment?.kind).toBe(OppValue.EnvelopeKind)
    })

    it("skips a member that lacks the rule's argument", () => {
      expect(OppEnricher.payloads(createTransaction(ChainKind.EVM, [createCall("epochIn", [])]))).toEqual([])
    })
  })

  describe("bytesOf", () => {
    it("reads hex with and without the 0x prefix", () => {
      expect(Array.from(OppEnricher.bytesOf("0x0aff"))).toEqual([0x0a, 0xff])
      expect(Array.from(OppEnricher.bytesOf("0AFF"))).toEqual([0x0a, 0xff])
    })

    it("throws for anything else", () => {
      expect(() => OppEnricher.bytesOf("0xabc")).toThrow("not a hex byte string")
      expect(() => OppEnricher.bytesOf(5n)).toThrow("not a hex byte string")
    })
  })

  describe("outpostChainOf", () => {
    it("reads an outpost chain's packed code, as a number or as decimal text", () => {
      const ethereum = SlugName.from(OutpostChainCodename.ETHEREUM),
        solana = SlugName.from(OutpostChainCodename.SOLANA)
      expect(OppEnricher.outpostChainOf(ethereum)).toBe(ChainKind.EVM)
      expect(OppEnricher.outpostChainOf(BigInt(ethereum))).toBe(ChainKind.EVM)
      expect(OppEnricher.outpostChainOf(String(solana))).toBe(ChainKind.SVM)
    })

    it("knows no chain for any other value", () => {
      expect(OppEnricher.outpostChainOf(SlugName.from("OTHER"))).toBeUndefined()
      expect(OppEnricher.outpostChainOf(OutpostChainCodename.ETHEREUM)).toBeUndefined()
      expect(OppEnricher.outpostChainOf(undefined)).toBeUndefined()
    })
  })

  describe("attestationTypeOf", () => {
    it("reads numbers, decimal text and ABI spellings", () => {
      expect(OppEnricher.attestationTypeOf(60_963)).toBe(AttestationType.SYNDICATE_LIQ)
      expect(OppEnricher.attestationTypeOf(60_963n)).toBe(AttestationType.SYNDICATE_LIQ)
      expect(OppEnricher.attestationTypeOf("60963")).toBe(AttestationType.SYNDICATE_LIQ)
      expect(OppEnricher.attestationTypeOf("ATTESTATION_TYPE_OPERATORS")).toBe(AttestationType.OPERATORS)
    })

    it("throws for a value that names no attestation type", () => {
      expect(() => OppEnricher.attestationTypeOf("NOT_A_TYPE")).toThrow("not an attestation type")
      expect(() => OppEnricher.attestationTypeOf(12_345)).toThrow("not an attestation type")
      expect(() => OppEnricher.attestationTypeOf(true)).toThrow("not an attestation type")
    })
  })
})
