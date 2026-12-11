import Assert from "node:assert"

import { eachSeries, mapSeries, ProtocolTiming } from "@wireio/cluster-tool"
import { envelopeStorageChecksum } from "@wireio/debugging-shared"
import { AttestationType, ChainKind, Envelope, Message, type AttestationEntry } from "@wireio/opp-typescript-models"
import { Either } from "@3fv/prelude-ts"
import { getLogger, getValue } from "@wireio/shared"
import { groupBy, identity, range, sortBy, takeRight, uniqBy } from "lodash"
import { match } from "ts-pattern"

import { ChainInspector } from "../../inspectors/index.js"
import {
  DecodedTransaction,
  type DecodedCall,
  type DecodedValue,
  type OppEnvelopeSummary,
  type OppHop,
  type OppTrace,
  type OppUnresolvedPayload
} from "../../model/index.js"
import type { TimeWindow } from "../../time/index.js"
import { collectAsyncIterable } from "../../utils/index.js"
import {
  OppDeliveryRoutes,
  OppEnricher,
  OppEnvelopeStore,
  OppPayload,
  OppPayloadKind,
  OppPayloadPassage,
  type OppChunking,
  type OppDeliveryRoute,
  type OppDispatch,
  type OppStoredEnvelope
} from "../opp/index.js"
import type { ClusterContractRegistry } from "../registry/index.js"

const log = getLogger(__filename)

/**
 * Follows a transaction's data through OPP. From the transaction's OPP
 * payloads it finds each envelope that carried them — an envelope the
 * transaction delivered or emitted, or the stored envelope that took an
 * attestation or message it queued off its chain — then that envelope's deliveries on the
 * destination chain (matched by the sha256 of the bytes, chunks reassembled)
 * and, where a chain dispatches separately, its dispatch transactions. Each
 * further hop starts from the transactions the hop before found.
 */
export namespace OppFollower {
  /** How many hops a trace follows unless told otherwise. */
  export const DefaultMaxHops = 1
  /** How long before an envelope's epoch timestamp its delivery search starts. */
  export const DeliveryLeadMs = 60_000
  /** How long after an envelope's epoch timestamp its deliveries are searched for: one protocol hop. */
  export const DeliveryBudgetMs = ProtocolTiming.SingleHopBudgetMs
  /** Why a queued attestation or message was not followed. */
  export const NotStoredReason = "no envelope in the cluster's OPP store carries it"
  /** Why an envelope chunk was not followed. */
  export const PartialChunkReason = "a chunk of an envelope the cluster's OPP store does not hold"
  /** The prefix of the reason a payload could not be read. */
  export const UndecodableReason = "not decodable"
  /** Separates a chunk group's sender from its epoch. */
  const GroupSeparator = "/"

  /** The chains an envelope runs between, as far as where it was found tells. */
  export interface Direction {
    /** The chain it left; `UNKNOWN` when not implied. */
    from: ChainKind
    /** The chain it was sent to; `UNKNOWN` when not implied. */
    to: ChainKind
  }

  /** How to follow. */
  export interface Options {
    /** The most hops to follow (default {@link DefaultMaxHops}). */
    maxHops?: number
    /** The cluster's OPP store (default: read from the registry's cluster path). */
    store?: OppEnvelopeStore
    /** Each chain's envelope delivery (default {@link OppDeliveryRoutes}). */
    routes?: readonly OppDeliveryRoute[]
    /** Creates each destination chain's inspector (default {@link ChainInspector.create}). */
    createInspector?: typeof ChainInspector.create
    /** The current time; delivery searches end no later (default now). */
    now?: Date
    /** Stops the delivery searches. */
    signal?: AbortSignal
  }

  /** What one transaction's payloads lead to. */
  export interface Sources {
    /** The envelopes that carried them. */
    envelopes: OppEnvelopeSummary[]
    /** The payloads that could not be followed. */
    unresolved: OppUnresolvedPayload[]
  }

  /** What every hop's search shares. */
  interface SearchContext {
    routes: readonly OppDeliveryRoute[]
    createInspector: typeof ChainInspector.create
    now: Date
    signal: AbortSignal
  }

