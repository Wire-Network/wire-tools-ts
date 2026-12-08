import { retry } from "@wireio/cluster-tool"
import { NestedError, getLogger } from "@wireio/shared"
import { ethers } from "ethers"
import { chunk, negate } from "lodash"
import { match, P } from "ts-pattern"

import { EthereumLog } from "./EthereumLog.js"

const log = getLogger(__filename)

/** What a caller may set on an {@link EthereumLogScanner}. */
export interface EthereumLogScannerOptions {
  /** The most addresses one request names (publicnode refuses more than 10). */
  maxAddresses?: number
  /** The widest block range one request asks for. */
  maxBlockRange?: number
  /** The narrowest range a refused request is split down to before the scan fails. */
  minBlockRange?: number
  /**
   * How many times a request is tried when the node fails transiently (a 5xx or
   * 429 answer, a timeout, a dropped connection) before the scan fails. A
   * transient failure never narrows the range.
   */
  transientAttempts?: number
  /** The wait between those tries. */
  transientDelayMs?: number
}

/** The resolved {@link EthereumLogScannerOptions}. */
export interface EthereumLogScannerConfig extends Required<EthereumLogScannerOptions> {}

/**
 * The defaults of an {@link EthereumLogScanner}.
 *
 * @returns The default options.
 */
export function createEthereumLogScannerDefaultOptions(): EthereumLogScannerOptions {
  return {
    maxAddresses: EthereumLogScanner.DefaultMaxAddresses,
    maxBlockRange: EthereumLogScanner.DefaultMaxBlockRange,
    minBlockRange: EthereumLogScanner.DefaultMinBlockRange,
    transientAttempts: EthereumLogScanner.DefaultTransientAttempts,
    transientDelayMs: EthereumLogScanner.DefaultTransientDelayMs
  }
}

/**
 * Reads event logs with `eth_getLogs` over a long block range, within what a
 * public node accepts: addresses in groups, and ranges no wider than the
 * scanner's limit, which halves the refused span each time the node refuses
 * one (too many results, too wide). A scanner learns its node's limit once, so
 * later windows, later groups and later scans ask within it. A transient
 * failure ({@link EthereumLogScanner.isTransient}) is tried again as it was.
 */
export class EthereumLogScanner {
  /** The resolved options. */
  readonly config: EthereumLogScannerConfig
  private blockRangeCeiling: number

  /**
   * @param provider - The node.
   * @param options - Overrides of {@link createEthereumLogScannerDefaultOptions}.
   */
  constructor(
    private readonly provider: ethers.JsonRpcProvider,
    options: EthereumLogScannerOptions = {}
  ) {
    this.config = { ...createEthereumLogScannerDefaultOptions(), ...options } as EthereumLogScannerConfig
    this.blockRangeCeiling = this.config.maxBlockRange
  }

  /**
   * The widest range the scanner asks for: {@link EthereumLogScannerConfig.maxBlockRange}
   * until the node refuses a request, then half the span of the last one it
   * refused (never below {@link EthereumLogScannerConfig.minBlockRange}).
   */
  get blockRangeLimit(): number {
    return this.blockRangeCeiling
  }

  /**
   * Every log the addresses emitted in a block range, in chain order.
   *
   * @param addresses - The emitting contracts.
   * @param fromBlock - The first block.
   * @param toBlock - The last block (inclusive).
   * @returns The logs.
   * @throws When the node refuses even a {@link EthereumLogScannerConfig.minBlockRange}-block request; the refusal is the cause.
   */
  async scan(addresses: string[], fromBlock: number, toBlock: number): Promise<EthereumLog[]> {
    const logs: EthereumLog[] = []
    for await (const window of this.windows(addresses, fromBlock, toBlock)) logs.push(...window.logs)
    return EthereumLog.ordered(logs)
  }

  /**
   * The same scan one answered request at a time: each address group's
   * windows from the first block to the last, group after group, so a caller
   * can keep what is done before a later request fails.
   *
   * @param addresses - The emitting contracts.
   * @param fromBlock - The first block.
   * @param toBlock - The last block (inclusive).
   * @returns Each window: the group it asked about (in lower case), its blocks, and their logs.
   * @throws When the node refuses even a {@link EthereumLogScannerConfig.minBlockRange}-block request; the refusal is the cause.
   */
  async *windows(addresses: string[], fromBlock: number, toBlock: number): AsyncGenerator<EthereumLogScanner.Window> {
    if (fromBlock > toBlock) return
    const groups = chunk([...new Set(addresses.map(address => address.toLowerCase()))], this.config.maxAddresses)
    for (const group of groups) yield* this.groupWindows(group, fromBlock, toBlock)
  }

