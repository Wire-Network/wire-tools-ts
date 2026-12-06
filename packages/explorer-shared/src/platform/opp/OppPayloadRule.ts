import { ChainKind } from "@wireio/opp-typescript-models"

/** What an OPP payload argument holds. */
export enum OppPayloadKind {
  /** A serialized `sysio.opp.Envelope`. */
  envelope = "envelope",
  /** One chunk of an envelope; decoded when it holds the whole envelope. */
  envelopeChunk = "envelopeChunk",
  /** One serialized `sysio.opp.Message`. */
  message = "message",
  /** A list of serialized `sysio.opp.Message`s. */
  messageList = "messageList",
  /** One attestation's payload; its type is in another argument. */
  attestation = "attestation"
}

/**
 * Where an OPP payload travels as an opaque byte argument: a function, event,
 * instruction or action of one chain, and the argument that carries it. The
 * member name is specific to OPP on each chain, so no contract address is
 * needed to recognise it.
 */
export interface OppPayloadRule {
  /** The chain. */
  chain: ChainKind
  /** The function, event or instruction name; on WIRE `account::action`. */
  member: string
  /** The argument holding the payload. */
  argument: string
  /** What the payload is. */
  kind: OppPayloadKind
  /** For {@link OppPayloadKind.attestation}: the argument holding its `AttestationType`. */
  typeArgument?: string
  /** For {@link OppPayloadKind.envelopeChunk}: the argument holding the whole envelope's length in bytes. */
  totalBytesArgument?: string
}

export namespace OppPayloadRule {
  /** Ethereum: a batch operator's inbound envelope delivery to `OPPInbound`. */
  export const EthereumEpochIn: OppPayloadRule = {
    chain: ChainKind.EVM,
    member: "epochIn",
    argument: "envelopeData",
    kind: OppPayloadKind.envelope
  }

  /** Solana: one chunk of a batch operator's inbound envelope delivery to `liqsol_core`. */
  export const SolanaEpochIn: OppPayloadRule = {
    chain: ChainKind.SVM,
    member: "epoch_in",
    argument: "chunk_data",
    kind: OppPayloadKind.envelopeChunk,
    totalBytesArgument: "total_bytes"
  }

  /** WIRE: a batch operator's envelope delivery to `sysio.msgch`. */
  export const WireDeliver: OppPayloadRule = {
    chain: ChainKind.WIRE,
    member: "sysio.msgch::deliver",
    argument: "data",
    kind: OppPayloadKind.envelope
  }
}

/**
 * Every OPP payload the platform's contracts carry. Ethereum: the outpost's
 * inbound envelope, outbound envelope and message events, and attestation
 * entry points. Solana: the chunked inbound envelope. WIRE: an operator's
 * envelope delivery to `sysio.msgch` and a queued outbound attestation.
 */
export const OppPayloadRules: readonly OppPayloadRule[] = [
  OppPayloadRule.EthereumEpochIn,
  { chain: ChainKind.EVM, member: "OPPEnvelope", argument: "data", kind: OppPayloadKind.envelope },
  { chain: ChainKind.EVM, member: "OutboundMessage", argument: "message", kind: OppPayloadKind.message },
  { chain: ChainKind.EVM, member: "publishOutboundEnvelope", argument: "messages", kind: OppPayloadKind.messageList },
  {
    chain: ChainKind.EVM,
    member: "addAttestation",
    argument: "data",
    kind: OppPayloadKind.attestation,
    typeArgument: "attestationType"
  },
  {
    chain: ChainKind.EVM,
    member: "handleInternalAttestation",
    argument: "data",
    kind: OppPayloadKind.attestation,
    typeArgument: "attestationType"
  },
  OppPayloadRule.SolanaEpochIn,
  OppPayloadRule.WireDeliver,
  {
    chain: ChainKind.WIRE,
    member: "sysio.msgch::queueout",
    argument: "data",
    kind: OppPayloadKind.attestation,
    typeArgument: "attest_type"
  }
]