  /**
   * Follow a transaction through OPP.
   * @param registry - The cluster's contracts, interfaces and endpoints.
   * @param origin - The starting transaction, decoded (enriched or not).
   * @param options - How far and with what.
   * @returns The transaction and its hops.
   */
  export async function follow(
    registry: ClusterContractRegistry,
    origin: DecodedTransaction,
    options: Options = {}
  ): Promise<OppTrace> {
    const {
        maxHops = DefaultMaxHops,
        routes = OppDeliveryRoutes,
        createInspector = ChainInspector.create,
        now = new Date(),
        signal,
        store = await OppEnvelopeStore.load(OppEnvelopeStore.storePath(registry.config.clusterPath))
      } = options,
      context: SearchContext = { routes, createInspector, now, signal },
      seen = new Set<string>(),
      hops: OppHop[] = [],
      unresolved: OppUnresolvedPayload[] = []
    Assert.ok(maxHops >= 1, `OppFollower: maxHops must be at least 1, got ${maxHops}`)
    let frontier = [origin]
    await eachSeries(range(1, maxHops + 1), async depth => {
      const sources = frontier.map(transaction => sourcesOf(transaction, depth, store, routes)),
        envelopes = uniqBy(
          sources.flatMap(source => source.envelopes),
          ({ checksum }) => checksum
        ).filter(({ checksum }) => !seen.has(checksum))
      envelopes.forEach(({ checksum }) => seen.add(checksum))
      unresolved.push(...sources.flatMap(source => source.unresolved))
      const found = await mapSeries(
        OppEnvelopeStore.inOrder(envelopes),
        envelope => resolveHop(registry, envelope, depth, context)
      )
      hops.push(...found)
      frontier = found.flatMap(({ deliveries, dispatches }) => [...deliveries, ...dispatches])
    })
    return { origin, hops, unresolved }
  }

  /**
   * The envelopes one transaction's OPP payloads were carried by: an envelope
   * it delivers or emits (a whole chunk counts), the stored envelope of a
   * chunk, and the stored envelope that took each attestation or message it
   * queued off its chain.
   * @param transaction - The transaction.
   * @param depth - The hop the transaction belongs to.
   * @param store - The cluster's OPP store.
   * @param routes - Each chain's envelope delivery.
   * @returns The envelopes, and the payloads that lead to none.
   */
  export function sourcesOf(
    transaction: DecodedTransaction,
    depth: number,
    store: OppEnvelopeStore,
    routes: readonly OppDeliveryRoute[] = OppDeliveryRoutes
  ): Sources {
    const results = OppEnricher.payloads(transaction).map(payload =>
      sourcesOfPayload(transaction, payload, depth, store, routes)
    )
    return {
      envelopes: results.flatMap(({ envelopes }) => envelopes),
      unresolved: results.flatMap(({ unresolved }) => unresolved)
    }
  }

  /** One payload's sources; a payload that cannot be read becomes unresolved, with the reason. */
  function sourcesOfPayload(
    transaction: DecodedTransaction,
    payload: OppPayload,
    depth: number,
    store: OppEnvelopeStore,
    routes: readonly OppDeliveryRoute[]
  ): Sources {
    const unresolvedAs = (kind: string, reason: string): Sources => ({
      envelopes: [],
      unresolved: [{ depth, transaction: transaction.id, member: payload.rule.member, payload: kind, reason }]
    })
    return Either.try(() => decodePayloadSources(transaction, payload, store, routes, unresolvedAs)).match({
      Left: error => {
        log.debug(`[explorer] ${payload.rule.member}(${payload.rule.argument}) in ${transaction.id}: ${error.message}`)
        return unresolvedAs(payload.rule.kind, `${UndecodableReason}: ${error.message}`)
      },
      Right: identity
    })
  }

