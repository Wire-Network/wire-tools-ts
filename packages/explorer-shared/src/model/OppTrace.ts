import type { ChainKind } from "@wireio/opp-typescript-models"

import type { DecodedTransaction } from "./DecodedTransaction.js"

/** An OPP envelope one hop of a trace follows. */
export interface OppEnvelopeSummary {
  /** Its storage checksum: the leading hex digits of the sha256 of its bytes. */
  checksum: string
  /** Its epoch index. */
  epochIndex: number
  /** The chain it left. */
  from: ChainKind
  /** The chain it was sent to. */
  to: ChainKind
  /** Its epoch timestamp. */
  time: Date
  /** Its attestations' types, by name, in envelope order. */
  attestations: string[]
  /** The batch operators the cluster's OPP store recorded with it. */
  batchOperators: string[]
  /** Whether the cluster's OPP store holds it. */
  stored: boolean
}

/** One hop of a trace: an envelope and the transactions that carried it across. */
export interface OppHop {
  /** How many hops from the starting transaction (1 for the first). */
  depth: number
  /** The envelope. */
  envelope: OppEnvelopeSummary
  /** The destination chain's transactions that delivered it, by time. */
  deliveries: DecodedTransaction[]
  /** The destination chain's separate transactions that dispatched it after consensus, by time. */
  dispatches: DecodedTransaction[]
}

/** An OPP payload a trace could not follow to an envelope. */
export interface OppUnresolvedPayload {
  /** The hop it was found at (1: the starting transaction). */
  depth: number
  /** The transaction carrying it. */
  transaction: string
  /** The member carrying it. */
  member: string
  /** What it is: an attestation type's name, or the payload's kind. */
  payload: string
  /** Why it was not followed. */
  reason: string
}

/**
 * A transaction followed through OPP: the transaction itself, then each hop —
 * an envelope that carried its data (or the data of the hop before) to
 * another chain, with the transactions that delivered and dispatched it there.
 */
export interface OppTrace {
  /** The starting transaction. */
  origin: DecodedTransaction
  /** The hops, by depth, then by envelope time. */
  hops: OppHop[]
  /** Payloads that could not be followed, with the reason. */
  unresolved: OppUnresolvedPayload[]
}
