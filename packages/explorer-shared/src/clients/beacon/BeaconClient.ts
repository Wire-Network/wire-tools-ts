import { getLogger } from "@wireio/shared"
import { chunk, compact } from "lodash"
import { match, P } from "ts-pattern"

import { NetworkEndpoint } from "../../profiles/index.js"
import { HttpError } from "../http/index.js"
import { BeaconUnavailableError } from "./BeaconUnavailableError.js"
import type { BeaconValidatorStatus } from "./BeaconValidatorStatus.js"

const log = getLogger(__filename)

/** What a caller may set on a {@link BeaconClient}. */
export interface BeaconClientOptions {
  /** How long one request waits, in milliseconds. */
  timeoutMs?: number
  /** Further attempts at one node after a transient failure (a network error, HTTP 429 or 5xx). */
  retries?: number
  /** The most validator ids one request names. */
  batchSize?: number
  /** Where endpoint variables are read (default `process.env`). */
  environment?: NodeJS.ProcessEnv
}

/** The resolved {@link BeaconClientOptions}. */
export interface BeaconClientConfig extends Required<BeaconClientOptions> {}

/**
 * The defaults of a {@link BeaconClient}.
 *
 * @returns The default options.
 */
export function createBeaconClientDefaultOptions(): BeaconClientOptions {
  return {
    timeoutMs: BeaconClient.DefaultTimeoutMs,
    retries: BeaconClient.DefaultRetries,
    batchSize: BeaconClient.DefaultBatchSize,
    environment: process.env
  }
}

/**
 * Reads the beacon chain through an ordered list of beacon nodes: each request
 * goes to the first node that answers it, so a node that refuses an old state
 * or is down falls back to the next. Read-only, typed for what the staking
 * views need. URLs are never logged or put in errors: only their hosts.
 */
export class BeaconClient {
  /**
   * @param nodes - The nodes to try, in order.
   * @param config - Timeouts, retries and batching.
   */
  private constructor(
    private readonly nodes: BeaconClient.Node[],
    readonly config: BeaconClientConfig
  ) {}

  /**
   * A client over a profile's beacon endpoints. An endpoint whose variable is
   * unset is left out with a warning.
   *
   * @param endpoints - The endpoints, in the order to try them.
   * @param options - Overrides of {@link createBeaconClientDefaultOptions}.
   * @returns The client; {@link configured} is false when no endpoint is usable.
   */
  static create(endpoints: NetworkEndpoint[], options: BeaconClientOptions = {}): BeaconClient {
    const config = { ...createBeaconClientDefaultOptions(), ...BeaconClient.definedOptions(options) } as BeaconClientConfig,
      nodes = endpoints.flatMap(endpoint => {
        try {
          return [{ url: NetworkEndpoint.resolve(endpoint, config.environment), description: NetworkEndpoint.describe(endpoint) }]
        } catch (error) {
          log.warn(`[explorer] beacon node left out: ${(error as Error).message}`)
          return []
        }
      })
    return new BeaconClient(nodes, config)
  }

  /** Whether any beacon node is configured. */
  get configured(): boolean {
    return this.nodes.length > 0
  }

  /** The nodes as messages name them (hosts or variables), in order. */
  describe(): string {
    return this.nodes.map(({ description }) => description).join(BeaconClient.DescriptionSeparator) || BeaconClient.NoNodesDescription
  }

  /**
   * One beacon API request's `data`, from the first node that answers it.
   *
   * @param path - The API path and query (`/eth/v1/beacon/genesis`).
   * @returns The response's `data`.
   * @throws {@link BeaconUnavailableError} when none answers; each node's failure is a cause.
   */
  async request<T>(path: string): Promise<T> {
    const failures: Error[] = []
    for (const node of this.nodes) {
      try {
        return (await this.requestNode<BeaconClient.Response<T>>(node, path)).data
      } catch (error) {
        log.debug(`[explorer] beacon ${node.description}${BeaconClient.pathOnly(path)}: ${(error as Error).message}`)
        failures.push(error as Error)
      }
    }
    throw new BeaconUnavailableError(
      `beacon unavailable: no node answered ${BeaconClient.pathOnly(path)} (${this.describe()})`,
      { cause: failures }
    )
  }

  /** The chain's genesis. */
  genesis(): Promise<BeaconClient.Genesis> {
    return this.request(BeaconClient.GenesisPath)
  }

  /** The chain's configuration: `SECONDS_PER_SLOT`, `SLOTS_PER_EPOCH`, … as strings. */
  spec(): Promise<BeaconClient.Spec> {
    return this.request(BeaconClient.SpecPath)
  }

  /**
   * A block header.
   *
   * @param blockId - `head`, `finalized`, a slot or a block root.
   * @returns The header.
   */
  header(blockId: BeaconClient.StateId): Promise<BeaconClient.Header> {
    return this.request(`${BeaconClient.HeadersPath}/${blockId}`)
  }