  /** One payload's sources, by what it is; throws when the payload cannot be read. */
  function decodePayloadSources(
    transaction: DecodedTransaction,
    payload: OppPayload,
    store: OppEnvelopeStore,
    routes: readonly OppDeliveryRoute[],
    unresolvedAs: (kind: string, reason: string) => Sources
  ): Sources {
    const bytes = () => OppEnricher.bytesOf(OppPayload.value(payload)),
      direction: Direction =
        payload.rule.passage === OppPayloadPassage.arrived
          ? { from: ChainKind.UNKNOWN, to: transaction.chain }
          : { from: transaction.chain, to: ChainKind.UNKNOWN },
      entrySources = (entries: AttestationEntry[]) =>
        mergeSources(entries.map(({ type, data }) => attestationSources(transaction, payload, type, data, store, unresolvedAs)))
    return match(payload.rule.kind)
      .with(OppPayloadKind.envelope, () => ({ envelopes: [summaryOf(bytes(), store, direction)], unresolved: [] }))
      .with(OppPayloadKind.envelopeChunk, () => chunkSources(transaction, payload, bytes(), store, routes, unresolvedAs))
      .with(OppPayloadKind.attestation, () =>
        attestationSources(
          transaction,
          payload,
          OppEnricher.attestationTypeOf(OppPayload.argument(payload, payload.rule.typeArgument)),
          bytes(),
          store,
          unresolvedAs
        )
      )
      .with(OppPayloadKind.message, () => entrySources(messageAttestations(bytes())))
      .with(OppPayloadKind.messageList, () =>
        entrySources(
          (OppPayload.value(payload) as DecodedValue[]).flatMap(item => messageAttestations(OppEnricher.bytesOf(item)))
        )
      )
      .exhaustive()
  }

  /** The stored envelope one attestation of a payload crossed in, or why there is none. */
  function attestationSources(
    transaction: DecodedTransaction,
    payload: OppPayload,
    type: AttestationType,
    data: Uint8Array,
    store: OppEnvelopeStore,
    unresolvedAs: (kind: string, reason: string) => Sources
  ): Sources {
    const carriers = carriersOf(transaction, payload, type, data, store)
    return carriers.length === 0
      ? unresolvedAs(AttestationType[type] ?? String(type), NotStoredReason)
      : { envelopes: carriers.map(summaryOfStored), unresolved: [] }
  }

  /**
   * The stored envelope one attestation of a transaction's payload crossed in:
   * of those with its bytes, the first its chain sent once the transaction
   * queued it (to each outpost, when the payload does not name the one it is
   * sent to), the last its chain closed before the transaction published it,
   * or the last sent to its chain before it arrived there.
   */
  function carriersOf(
    transaction: DecodedTransaction,
    payload: OppPayload,
    type: AttestationType,
    data: Uint8Array,
    store: OppEnvelopeStore
  ): OppStoredEnvelope[] {
    const { chain, time } = transaction,
      { passage, destinationArgument } = payload.rule
    return match(passage)
      .with(OppPayloadPassage.queued, () => {
        const to = destinationArgument == null ? undefined : OppEnricher.outpostChainOf(OppPayload.argument(payload, destinationArgument))
        return uniqBy(store.containing(type, data, { from: chain, to, notBefore: time }), envelope => envelope.to)
      })
      .with(OppPayloadPassage.published, () => takeRight(store.containing(type, data, { from: chain, notAfter: time }), 1))
      .with(OppPayloadPassage.arrived, () => takeRight(store.containing(type, data, { to: chain, notAfter: time }), 1))
      .exhaustive()
  }

  /** A chunk's envelope: itself when whole, else the stored envelope of its epoch sent to its chain. */
  function chunkSources(
    transaction: DecodedTransaction,
    payload: OppPayload,
    bytes: Uint8Array,
    store: OppEnvelopeStore,
    routes: readonly OppDeliveryRoute[],
    unresolvedAs: (kind: string, reason: string) => Sources
  ): Sources {
    const whole = bytes.length === Number(OppPayload.argument(payload, payload.rule.totalBytesArgument))
    if (whole) return { envelopes: [summaryOf(bytes, store, { from: ChainKind.UNKNOWN, to: transaction.chain })], unresolved: [] }
    const chunking = routes.find(route => route.rule === payload.rule)?.chunking,
      epochIndex = chunking == null ? undefined : Number(OppPayload.argument(payload, chunking.epochArgument)),
      stored = store.envelopes.filter(envelope => envelope.epochIndex === epochIndex && envelope.to === transaction.chain)
    return stored.length === 0
      ? unresolvedAs(payload.rule.kind, PartialChunkReason)
      : { envelopes: stored.map(summaryOfStored), unresolved: [] }
  }

  /** Several payloads' sources as one. */
  function mergeSources(sources: Sources[]): Sources {
    return {
      envelopes: sources.flatMap(({ envelopes }) => envelopes),
      unresolved: sources.flatMap(({ unresolved }) => unresolved)
    }
  }

