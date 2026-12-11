import * as Fs from "node:fs"
import * as Os from "node:os"
import * as Path from "node:path"

import { oppDebuggingPath } from "@wireio/debugging-shared"
import { OppEnvelopeStore, type OppStoredEnvelope } from "@wireio/explorer-shared"
import {
  AttestationType,
  ChainKind,
  DebugOutpostEndpointsType,
  SyndicateLIQ
} from "@wireio/opp-typescript-models"

import {
  BatchOperator,
  createEnvelope,
  createMessage,
  createSyndication,
  EpochIndex,
  EpochTimestampMs,
  writeStoredEnvelope
} from "./oppFixtures.js"

/** A syndication's bytes. */
function syndicationBytes(sequence?: bigint): Uint8Array {
  return SyndicateLIQ.toBinary(createSyndication(sequence))
}

describe("OppEnvelopeStore", () => {
  let storePath: string

  beforeEach(() => {
    storePath = Fs.mkdtempSync(Path.join(Os.tmpdir(), "explorer-opp-store-"))
  })

  afterEach(() => Fs.rmSync(storePath, { recursive: true, force: true }))

  it("reads every stored envelope with its direction, time, batch operators and attestations", async () => {
    const checksum = writeStoredEnvelope(storePath, createEnvelope(), DebugOutpostEndpointsType.DEPOT_OUTPOST_ETHEREUM),
      store = await OppEnvelopeStore.load(storePath)
    expect(store.envelopes).toEqual([
      {
        checksum,
        epochIndex: EpochIndex,
        from: ChainKind.WIRE,
        to: ChainKind.EVM,
        time: new Date(EpochTimestampMs),
        batchOperators: [BatchOperator],
        attestations: [
          {
            type: AttestationType.SYNDICATE_LIQ,
            data: Buffer.from(syndicationBytes()).toString(OppEnvelopeStore.DataEncoding)
          }
        ]
      }
    ])
    expect(store.find(checksum)).toBe(store.envelopes[0])
    expect(store.find("0000000000000000")).toBeUndefined()
  })

  it("finds the envelopes that carried an attestation, by its type and bytes, in time order", async () => {
    writeStoredEnvelope(storePath, createEnvelope({ epochIndex: 3 }), DebugOutpostEndpointsType.DEPOT_OUTPOST_ETHEREUM)
    writeStoredEnvelope(
      storePath,
      createEnvelope({ epochIndex: 2, epochTimestamp: BigInt(EpochTimestampMs - 1_000) }),
      DebugOutpostEndpointsType.DEPOT_OUTPOST_SOLANA
    )
    writeStoredEnvelope(
      storePath,
      createEnvelope({ epochIndex: 4, messages: [createMessage(8n)] }),
      DebugOutpostEndpointsType.DEPOT_OUTPOST_ETHEREUM
    )
    const store = await OppEnvelopeStore.load(storePath)
    expect(store.containing(AttestationType.SYNDICATE_LIQ, syndicationBytes()).map(({ epochIndex, to }) => [epochIndex, to])).toEqual([
      [2, ChainKind.SVM],
      [3, ChainKind.EVM]
    ])
    expect(store.containing(AttestationType.SYNDICATE_LIQ, syndicationBytes(8n)).map(({ epochIndex }) => epochIndex)).toEqual([4])
    expect(store.containing(AttestationType.DESYNDICATE_LIQ, syndicationBytes())).toEqual([])
  })

  it("orders envelopes of one time by the chains they ran between", async () => {
    const { DEPOT_OUTPOST_ETHEREUM, DEPOT_OUTPOST_SOLANA, OUTPOST_ETHEREUM_DEPOT } = DebugOutpostEndpointsType,
      sides = (envelopes: OppStoredEnvelope[]) => envelopes.map(({ from, to }) => [from, to]),
      ordered = [
        [ChainKind.WIRE, ChainKind.EVM],
        [ChainKind.WIRE, ChainKind.SVM],
        [ChainKind.EVM, ChainKind.WIRE]
      ]
    ;[OUTPOST_ETHEREUM_DEPOT, DEPOT_OUTPOST_SOLANA, DEPOT_OUTPOST_ETHEREUM].forEach(direction =>
      writeStoredEnvelope(storePath, createEnvelope(), direction)
    )
    const { envelopes } = await OppEnvelopeStore.load(storePath)
    expect(sides(envelopes)).toEqual(ordered)
    expect(sides(new OppEnvelopeStore(envelopes.toReversed()).containing(AttestationType.SYNDICATE_LIQ, syndicationBytes()))).toEqual(ordered)
    expect(sides(OppEnvelopeStore.inOrder(envelopes.toReversed()))).toEqual(ordered)
    expect(
      OppEnvelopeStore.inOrder([envelopes[0], { ...envelopes[2], time: new Date(EpochTimestampMs - 1) }]).map(({ from }) => from)
    ).toEqual([ChainKind.EVM, ChainKind.WIRE])
  })

  it("finds only those that crossed where and when they are looked for", async () => {
    const times = [0, 60_000, 120_000].map(offset => new Date(EpochTimestampMs + offset)),
      directions = [
        DebugOutpostEndpointsType.DEPOT_OUTPOST_ETHEREUM,
        DebugOutpostEndpointsType.DEPOT_OUTPOST_SOLANA,
        DebugOutpostEndpointsType.OUTPOST_ETHEREUM_DEPOT
      ]
    times.forEach((time, position) =>
      directions.forEach(direction =>
        writeStoredEnvelope(storePath, createEnvelope({ epochIndex: position + 1, epochTimestamp: BigInt(time.getTime()) }), direction)
      )
    )
    const store = await OppEnvelopeStore.load(storePath),
      found = (crossing: OppEnvelopeStore.Crossing) =>
        store.containing(AttestationType.SYNDICATE_LIQ, syndicationBytes(), crossing).map(({ epochIndex, from, to }) => [epochIndex, from, to])
    expect(found({})).toHaveLength(9)
    expect(found({ from: ChainKind.EVM, notBefore: times[1] })).toEqual([
      [2, ChainKind.EVM, ChainKind.WIRE],
      [3, ChainKind.EVM, ChainKind.WIRE]
    ])
    expect(found({ from: ChainKind.WIRE, to: ChainKind.SVM, notAfter: times[0] })).toEqual([[1, ChainKind.WIRE, ChainKind.SVM]])
    expect(found({ to: ChainKind.EVM, notBefore: new Date(times[0].getTime() + 1), notAfter: new Date(times[2].getTime() - 1) })).toEqual([
      [2, ChainKind.WIRE, ChainKind.EVM]
    ])
  })

  it("is empty when the cluster has no store yet", async () => {
    expect((await OppEnvelopeStore.load(Path.join(storePath, "missing"))).envelopes).toEqual([])
  })

  it("maps each endpoints variant to the chains it runs between", () => {
    expect(OppEnvelopeStore.chainsOf(DebugOutpostEndpointsType.OUTPOST_ETHEREUM_DEPOT)).toEqual([ChainKind.EVM, ChainKind.WIRE])
    expect(OppEnvelopeStore.chainsOf(DebugOutpostEndpointsType.DEPOT_OUTPOST_ETHEREUM)).toEqual([ChainKind.WIRE, ChainKind.EVM])
    expect(OppEnvelopeStore.chainsOf(DebugOutpostEndpointsType.OUTPOST_SOLANA_DEPOT)).toEqual([ChainKind.SVM, ChainKind.WIRE])
    expect(OppEnvelopeStore.chainsOf(DebugOutpostEndpointsType.DEPOT_OUTPOST_SOLANA)).toEqual([ChainKind.WIRE, ChainKind.SVM])
    expect(OppEnvelopeStore.chainsOf(DebugOutpostEndpointsType.UNKNOWN)).toEqual([ChainKind.UNKNOWN, ChainKind.UNKNOWN])
  })

  it("names the cluster's store directory", () => {
    expect(OppEnvelopeStore.storePath("/tmp/cluster")).toBe(oppDebuggingPath("/tmp/cluster"))
  })

  it("lists an envelope's attestations across its messages, in order", () => {
    const envelope = createEnvelope({ messages: [createMessage(1n), createMessage(2n)] })
    expect(OppEnvelopeStore.attestationsOf(envelope).map(({ data }) => SyndicateLIQ.fromBinary(data).sequence)).toEqual([1n, 2n])
    expect(OppEnvelopeStore.attestationsOf(createEnvelope({ messages: [] }))).toEqual([])
  })
})
