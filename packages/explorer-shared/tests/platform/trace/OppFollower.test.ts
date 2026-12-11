import * as Fs from "node:fs"
import * as Os from "node:os"
import * as Path from "node:path"

import { ProtocolTiming } from "@wireio/cluster-tool"
import { envelopeStorageChecksum, oppDebuggingPath } from "@wireio/debugging-shared"
import {
  OppDeliveryRoutes,
  OppEnvelopeStore,
  OppFollower,
  OppPayloadKind,
  OppValue,
  TransactionStatus,
  type ChainInspector,
  type DecodedArgument,
  type DecodedCall,
  type DecodedTransaction
} from "@wireio/explorer-shared"
import { OutpostChainCodename } from "@wireio/cluster-tool-shared"
import {
  AttestationType,
  ChainKind,
  DebugOutpostEndpointsType,
  Envelope,
  Message,
  SyndicateLIQ
} from "@wireio/opp-typescript-models"
import { SlugName } from "@wireio/sdk-core"

import {
  BatchOperator,
  createEnvelope,
  createMessage,
  createSyndication,
  EpochIndex,
  EpochTimestampMs,
  toHex,
  writeStoredEnvelope
} from "../opp/oppFixtures.js"
import { Contracts, createCall, createFakeInspector, createFakeRegistry, createTransaction } from "../platformFixtures.js"

/** The fixture envelope's epoch timestamp, in seconds (how the transaction fixtures take time). */
const EpochSeconds = EpochTimestampMs / 1_000,
  /** An hour after the fixture epoch: every delivery search window is in the past. */
  Now = new Date(EpochTimestampMs + 3_600_000),
  /** Ethereum endpoints of an envelope sent to WIRE. */
  EthereumToWire = { start: { kind: ChainKind.EVM, id: 31_337 }, end: { kind: ChainKind.WIRE, id: 1 } },
  /** Solana endpoints of an envelope sent from WIRE. */
  WireToSolana = { start: { kind: ChainKind.WIRE, id: 1 }, end: { kind: ChainKind.SVM, id: 2 } }

/** A `bytes` argument. */
function bytesArgument(name: string, value: string): DecodedArgument {
  return { name, type: "bytes", value }
}

/** An Ethereum `OPPInbound.epochIn` delivering `envelope`. */
function epochIn(envelope: Envelope): DecodedCall {
  return createCall("epochIn", [
    { name: "epochIndex", type: "uint32", value: BigInt(envelope.epochIndex) },
    bytesArgument("envelopeData", toHex(Envelope.toBinary(envelope)))
  ])
}

/** A WIRE `sysio.msgch::deliver` of `envelope` (WIRE nodes spell bytes without `0x`). */
function deliver(envelope: Envelope): DecodedCall {
  return createCall("sysio.msgch::deliver", [bytesArgument("data", toHex(Envelope.toBinary(envelope), ""))])
}

/** A WIRE `sysio.msgch::queueout` of the fixture syndication numbered `sequence`, naming the outpost it is sent to when given. */
function queueout(sequence?: bigint, destination?: OutpostChainCodename): DecodedCall {
  return createCall("sysio.msgch::queueout", [
    ...(destination != null ? [{ name: "chain_code", type: "uint64", value: String(SlugName.from(destination)) }] : []),
    { name: "attest_type", type: "AttestationType", value: AttestationType.SYNDICATE_LIQ },
    bytesArgument("data", toHex(SyndicateLIQ.toBinary(createSyndication(sequence)), ""))
  ])
}

/** A Solana `liqsol_core.epoch_in` carrying chunk `index` of `count` of `envelope`. */
function epochInChunk(envelope: Envelope, index: number, count: number, data: Uint8Array): DecodedCall {
  return createCall("epoch_in", [
    { name: "epoch_index", type: "u32", value: envelope.epochIndex },
    { name: "chunk_index", type: "u16", value: index },
    { name: "total_chunks", type: "u16", value: count },
    { name: "total_bytes", type: "u32", value: Envelope.toBinary(envelope).length },
    bytesArgument("chunk_data", toHex(data))
  ])
}