  /**
   * The checkpoints a state has justified and finalized.
   *
   * @param stateId - `head`, `finalized`, a slot or a state root.
   * @returns The checkpoints.
   */
  finalityCheckpoints(stateId: BeaconClient.StateId): Promise<BeaconClient.FinalityCheckpoints> {
    return this.request(`${BeaconClient.statePath(stateId)}/finality_checkpoints`)
  }

  /**
   * Validators by index or public key, in batches; ids the state does not know
   * are absent from the result.
   *
   * @param stateId - `head`, `finalized`, a slot or a state root.
   * @param ids - Validator indexes or `0x`-prefixed public keys.
   * @returns The validators found.
   */
  async validators(stateId: BeaconClient.StateId, ids: string[]): Promise<BeaconClient.Validator[]> {
    return this.batched(ids, batch => this.request(`${BeaconClient.statePath(stateId)}/validators?id=${batch.join(",")}`))
  }

  /**
   * Validators' balances, in gwei, in batches.
   *
   * @param stateId - `head`, `finalized`, a slot or a state root.
   * @param ids - Validator indexes or public keys.
   * @returns The balances found.
   */
  async balances(stateId: BeaconClient.StateId, ids: string[]): Promise<BeaconClient.Balance[]> {
    return this.batched(ids, batch => this.request(`${BeaconClient.statePath(stateId)}/validator_balances?id=${batch.join(",")}`))
  }

  /**
   * The deposits waiting to be applied (Electra's pending-deposits queue), in queue order.
   *
   * @param stateId - `head`, `finalized`, a slot or a state root.
   * @returns The queue.
   */
  pendingDeposits(stateId: BeaconClient.StateId): Promise<BeaconClient.PendingDeposit[]> {
    return this.request(`${BeaconClient.statePath(stateId)}/pending_deposits`)
  }

  /** Request batches of ids one after another, concatenating the results. */
  private async batched<T>(ids: string[], request: (batch: string[]) => Promise<T[]>): Promise<T[]> {
    const results: T[] = []
    for (const batch of chunk(ids, this.config.batchSize)) results.push(...(await request(batch)))
    return results
  }

  /** One node's response, retried after a transient failure. */
  private async requestNode<T>(node: BeaconClient.Node, path: string): Promise<T> {
    NetworkEndpoint.assertFetchable(node.url)
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(BeaconClient.requestUrl(node.url, path), {
          headers: { accept: BeaconClient.JsonContentType },
          signal: AbortSignal.timeout(this.config.timeoutMs)
        })
        if (!response.ok) throw new HttpError(response.status, response.statusText)
        return (await response.json()) as T
      } catch (error) {
        if (attempt >= this.config.retries || !BeaconClient.isTransient(error)) throw error
      }
    }
  }

  /** Keep only the options a caller set, so an explicit `undefined` keeps the default. */
  private static definedOptions(options: BeaconClientOptions): BeaconClientOptions {
    return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined))
  }
}

export namespace BeaconClient {
  /** How long one request waits by default, in milliseconds. */
  export const DefaultTimeoutMs = 20_000
  /** Further attempts at one node after a transient failure, by default. */
  export const DefaultRetries = 1
  /** The most validator ids one request names by default (keeps URLs short). */
  export const DefaultBatchSize = 50
  /** What {@link BeaconClient.describe} puts between two nodes. */
  export const DescriptionSeparator = ", "
  /** What {@link BeaconClient.describe} shows with no node. */
  export const NoNodesDescription = "no beacon node configured"
  /** `GET` the chain's genesis. */
  export const GenesisPath = "/eth/v1/beacon/genesis"
  /** `GET` the chain's configuration. */
  export const SpecPath = "/eth/v1/config/spec"
  /** `GET` a block header, under this path. */
  export const HeadersPath = "/eth/v1/beacon/headers"
  /** States, under this path. */
  export const StatesPath = "/eth/v1/beacon/states"
  /** The content type requested. */
  export const JsonContentType = "application/json"
  /** Removed from a node URL's path before a request's is appended. */
  export const TrailingSlash = /\/+$/
  /** Separates a path from its query. */
  export const QueryMark = "?"
  /** Separates a query's parameters. */
  export const QuerySeparator = "&"

  /** A state or block named by the API's keyword. */
  export enum NamedState {
    /** The node's head. */
    head = "head",
    /** The latest finalized checkpoint. */
    finalized = "finalized",
    /** The latest justified checkpoint. */
    justified = "justified",
    /** The genesis state. */
    genesis = "genesis"
  }

  /** A state or block: a {@link NamedState}, a slot, or a root. */
  export type StateId = NamedState | number | string

  /** A node to try: its URL and its description. */
  export interface Node {
    /** The URL, with any access key. */
    url: string
    /** The host or variable messages show. */
    description: string
  }

