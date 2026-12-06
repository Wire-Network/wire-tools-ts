import { oppDebuggingPath, readEnvelopeRecordsFromDir, type DebugOPPEnvelopeRecord } from "@wireio/debugging-shared"
import {
  AttestationType,
  ChainKind,
  DebugOutpostEndpointsType,
  type AttestationEntry,
  type Envelope
} from "@wireio/opp-typescript-models"
import { getLogger } from "@wireio/shared"
import { identity } from "lodash"
import { match, P } from "ts-pattern"

const log = getLogger(__filename)

/** One attestation of a stored envelope, its bytes as base64 (how the store's records carry them). */
export interface OppStoredAttestation {
  /** Its type. */
  type: AttestationType
  /** Its payload, base64. */
  data: string
}

/** One envelope of a cluster's OPP debugging store. */
export interface OppStoredEnvelope {
  /** The storage checksum (`envelopeStorageChecksum` of its bytes). */
  checksum: string
  /** The epoch it was filed under. */
  epochIndex: number
  /** The chain it left. */
  from: ChainKind
  /** The chain it was sent to. */
  to: ChainKind
  /** Its epoch timestamp. */
  time: Date
  /** The batch operators the store recorded with it. */
  batchOperators: string[]
  /** Its attestations, in envelope order. */
  attestations: OppStoredAttestation[]
}

/**
 * The OPP envelopes a cluster's batch operators recorded in its debugging
 * store (`<cluster>/data/opp-debugging/`): the canonical record of what crossed
 * each chain boundary, keyed by the sha256 of the bytes.
 */
export class OppEnvelopeStore {
  /**
   * @param envelopes - The stored envelopes.
   */
  constructor(readonly envelopes: OppStoredEnvelope[]) {}

  /**
   * Read every envelope in a store directory. A missing directory is an empty store.
   * @param storePath - The store directory.
   * @returns The store.
   */
  static async load(storePath: string): Promise<OppEnvelopeStore> {
    const records = await readEnvelopeRecordsFromDir(storePath)
    log.debug(`[explorer] ${records.length} epoch(s) of OPP envelopes in ${storePath}`)
    return new OppEnvelopeStore(
      records.flatMap(({ epoch, envelopes }) => envelopes.map(record => OppEnvelopeStore.toStoredEnvelope(epoch, record)))
    )
  }

  /**
   * The envelope stored under a checksum.
   * @param checksum - The storage checksum.
   * @returns The envelope; `undefined` when the store does not hold it.
   */
  find(checksum: string): OppStoredEnvelope {
    return this.envelopes.find(envelope => envelope.checksum === checksum)
  }

  /**
   * The envelopes that carried an attestation.
   * @param type - The attestation's type.
   * @param data - Its payload bytes.
   * @returns Every stored envelope with an attestation of that type and those bytes, in epoch order.
   */
  containing(type: AttestationType, data: Uint8Array): OppStoredEnvelope[] {
    const encoded = Buffer.from(data).toString(OppEnvelopeStore.DataEncoding)
    return this.envelopes
      .filter(envelope => envelope.attestations.some(attestation => attestation.type === type && attestation.data === encoded))
      .sort((left, right) => left.epochIndex - right.epochIndex)
  }
}

export namespace OppEnvelopeStore {
  /** How a stored record carries bytes (`plainify`'s encoding). */
  export const DataEncoding = "base64"

  /**
   * A cluster's store directory.
   * @param clusterPath - The cluster directory.
   * @returns `<clusterPath>/data/opp-debugging`.
   */
  export function storePath(clusterPath: string): string {
    return oppDebuggingPath(clusterPath)
  }

  /**
   * The chains an endpoints variant runs between.
   * @param endpoints - The variant from the storage key.
   * @returns `[from, to]`; both `UNKNOWN` for an unknown variant.
   */
  export function chainsOf(endpoints: DebugOutpostEndpointsType): [ChainKind, ChainKind] {
    return match(endpoints)
      .with(DebugOutpostEndpointsType.OUTPOST_ETHEREUM_DEPOT, (): [ChainKind, ChainKind] => [ChainKind.EVM, ChainKind.WIRE])
      .with(DebugOutpostEndpointsType.DEPOT_OUTPOST_ETHEREUM, (): [ChainKind, ChainKind] => [ChainKind.WIRE, ChainKind.EVM])
      .with(DebugOutpostEndpointsType.OUTPOST_SOLANA_DEPOT, (): [ChainKind, ChainKind] => [ChainKind.SVM, ChainKind.WIRE])
      .with(DebugOutpostEndpointsType.DEPOT_OUTPOST_SOLANA, (): [ChainKind, ChainKind] => [ChainKind.WIRE, ChainKind.SVM])
      .otherwise((): [ChainKind, ChainKind] => [ChainKind.UNKNOWN, ChainKind.UNKNOWN])
  }

  /**
   * A stored record as an {@link OppStoredEnvelope}. The record is plain
   * (`plainify`): bytes are base64 and 64-bit integers decimal strings.
   * @param epoch - The epoch the record was filed under.
   * @param record - The record.
   * @returns The envelope.
   */
  export function toStoredEnvelope(epoch: number, record: DebugOPPEnvelopeRecord): OppStoredEnvelope {
    const [from, to] = chainsOf(record.endpointsType),
      { envelope, metadata } = record
    return {
      checksum: record.checksum,
      epochIndex: epoch,
      from,
      to,
      time: new Date(Number(envelope.epochTimestamp)),
      batchOperators: [...metadata.batchOpNames],
      attestations: attestationsOf(envelope).map(({ type, data }) => ({ type, data: encodedData(data) }))
    }
  }

  /**
   * Every attestation of an envelope, in message order.
   * @param envelope - A decoded (or plain) envelope.
   * @returns Its attestations.
   */
  export function attestationsOf(envelope: Envelope): AttestationEntry[] {
    return envelope.messages.flatMap(message => message.payload?.attestations ?? [])
  }

  /** An attestation's bytes as the store encodes them, whether still bytes or already plain. */
  function encodedData(data: Uint8Array | string): string {
    return match(data)
      .with(P.string, identity)
      .otherwise(bytes => Buffer.from(bytes).toString(DataEncoding))
  }
}