/** A Solana `liqsol_core.dispatch_attestations` of epoch `epochIndex`. */
function dispatch(epochIndex: number): DecodedCall {
  return createCall("dispatch_attestations", [
    { name: "epoch_index", type: "u32", value: epochIndex },
    { name: "dispatch_limit", type: "u32", value: 8 }
  ])
}

/** `call` emitting event `name` with `args`. */
function withEvent(call: DecodedCall, name: string, args: DecodedArgument[]): DecodedCall {
  return { ...call, events: [{ emitter: { address: "0x01" }, name, arguments: args }] }
}

/** `transaction` sent by `sender`. */
function sentBy(transaction: DecodedTransaction, sender: string): DecodedTransaction {
  return { ...transaction, sender: { address: sender } }
}

/** `transaction`, failed. */
function failed(transaction: DecodedTransaction): DecodedTransaction {
  return { ...transaction, status: TransactionStatus.failed }
}

/** A call that caught the revert of `inner`. */
function catching(inner: DecodedCall): DecodedCall {
  return { ...createCall("multicall"), calls: [{ ...inner, error: { name: "OPP_LateDelivery", arguments: [] } }] }
}

/** A transaction `offset` seconds after the fixture epoch. */
function at(chain: ChainKind, id: string, offset: number, calls: DecodedCall[]): DecodedTransaction {
  return createTransaction(chain, id, EpochSeconds + offset, calls)
}

/** One fake inspector per chain over `byChain`'s transactions, and the factory that creates them. */
function createInspectors(byChain: Map<ChainKind, DecodedTransaction[]>) {
  const inspectors = new Map<ChainKind, jest.Mocked<ChainInspector>>(),
    createInspector = jest.fn((chain: ChainKind, _context: ChainInspector.Context) => {
      const inspector = createFakeInspector(chain, byChain.get(chain) ?? [])
      inspectors.set(chain, inspector)
      return inspector
    })
  return { inspectors, createInspector }
}