  /** One address group's windows over the range, each no wider than the learned limit. */
  private async *groupWindows(addresses: string[], fromBlock: number, toBlock: number): AsyncGenerator<EthereumLogScanner.Window> {
    let from = fromBlock
    while (from <= toBlock) {
      const to = Math.min(from + this.blockRangeCeiling - 1, toBlock),
        logs = await this.request(addresses, from, to).catch((error: unknown) => this.refused(addresses, from, to, error))
      if (logs == null) continue
      yield { addresses, fromBlock: from, toBlock: to, logs }
      from = to + 1
    }
  }

  /**
   * Learn from a refused request: halve its span as the limit, or fail when it
   * was already the narrowest, or when the node kept failing transiently.
   */
  private refused(addresses: string[], from: number, to: number, error: unknown): undefined {
    const span = to - from + 1,
      { minBlockRange, transientAttempts } = this.config
    if (EthereumLogScanner.isTransient(error)) {
      throw new NestedError(`eth_getLogs ${from}-${to} failed ${transientAttempts} times`, { cause: error, context: { addresses } })
    }
    if (span <= minBlockRange) {
      throw new NestedError(`eth_getLogs refused blocks ${from}-${to} even at ${span} blocks`, { cause: error, context: { addresses } })
    }
    this.blockRangeCeiling = Math.max(Math.floor(span / 2), minBlockRange)
    log.debug(`[explorer] eth_getLogs ${from}-${to} refused (${(error as Error).message}); asking ${this.blockRangeCeiling} blocks at a time`)
    return undefined
  }

  /** One `eth_getLogs` request, tried again while the node fails transiently. */
  private request(addresses: string[], from: number, to: number): Promise<EthereumLog[]> {
    const { transientAttempts, transientDelayMs } = this.config
    return retry(
      () =>
        this.provider.send(EthereumLogScanner.GetLogsMethod, [
          { address: addresses, fromBlock: EthereumLogScanner.toQuantity(from), toBlock: EthereumLogScanner.toQuantity(to) }
        ]) as Promise<EthereumLog[]>,
      {
        maxAttempts: transientAttempts,
        delayMs: transientDelayMs,
        label: `${EthereumLogScanner.GetLogsMethod} ${from}-${to}`,
        checkResult: negate(EthereumLogScanner.isTransient)
      }
    )
  }
}

export namespace EthereumLogScanner {
  /** One answered `eth_getLogs` request of a scan. */
  export interface Window {
    /** The addresses it asked about, in lower case. */
    addresses: string[]
    /** Its first block. */
    fromBlock: number
    /** Its last block (inclusive). */
    toBlock: number
    /** The logs the node returned, in its order. */
    logs: EthereumLog[]
  }

  /** The JSON-RPC method. */
  export const GetLogsMethod = "eth_getLogs"
  /** The most addresses one request names by default (publicnode's limit). */
  export const DefaultMaxAddresses = 10
  /** The widest range by default. */
  export const DefaultMaxBlockRange = 50_000
  /** The narrowest range by default. */
  export const DefaultMinBlockRange = 500
  /** Tries per request while the node fails transiently, by default. */
  export const DefaultTransientAttempts = 5
  /** The wait between those tries by default. */
  export const DefaultTransientDelayMs = 2_000
  /** The lowest HTTP status of a server-side failure. */
  export const ServerFailureStatus = 500
  /** The HTTP status of a rate limit. */
  export const TooManyRequestsStatus = 429

  /** The socket failures that mean the connection dropped, not that the node refused. */
  export enum ConnectionFailure {
    ECONNRESET = "ECONNRESET",
    ECONNREFUSED = "ECONNREFUSED",
    ETIMEDOUT = "ETIMEDOUT",
    EAI_AGAIN = "EAI_AGAIN",
    EPIPE = "EPIPE"
  }

  /**
   * Whether a request failed for a reason another try may not meet: a 5xx or
   * 429 answer (a gateway timeout, a rate limit), a timeout, or a dropped
   * connection. Anything else — a JSON-RPC error, a 4xx — is the node refusing
   * the request.
   *
   * @param error - The failure.
   * @returns `true` when it is transient.
   */
  export function isTransient(error: unknown): boolean {
    return match(error)
      .when(
        candidate => ethers.isError(candidate, "SERVER_ERROR"),
        candidate => isTransientStatus(Number.parseInt(String((candidate as ethers.ServerError).info?.responseStatus)))
      )
      .when(candidate => ethers.isError(candidate, "TIMEOUT"), () => true)
      .with({ code: P.string }, ({ code }) => Object.values<string>(ConnectionFailure).includes(code))
      .otherwise(() => false)
  }

  /** Whether an HTTP status is a server failure or a rate limit. */
  function isTransientStatus(status: number): boolean {
    return status >= ServerFailureStatus || status === TooManyRequestsStatus
  }

  /**
   * A block number as a JSON-RPC quantity.
   *
   * @param block - The block number.
   * @returns `0x…`.
   */
  export function toQuantity(block: number): string {
    return `0x${block.toString(16)}`
  }
}