  /** The envelope every beacon API response has. */
  export interface Response<T> {
    /** The payload. */
    data: T
    /** Whether the response is based on an optimistic (not fully verified) head. */
    execution_optimistic?: boolean
    /** Whether the response is from finalized data. */
    finalized?: boolean
  }

  /** The chain's genesis. */
  export interface Genesis {
    /** Unix time of slot 0, in seconds. */
    genesis_time: string
    /** The genesis validators root. */
    genesis_validators_root: string
    /** The genesis fork version. */
    genesis_fork_version: string
  }

  /** The chain's configuration values, as strings. */
  export type Spec = Readonly<Record<string, string>>

  /** A block header's fields. */
  export interface HeaderMessage {
    /** The block's slot. */
    slot: string
    /** The proposer's validator index. */
    proposer_index: string
    /** The parent block root. */
    parent_root: string
    /** The post-state root. */
    state_root: string
    /** The block body root. */
    body_root: string
  }

  /** A block header with its proposer's signature. */
  export interface SignedHeader {
    /** The header. */
    message: HeaderMessage
    /** The proposer's signature. */
    signature: string
  }

  /** A block header. */
  export interface Header {
    /** The block root. */
    root: string
    /** Whether the block is on the canonical chain. */
    canonical: boolean
    /** The signed header. */
    header: SignedHeader
  }

  /** An epoch's checkpoint: the state at the epoch's first slot, whether or not that slot has a block. */
  export interface Checkpoint {
    /** The epoch. */
    epoch: string
    /** The root of the newest block at or before the epoch's first slot. */
    root: string
  }

  /** The checkpoints a state has justified and finalized. */
  export interface FinalityCheckpoints {
    /** The checkpoint justified before the current one. */
    previous_justified: Checkpoint
    /** The newest justified checkpoint. */
    current_justified: Checkpoint
    /** The newest finalized checkpoint. */
    finalized: Checkpoint
  }

  /** A validator in a state. */
  export interface Validator {
    /** Its index. */
    index: string
    /** Its balance, in gwei. */
    balance: string
    /** Its status. */
    status: BeaconValidatorStatus
    /** Its registry record. */
    validator: ValidatorRecord
  }

  /** A validator's record in the beacon chain's registry. */
  export interface ValidatorRecord {
    /** The public key. */
    pubkey: string
    /** The withdrawal credentials. */
    withdrawal_credentials: string
    /** The effective balance, in gwei. */
    effective_balance: string
    /** Whether it was slashed. */
    slashed: boolean
    /** The epoch it became eligible for activation (`18446744073709551615` = not yet). */
    activation_eligibility_epoch: string
    /** The epoch it activated (or will). */
    activation_epoch: string
    /** The epoch it exits (or will). */
    exit_epoch: string
    /** The epoch its balance becomes withdrawable. */
    withdrawable_epoch: string
  }

  /** A validator's balance. */
  export interface Balance {
    /** Its index. */
    index: string
    /** Its balance, in gwei. */
    balance: string
  }

  /** A deposit waiting in the beacon chain's pending-deposits queue. */
  export interface PendingDeposit {
    /** The validator public key. */
    pubkey: string
    /** The withdrawal credentials. */
    withdrawal_credentials: string
    /** The amount, in gwei. */
    amount: string
    /** The deposit signature. */
    signature: string
    /** The slot it was included at. */
    slot: string
  }

  /**
   * Whether a failure may pass on retry: a network error or timeout, HTTP 429
   * or a server error — not a refusal such as 404 (an old state the node no
   * longer keeps), which the next node may answer instead.
   *
   * @param error - The failure.
   * @returns `true` for a transient failure.
   */
  export function isTransient(error: unknown): boolean {
    return match(error)
      .with(P.instanceOf(HttpError), ({ status }) => HttpError.isTransientStatus(status))
      .otherwise(() => true)
  }

  /**
   * The path of a state's endpoints.
   *
   * @param stateId - The state.
   * @returns `/eth/v1/beacon/states/<state id>`.
   */
  export function statePath(stateId: StateId): string {
    return `${StatesPath}/${stateId}`
  }

  /**
   * The URL of a request to a node: the request's path after the node URL's
   * own, and both their queries, since a node may take its access key in one.
   *
   * @param base - The node's URL.
   * @param path - The request's path and query.
   * @returns The URL.
   */
  export function requestUrl(base: string, path: string): string {
    const url = new URL(base),
      [requestPath, requestQuery] = path.split(QueryMark)
    url.pathname = `${url.pathname.replace(TrailingSlash, "")}${requestPath}`
    url.search = compact([url.search.replace(QueryMark, ""), requestQuery]).join(QuerySeparator)
    url.hash = ""
    return url.href
  }

  /**
   * A request path without its query, for messages (a query names validator ids, not secrets, but can be long).
   *
   * @param path - The path and query.
   * @returns The path.
   */
  export function pathOnly(path: string): string {
    return path.split(QueryMark)[0]
  }
}