describe("OppFollower", () => {
  let storePath: string

  beforeEach(() => {
    storePath = Fs.mkdtempSync(Path.join(Os.tmpdir(), "explorer-opp-follower-"))
  })

  afterEach(() => Fs.rmSync(storePath, { recursive: true, force: true }))

  describe("follow", () => {
    it("follows a queued attestation to the stored envelope that carried it, then to its deliveries", async () => {
      const envelope = createEnvelope(),
        checksum = writeStoredEnvelope(storePath, envelope, DebugOutpostEndpointsType.DEPOT_OUTPOST_ETHEREUM),
        { inspectors, createInspector } = createInspectors(
          new Map([
            [
              ChainKind.EVM,
              [
                at(ChainKind.EVM, "0xother", 5, [epochIn(createEnvelope({ epochIndex: 9 }))]),
                at(ChainKind.EVM, "0xfirst", 10, [epochIn(envelope)]),
                sentBy(at(ChainKind.EVM, "0xsecond", 20, [epochIn(envelope)]), "operator2")
              ]
            ]
          ])
        ),
        registry = createFakeRegistry(),
        origin = at(ChainKind.WIRE, "origin", -30, [queueout()]),
        trace = await OppFollower.follow(registry, origin, {
          store: await OppEnvelopeStore.load(storePath),
          createInspector,
          now: Now
        }),
        [hop] = trace.hops,
        ethereum = inspectors.get(ChainKind.EVM)
      expect(trace.origin).toBe(origin)
      expect(trace.unresolved).toEqual([])
      expect(trace.hops).toHaveLength(1)
      expect(hop.depth).toBe(1)
      expect(hop.envelope).toEqual({
        checksum,
        epochIndex: EpochIndex,
        from: ChainKind.WIRE,
        to: ChainKind.EVM,
        time: new Date(EpochTimestampMs),
        attestations: [AttestationType[AttestationType.SYNDICATE_LIQ]],
        batchOperators: [BatchOperator],
        stored: true
      })
      expect(hop.deliveries.map(({ id }) => id)).toEqual(["0xfirst", "0xsecond"])
      expect(hop.deliveries[0].calls[0].arguments[1].enrichment?.kind).toBe(OppValue.EnvelopeKind)
      expect(hop.dispatches).toEqual([])
      expect(createInspector).toHaveBeenCalledWith(ChainKind.EVM, {
        endpoint: registry.assertEndpoint(ChainKind.EVM),
        interfaces: registry.interfaces
      })
      expect(ethereum.activity).toHaveBeenCalledWith(OppFollower.deliveryWindow(new Date(EpochTimestampMs), Now), {
        targets: ["0x01"],
        skipTracing: true,
        signal: undefined
      })
      expect(ethereum.close).toHaveBeenCalled()
    })

    it("crosses a further hop from what a delivery emitted, and never revisits an envelope", async () => {
      const inbound = createEnvelope(),
        outbound = createEnvelope({
          endpoints: EthereumToWire,
          epochIndex: EpochIndex + 1,
          epochTimestamp: BigInt(EpochTimestampMs + 30_000),
          messages: [createMessage(9n)]
        }),
        inboundChecksum = writeStoredEnvelope(storePath, inbound, DebugOutpostEndpointsType.DEPOT_OUTPOST_ETHEREUM),
        outboundChecksum = writeStoredEnvelope(storePath, outbound, DebugOutpostEndpointsType.OUTPOST_ETHEREUM_DEPOT),
        emitted = bytesArgument("data", toHex(Envelope.toBinary(outbound))),
        byChain = new Map([
          [ChainKind.EVM, [at(ChainKind.EVM, "0xdelivery", 10, [withEvent(epochIn(inbound), "OPPEnvelope", [emitted])])]],
          [ChainKind.WIRE, [at(ChainKind.WIRE, "wiredelivery", 40, [deliver(outbound)])]]
        ]),
        store = await OppEnvelopeStore.load(storePath),
        origin = at(ChainKind.WIRE, "origin", -30, [queueout()]),
        deep = await OppFollower.follow(createFakeRegistry(), origin, {
          store,
          createInspector: createInspectors(byChain).createInspector,
          now: Now,
          maxHops: 3
        }),
        shallow = await OppFollower.follow(createFakeRegistry(), origin, {
          store,
          createInspector: createInspectors(byChain).createInspector,
          now: Now
        })
      expect(deep.hops.map(({ depth, envelope, deliveries }) => [depth, envelope.checksum, envelope.to, deliveries.map(({ id }) => id)])).toEqual([
        [1, inboundChecksum, ChainKind.EVM, ["0xdelivery"]],
        [2, outboundChecksum, ChainKind.WIRE, ["wiredelivery"]]
      ])
      expect(shallow.hops.map(({ envelope }) => envelope.checksum)).toEqual([inboundChecksum])
    })

    it("reassembles Solana chunks per sender, keeps the terminal finalize call, and finds the epoch's later dispatches", async () => {
      const envelope = createEnvelope({ endpoints: WireToSolana }),
        bytes = Envelope.toBinary(envelope),
        half = Math.ceil(bytes.length / 2)
      writeStoredEnvelope(storePath, envelope, DebugOutpostEndpointsType.DEPOT_OUTPOST_SOLANA)
      const { createInspector } = createInspectors(
          new Map([
            [
              ChainKind.SVM,
              [
                at(ChainKind.SVM, "dispatchEarly", 1, [dispatch(EpochIndex)]),
                at(ChainKind.SVM, "chunk1", 3, [epochInChunk(envelope, 1, 2, bytes.slice(half))]),
                at(ChainKind.SVM, "chunk0", 2, [epochInChunk(envelope, 0, 2, bytes.slice(0, half))]),
                at(ChainKind.SVM, "finalize", 4, [epochInChunk(envelope, 2, 2, new Uint8Array())]),
                sentBy(at(ChainKind.SVM, "lonely", 4, [epochInChunk(envelope, 0, 2, bytes.slice(0, half))]), "operator2"),
                at(ChainKind.SVM, "dispatchOther", 6, [dispatch(EpochIndex + 1)]),
                failed(at(ChainKind.SVM, "dispatchFailed", 7, [dispatch(EpochIndex)])),
                at(ChainKind.SVM, "dispatch", 5, [dispatch(EpochIndex)])
              ]
            ]
          ])
        ),
        trace = await OppFollower.follow(createFakeRegistry(), at(ChainKind.WIRE, "origin", -30, [queueout()]), {
          store: await OppEnvelopeStore.load(storePath),
          createInspector,
          now: Now
        }),
        [hop] = trace.hops
      expect(hop.envelope.to).toBe(ChainKind.SVM)
      expect(hop.deliveries.map(({ id }) => id)).toEqual(["chunk0", "chunk1", "finalize"])
      expect(hop.dispatches.map(({ id }) => id)).toEqual(["dispatch"])
    })

    it("records the payloads it cannot follow, and searches nothing for them", async () => {
      const { createInspector } = createInspectors(new Map()),
        origin = at(ChainKind.WIRE, "origin", 0, [queueout(99n), createCall("sysio.msgch::deliver", [bytesArgument("data", "not hex")])]),
        trace = await OppFollower.follow(createFakeRegistry(), origin, {
          store: await OppEnvelopeStore.load(storePath),
          createInspector,
          now: Now
        })
      expect(trace.hops).toEqual([])
      expect(trace.unresolved).toEqual([
        {
          depth: 1,
          transaction: "origin",
          member: "sysio.msgch::queueout",
          payload: AttestationType[AttestationType.SYNDICATE_LIQ],
          reason: OppFollower.NotStoredReason
        },
        {
          depth: 1,
          transaction: "origin",
          member: "sysio.msgch::deliver",
          payload: OppPayloadKind.envelope,
          reason: expect.stringContaining(OppFollower.UndecodableReason)
        }
      ])
      expect(createInspector).not.toHaveBeenCalled()
    })

    it("reports a hop without deliveries when the destination's receiving contract is not in the cluster", async () => {
      writeStoredEnvelope(storePath, createEnvelope(), DebugOutpostEndpointsType.DEPOT_OUTPOST_ETHEREUM)
      const { createInspector } = createInspectors(new Map()),
        registry = createFakeRegistry(Contracts.filter(({ label }) => label !== "OPPInbound")),
        trace = await OppFollower.follow(registry, at(ChainKind.WIRE, "origin", 0, [queueout()]), {
          store: await OppEnvelopeStore.load(storePath),
          createInspector,
          now: Now
        })
      expect(trace.hops.map(({ deliveries, dispatches }) => [deliveries, dispatches])).toEqual([[[], []]])
      expect(createInspector).not.toHaveBeenCalled()
    })

    it("reads the cluster's own store when none is given", async () => {
      writeStoredEnvelope(oppDebuggingPath(storePath), createEnvelope(), DebugOutpostEndpointsType.DEPOT_OUTPOST_ETHEREUM)
      const trace = await OppFollower.follow(createFakeRegistry(Contracts, storePath), at(ChainKind.WIRE, "origin", 0, [queueout()]), {
        createInspector: createInspectors(new Map()).createInspector,
        now: Now
      })
      expect(trace.hops.map(({ envelope }) => envelope.stored)).toEqual([true])
    })

    it("refuses to follow fewer than one hop", async () => {
      await expect(
        OppFollower.follow(createFakeRegistry(), at(ChainKind.WIRE, "origin", 0, []), {
          store: new OppEnvelopeStore([]),
          maxHops: 0
        })
      ).rejects.toThrow("maxHops must be at least 1")
    })
  })

  describe("sourcesOf", () => {
    it("takes a whole chunk as its envelope, sent to the chain it was delivered on", async () => {
      const envelope = createEnvelope({ endpoints: undefined }),
        bytes = Envelope.toBinary(envelope),
        transaction = at(ChainKind.SVM, "chunk", 0, [epochInChunk(envelope, 0, 1, bytes)]),
        { envelopes, unresolved } = OppFollower.sourcesOf(transaction, 1, new OppEnvelopeStore([]))
      expect(unresolved).toEqual([])
      expect(envelopes).toEqual([
        {
          checksum: envelopeStorageChecksum(bytes),
          epochIndex: EpochIndex,
          from: ChainKind.UNKNOWN,
          to: ChainKind.SVM,
          time: new Date(EpochTimestampMs),
          attestations: [AttestationType[AttestationType.SYNDICATE_LIQ]],
          batchOperators: [],
          stored: false
        }
      ])
    })

    it("takes a partial chunk's envelope from the store, by epoch and destination", async () => {
      const envelope = createEnvelope({ endpoints: WireToSolana }),
        bytes = Envelope.toBinary(envelope),
        checksum = writeStoredEnvelope(storePath, envelope, DebugOutpostEndpointsType.DEPOT_OUTPOST_SOLANA),
        store = await OppEnvelopeStore.load(storePath),
        partial = at(ChainKind.SVM, "chunk", 0, [epochInChunk(envelope, 0, 2, bytes.slice(0, 4))]),
        stray = at(ChainKind.SVM, "stray", 0, [epochInChunk(createEnvelope({ epochIndex: 7 }), 0, 2, bytes.slice(0, 4))])
      expect(OppFollower.sourcesOf(partial, 1, store).envelopes.map(summary => summary.checksum)).toEqual([checksum])
      expect(OppFollower.sourcesOf(stray, 2, store)).toEqual({
        envelopes: [],
        unresolved: [
          { depth: 2, transaction: "stray", member: "epoch_in", payload: OppPayloadKind.envelopeChunk, reason: OppFollower.PartialChunkReason }
        ]
      })
    })

    it("follows an attestation whose bytes cross every epoch, to every chain, through the envelope it crossed in", async () => {
      const epochs = [1, 2, 3, 4],
        epochOffset = (epoch: number) => (epoch - 1) * 60,
        directions = [
          DebugOutpostEndpointsType.DEPOT_OUTPOST_ETHEREUM,
          DebugOutpostEndpointsType.DEPOT_OUTPOST_SOLANA,
          DebugOutpostEndpointsType.OUTPOST_ETHEREUM_DEPOT
        ]
      epochs.forEach(epochIndex =>
        directions.forEach(direction =>
          writeStoredEnvelope(
            storePath,
            createEnvelope({ epochIndex, epochTimestamp: BigInt(EpochTimestampMs + epochOffset(epochIndex) * 1_000) }),
            direction
          )
        )
      )
      const store = await OppEnvelopeStore.load(storePath),
        payload = toHex(SyndicateLIQ.toBinary(createSyndication())),
        followed = (transaction: DecodedTransaction) =>
          OppFollower.sourcesOf(transaction, 1, store).envelopes.map(({ epochIndex, from, to }) => [epochIndex, from, to]),
        onEthereum = (member: string, seconds: number) =>
          at(ChainKind.EVM, member, seconds, [
            createCall(member, [{ name: "attestationType", type: "uint16", value: BigInt(AttestationType.SYNDICATE_LIQ) }, bytesArgument("data", payload)])
          ]),
        published = at(ChainKind.EVM, "publish", epochOffset(2) + 5, [
          createCall("publishOutboundEnvelope", [{ name: "messages", type: "bytes[]", value: [toHex(Message.toBinary(createMessage()))] }])
        ])
      expect(followed(at(ChainKind.WIRE, "queue", epochOffset(3) - 20, [queueout(undefined, OutpostChainCodename.SOLANA)]))).toEqual([
        [3, ChainKind.WIRE, ChainKind.SVM]
      ])
      expect(followed(at(ChainKind.WIRE, "queue", epochOffset(3), [queueout(undefined, OutpostChainCodename.ETHEREUM)]))).toEqual([
        [3, ChainKind.WIRE, ChainKind.EVM]
      ])
      expect(followed(at(ChainKind.WIRE, "queue", epochOffset(3), [queueout()]))).toEqual([
        [3, ChainKind.WIRE, ChainKind.EVM],
        [3, ChainKind.WIRE, ChainKind.SVM]
      ])
      expect(followed(onEthereum("addAttestation", epochOffset(1) + 1))).toEqual([[2, ChainKind.EVM, ChainKind.WIRE]])
      expect(followed(published)).toEqual([[2, ChainKind.EVM, ChainKind.WIRE]])
      expect(followed(onEthereum("handleInternalAttestation", epochOffset(2) + 5))).toEqual([[2, ChainKind.WIRE, ChainKind.EVM]])
      expect(followed(onEthereum("addAttestation", epochOffset(4) + 1))).toEqual([])
      expect(OppFollower.sourcesOf(onEthereum("addAttestation", epochOffset(4) + 1), 1, store).unresolved).toMatchObject([
        { reason: OppFollower.NotStoredReason }
      ])
    })

    it("follows the attestations of published messages, and an emitted envelope from the chain that emitted it", async () => {
      writeStoredEnvelope(storePath, createEnvelope(), DebugOutpostEndpointsType.OUTPOST_ETHEREUM_DEPOT)
      const store = await OppEnvelopeStore.load(storePath),
        messageHex = toHex(Message.toBinary(createMessage())),
        published = at(ChainKind.EVM, "publish", 0, [
          createCall("publishOutboundEnvelope", [{ name: "messages", type: "bytes[]", value: [messageHex] }])
        ]),
        emittedEnvelope = createEnvelope({ endpoints: undefined, epochIndex: 5 }),
        emitter = at(ChainKind.EVM, "emit", 0, [
          withEvent(createCall("relay"), "OPPEnvelope", [bytesArgument("data", toHex(Envelope.toBinary(emittedEnvelope)))])
        ])
      expect(OppFollower.sourcesOf(published, 1, store).envelopes.map(({ epochIndex }) => epochIndex)).toEqual([EpochIndex])
      expect(OppFollower.sourcesOf(emitter, 1, store).envelopes.map(({ from, to, stored }) => [from, to, stored])).toEqual([
        [ChainKind.EVM, ChainKind.UNKNOWN, false]
      ])
    })
  })

  it("finds no source in a failed transaction", async () => {
    const store = await OppEnvelopeStore.load(storePath),
      delivery = at(ChainKind.EVM, "0xdelivery", 1, [epochIn(createEnvelope())])
    expect(OppFollower.sourcesOf(delivery, 1, store).envelopes).toHaveLength(1)
    expect(OppFollower.sourcesOf(failed(delivery), 1, store)).toEqual({ envelopes: [], unresolved: [] })
  })

  describe("summaryOf", () => {
    it("prefers the store's record, else the envelope's own endpoints", async () => {
      const stored = createEnvelope(),
        unstored = createEnvelope({ endpoints: EthereumToWire, epochIndex: 6 })
      writeStoredEnvelope(storePath, stored, DebugOutpostEndpointsType.DEPOT_OUTPOST_ETHEREUM)
      const store = await OppEnvelopeStore.load(storePath),
        direction = { from: ChainKind.SVM, to: ChainKind.SVM }
      expect(OppFollower.summaryOf(Envelope.toBinary(stored), store, direction)).toEqual(
        OppFollower.summaryOfStored(store.envelopes[0])
      )
      expect(OppFollower.summaryOf(Envelope.toBinary(unstored), store, direction)).toMatchObject({
        epochIndex: 6,
        from: ChainKind.EVM,
        to: ChainKind.WIRE,
        stored: false
      })
    })
  })

  describe("deliveryWindow", () => {
    const time = new Date(EpochTimestampMs)

    it("runs from a lead before the envelope to one protocol hop after it", () => {
      expect(OppFollower.DeliveryBudgetMs).toBe(ProtocolTiming.SingleHopBudgetMs)
      expect(OppFollower.deliveryWindow(time, Now)).toEqual({
        from: new Date(EpochTimestampMs - OppFollower.DeliveryLeadMs),
        to: new Date(EpochTimestampMs + OppFollower.DeliveryBudgetMs),
        follow: false
      })
    })

    it("ends no later than now, and never before it starts", () => {
      expect(OppFollower.deliveryWindow(time, new Date(EpochTimestampMs + 1_000)).to).toEqual(new Date(EpochTimestampMs + 1_000))
      const early = OppFollower.deliveryWindow(time, new Date(EpochTimestampMs - 600_000))
      expect(early.to).toEqual(early.from)
    })
  })

  describe("deliveriesOf", () => {
    const solana = OppDeliveryRoutes.find(({ chain }) => chain === ChainKind.SVM),
      wire = OppDeliveryRoutes.find(({ chain }) => chain === ChainKind.WIRE),
      ethereum = OppDeliveryRoutes.find(({ chain }) => chain === ChainKind.EVM)

    it("leaves out a failed transaction and a delivery whose revert its caller caught", () => {
      const envelope = createEnvelope(),
        transactions = [
          failed(at(ChainKind.EVM, "0xfailed", 1, [epochIn(envelope)])),
          at(ChainKind.EVM, "0xcaught", 2, [catching(epochIn(envelope))]),
          at(ChainKind.EVM, "0xdelivered", 3, [epochIn(envelope)])
        ]
      expect(
        OppFollower.deliveriesOf(transactions, ethereum, envelopeStorageChecksum(Envelope.toBinary(envelope))).map(({ id }) => id)
      ).toEqual(["0xdelivered"])
    })

    it("takes a sender's single data chunk with its terminal call, as the Solana relay sends them", () => {
      const envelope = createEnvelope(),
        bytes = Envelope.toBinary(envelope),
        relay = [
          at(ChainKind.SVM, "data", 1, [epochInChunk(envelope, 0, 1, bytes)]),
          at(ChainKind.SVM, "terminal", 2, [epochInChunk(envelope, 1, 1, new Uint8Array())])
        ]
      expect(OppFollower.deliveriesOf(relay, solana, envelopeStorageChecksum(bytes)).map(({ id }) => id)).toEqual(["data", "terminal"])
    })

    it("needs every chunk of a sender's epoch, in place", () => {
      const envelope = createEnvelope(),
        bytes = Envelope.toBinary(envelope),
        third = Math.ceil(bytes.length / 3),
        gapped = [
          at(ChainKind.SVM, "a", 1, [epochInChunk(envelope, 0, 3, bytes.slice(0, third))]),
          at(ChainKind.SVM, "c", 3, [epochInChunk(envelope, 2, 3, bytes.slice(2 * third))])
        ]
      expect(OppFollower.deliveriesOf(gapped, solana, envelopeStorageChecksum(bytes))).toEqual([])
    })

    it("lists a delivery once, in time order", () => {
      const envelope = createEnvelope({ endpoints: EthereumToWire }),
        later = at(ChainKind.WIRE, "later", 9, [deliver(envelope)]),
        earlier = at(ChainKind.WIRE, "earlier", 1, [deliver(envelope)])
      expect(
        OppFollower.deliveriesOf([later, earlier, later], wire, envelopeStorageChecksum(Envelope.toBinary(envelope))).map(({ id }) => id)
      ).toEqual(["earlier", "later"])
    })
  })
})
