import * as Fs from "node:fs"
import * as Path from "node:path"

import { EnvelopeRecordFile, envelopeStorageChecksum, envelopeStorageKey } from "@wireio/debugging-shared"
import {
  AttestationEntry,
  AttestationType,
  ChainKind,
  DebugEnvelopeMetadataRecord,
  DebugOutpostEndpointsType,
  Envelope,
  Message,
  SyndicateLIQ
} from "@wireio/opp-typescript-models"

/** The chain code the fixtures' syndication names. */
export const ChainCode = 23_373_300_651_341n
/** The fixture syndication's sequence number. */
export const Sequence = 7n
/** The fixture syndication's custody total. */
export const TotalSyndicated = 900n
/** The epoch the fixture envelope carries. */
export const EpochIndex = 2
/** The fixture envelope's epoch timestamp, in milliseconds. */
export const EpochTimestampMs = 1_764_870_000_000
/** The batch operator the fixture store records with each envelope. */
export const BatchOperator = "batchop1"

/** A syndication attestation's payload; `sequence` tells two apart. */
export function createSyndication(sequence = Sequence): SyndicateLIQ {
  return SyndicateLIQ.create({ chainCode: ChainCode, sequence, totalSyndicated: TotalSyndicated })
}

/** An attestation entry carrying {@link createSyndication}. */
export function createSyndicationEntry(sequence = Sequence): AttestationEntry {
  const data = SyndicateLIQ.toBinary(createSyndication(sequence))
  return AttestationEntry.create({ type: AttestationType.SYNDICATE_LIQ, dataSize: data.length, data })
}

/** A message carrying one syndication attestation. */
export function createMessage(sequence = Sequence): Message {
  return Message.create({ payload: { version: 1, attestations: [createSyndicationEntry(sequence)] } })
}

/**
 * An envelope from WIRE to an Ethereum outpost at {@link EpochTimestampMs}
 * carrying {@link createMessage}, with any field replaced.
 */
export function createEnvelope(fields: Partial<Envelope> = {}): Envelope {
  return Envelope.create({
    endpoints: { start: { kind: ChainKind.WIRE, id: 1 }, end: { kind: ChainKind.EVM, id: 31_337 } },
    epochIndex: EpochIndex,
    epochTimestamp: BigInt(EpochTimestampMs),
    previousEnvelopeHash: new Uint8Array([0xab, 0xcd]),
    messages: [createMessage()],
    ...fields
  })
}

/**
 * File an envelope in a store directory the way the debugging server does:
 * its bytes and its metadata record under its storage key.
 *
 * @param storePath - The store directory (created when missing).
 * @param envelope - The envelope.
 * @param endpointsType - The chains it runs between.
 * @param batchOpNames - The batch operators recorded with it.
 * @returns Its storage checksum.
 */
export function writeStoredEnvelope(
  storePath: string,
  envelope: Envelope,
  endpointsType: DebugOutpostEndpointsType,
  batchOpNames: string[] = [BatchOperator]
): string {
  const bytes = Envelope.toBinary(envelope),
    checksum = envelopeStorageChecksum(bytes),
    key = envelopeStorageKey(envelope.epochIndex, endpointsType, checksum)
  Fs.mkdirSync(storePath, { recursive: true })
  Fs.writeFileSync(Path.join(storePath, key + EnvelopeRecordFile.DataExt), bytes)
  Fs.writeFileSync(
    Path.join(storePath, key + EnvelopeRecordFile.MetadataExt),
    DebugEnvelopeMetadataRecord.toBinary(DebugEnvelopeMetadataRecord.create({ batchOpNames }))
  )
  return checksum
}

/**
 * Bytes as `0x` hex, the way every chain's decoder renders them.
 *
 * @param bytes - The bytes.
 * @param prefix - The prefix (WIRE nodes spell bytes without one).
 * @returns The hex.
 */
export function toHex(bytes: Uint8Array, prefix = "0x"): string {
  return prefix + Buffer.from(bytes).toString("hex")
}