  /** A serialized message's attestations. */
  function messageAttestations(bytes: Uint8Array): AttestationEntry[] {
    return Message.fromBinary(bytes).payload?.attestations ?? []
  }

  /**
   * An envelope's summary from its bytes. The store's record wins when it
   * holds the envelope; otherwise the envelope's own endpoints, and where they
   * are unset the direction the carrying member implies.
   * @param bytes - The serialized envelope.
   * @param store - The cluster's OPP store.
   * @param direction - The chains implied by where the envelope was found.
   * @returns The summary.
   */
  export function summaryOf(
    bytes: Uint8Array,
    store: OppEnvelopeStore,
    direction: Direction
  ): OppEnvelopeSummary {
    const checksum = envelopeStorageChecksum(bytes),
      stored = store.find(checksum)
    if (stored != null) return summaryOfStored(stored)
    const envelope = Envelope.fromBinary(bytes),
      start = envelope.endpoints?.start,
      end = envelope.endpoints?.end
    return {
      checksum,
      epochIndex: envelope.epochIndex,
      from: knownChain(start?.kind, direction.from),
      to: knownChain(end?.kind, direction.to),
      time: new Date(Number(envelope.epochTimestamp)),
      attestations: OppEnvelopeStore.attestationsOf(envelope).map(({ type }) => AttestationType[type] ?? String(type)),
      batchOperators: [],
      stored: false
    }
  }

  /**
   * A stored envelope's summary.
   * @param stored - The stored envelope.
   * @returns The summary.
   */
  export function summaryOfStored(stored: OppStoredEnvelope): OppEnvelopeSummary {
    const { checksum, epochIndex, from, to, time, batchOperators } = stored
    return {
      checksum,
      epochIndex,
      from,
      to,
      time,
      attestations: stored.attestations.map(({ type }) => AttestationType[type] ?? String(type)),
      batchOperators,
      stored: true
    }
  }

  /** A chain from an envelope's endpoint, or the fallback when the endpoint is unset. */
  function knownChain(kind: ChainKind, fallback: ChainKind): ChainKind {
    return kind == null || kind === ChainKind.UNKNOWN ? fallback : kind
  }

  /**
   * One hop: the envelope's deliveries, and dispatches, on its destination chain.
   * @param registry - The cluster's contracts, interfaces and endpoints.
   * @param envelope - The envelope.
   * @param depth - The hop's depth.
   * @param context - The routes, inspector factory, current time and signal.
   * @returns The hop; without deliveries when the destination has no route or contract.
   */
  async function resolveHop(
    registry: ClusterContractRegistry,
    envelope: OppEnvelopeSummary,
    depth: number,
    context: SearchContext
  ): Promise<OppHop> {
    const route = context.routes.find(({ chain }) => chain === envelope.to),
      contract = route == null ? undefined : registry.find(route.contract).find(({ chain }) => chain === route.chain)
    if (contract == null) {
      log.warn(`[explorer] no delivery route to ${ChainKind[envelope.to]} for envelope ${envelope.checksum}; its deliveries are not searched`)
      return { depth, envelope, deliveries: [], dispatches: [] }
    }
    const transactions = await readDeliveryCandidates(registry, route, contract.address, deliveryWindow(envelope.time, context.now), context),
      deliveries = deliveriesOf(transactions, route, envelope.checksum),
      [first] = deliveries,
      dispatches =
        route.dispatch == null || first == null
          ? []
          : sortBy(
              transactions.filter(
                transaction =>
                  transaction.time >= first.time && dispatchesEpoch(transaction, route.dispatch, envelope.epochIndex)
              ),
              ({ time }) => time.getTime()
            )
    log.debug(
      `[explorer] envelope ${envelope.checksum} (epoch ${envelope.epochIndex}): ${deliveries.length} delivery(ies), ${dispatches.length} dispatch(es) on ${ChainKind[route.chain]}`
    )
    return { depth, envelope, deliveries, dispatches }
  }

  /** The transactions in the window sent to the receiving contract, or (a delivery another contract passed on) that it emitted an event in, enriched. */
  async function readDeliveryCandidates(
    registry: ClusterContractRegistry,
    route: OppDeliveryRoute,
    address: string,
    window: TimeWindow,
    context: SearchContext
  ): Promise<DecodedTransaction[]> {
    const inspector = context.createInspector(route.chain, {
      endpoint: registry.assertEndpoint(route.chain),
      interfaces: registry.interfaces
    })
    try {
      const found = await collectAsyncIterable(
        inspector.activity(window, { targets: [address], skipTracing: true, signal: context.signal })
      )
      return found.map(transaction => OppEnricher.enrich(transaction))
    } finally {
      inspector.close()
    }
  }

  /**
   * Where an envelope's deliveries are searched for: from
   * {@link DeliveryLeadMs} before its epoch timestamp to
   * {@link DeliveryBudgetMs} after it, ending no later than now.
   * @param time - The envelope's epoch timestamp.
   * @param now - The current time.
   * @returns The window (never followed).
   */
  export function deliveryWindow(time: Date, now: Date): TimeWindow {
    const from = time.getTime() - DeliveryLeadMs,
      to = Math.max(from, Math.min(time.getTime() + DeliveryBudgetMs, now.getTime()))
    return { from: new Date(from), to: new Date(to), follow: false }
  }

  /**
   * The transactions that delivered an envelope: those whose delivery payload
   * has its checksum, or — for a chunked route — every transaction of one
   * sender's calls for one epoch whose data chunks, put in order, have it (a
   * call past the last chunk, such as Solana's terminal finalize, is part of
   * the delivery but adds no bytes). A failed transaction, and a call that
   * reverted inside a successful one, delivered nothing.
   * @param transactions - The receiving contract's transactions.
   * @param route - The destination's delivery route.
   * @param checksum - The envelope's storage checksum.
   * @returns The deliveries, by time.
   */
  export function deliveriesOf(
    transactions: DecodedTransaction[],
    route: OppDeliveryRoute,
    checksum: string
  ): DecodedTransaction[] {
    const pieces = transactions.flatMap(transaction =>
        OppEnricher.payloads(transaction, [route.rule]).map(payload => ({ transaction, payload }))
      ),
      matched =
        route.chunking == null
          ? pieces.filter(({ payload }) => checksumOf([payload]) === checksum)
          : Object.values(
              groupBy(
                pieces,
                ({ transaction, payload }) =>
                  `${transaction.sender.address}${GroupSeparator}${String(OppPayload.argument(payload, route.chunking.epochArgument))}`
              )
            )
              .filter(group => checksumOf(orderedChunks(group.map(({ payload }) => payload), route.chunking)) === checksum)
              .flat()
    return sortBy(
      uniqBy(
        matched.map(({ transaction }) => transaction),
        ({ id }) => id
      ),
      ({ time }) => time.getTime()
    )
  }

  /**
   * A group's data chunks, one per position from 0 in order; empty when a
   * position is missing. Calls at or past the chunk count carry no data and
   * are left out.
   */
  function orderedChunks(payloads: OppPayload[], chunking: OppChunking): OppPayload[] {
    const position = (payload: OppPayload) => Number(OppPayload.argument(payload, chunking.indexArgument)),
      count = payloads.length === 0 ? 0 : Number(OppPayload.argument(payloads[0], chunking.countArgument)),
      ordered = sortBy(
        uniqBy(
          payloads.filter(payload => position(payload) < count),
          position
        ),
        position
      )
    return ordered.length === count && ordered.every((payload, index) => position(payload) === index) ? ordered : []
  }

  /** The checksum of payloads' bytes joined; `undefined` when there are none or one is not bytes. */
  function checksumOf(payloads: OppPayload[]): string {
    return payloads.length === 0
      ? undefined
      : getValue(
          () => envelopeStorageChecksum(Buffer.concat(payloads.map(payload => OppEnricher.bytesOf(OppPayload.value(payload))))),
          undefined
        )
  }

  /** Whether a transaction dispatches an epoch's envelope (a failed one does not). */
  function dispatchesEpoch(transaction: DecodedTransaction, dispatch: OppDispatch, epochIndex: number): boolean {
    return flattenCalls(DecodedTransaction.effectiveCalls(transaction)).some(
      call =>
        call.function === dispatch.member &&
        Number(call.arguments.find(({ name }) => name === dispatch.epochArgument)?.value) === epochIndex
    )
  }

  /** Every call of a tree, parents before children. */
  function flattenCalls(calls: DecodedCall[]): DecodedCall[] {
    return calls.flatMap(call => [call, ...flattenCalls(call.calls)])
  }
}
