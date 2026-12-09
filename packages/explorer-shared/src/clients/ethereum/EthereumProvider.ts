import { retry } from "@wireio/cluster-tool"
import { ethers } from "ethers"
import { castArray, identity, truncate, uniq } from "lodash"
import { match, P } from "ts-pattern"

import { NetworkEndpoint } from "../../profiles/index.js"
import { HttpError } from "../http/index.js"

/** How a request the node did not answer is sent again. */
export interface EthereumRetryOptions {
  /** How many times a request is sent while the node fails transiently, before it fails. */
  transientAttempts?: number
  /** The wait between those tries, in milliseconds. */
  transientDelayMs?: number
}

/** What a caller may set on an {@link EthereumProvider}. */
export interface EthereumProviderOptions extends EthereumRetryOptions {
  /** The chain's id, when it is known (the node is asked once otherwise). */
  chainId?: number
}

/**
 * The JSON-RPC provider every Ethereum read goes through. Two things differ
 * from the ethers one it extends:
 *
 * - a request the node did not answer ({@link EthereumProvider.isTransient}: a
 *   gateway timeout, a rate limit, a dropped connection) is sent again, so one
 *   bad moment of a public node does not fail a run of hundreds of reads;
 * - a failure names the node's host only. ethers puts the whole URL in its
 *   message, and a URL may carry an access key.
 *
 * A contract's revert, or any other JSON-RPC error, is an answer: it is never
 * sent again. Requests are repeated as they are, so this is for reads only.
 */
export class EthereumProvider extends ethers.JsonRpcProvider {
  private readonly transientAttempts: number
  private readonly transientDelayMs: number

  /**
   * @param endpoint - The node's RPC URL (or a prepared request to it).
   * @param options - The chain id and the retries.
   */
  constructor(endpoint: string | ethers.FetchRequest, options: EthereumProviderOptions = {}) {
    const {
      chainId,
      transientAttempts = EthereumProvider.DefaultTransientAttempts,
      transientDelayMs = EthereumProvider.DefaultTransientDelayMs
    } = options
    super(endpoint, undefined, { staticNetwork: chainId == null ? true : ethers.Network.from(chainId) })
    this.transientAttempts = transientAttempts
    this.transientDelayMs = transientDelayMs
  }

  /**
   * Send one request, or one batch, sending it again while the node does not
   * answer it (until the provider is destroyed).
   *
   * @param payload - The JSON-RPC request or batch.
   * @returns The responses.
   * @throws The last failure, without the node's URL.
   */
  override _send(payload: ethers.JsonRpcPayload | ethers.JsonRpcPayload[]): Promise<ethers.JsonRpcResult[]> {
    const { url } = this._getConnection(),
      methods = uniq(castArray(payload).map(({ method }) => method)).join(", ")
    return retry(
      () =>
        super._send(payload).catch((error: unknown) => {
          throw EthereumProvider.withoutUrl(error, url)
        }),
      {
        maxAttempts: this.transientAttempts,
        delayMs: this.transientDelayMs,
        label: `[explorer] ${methods} on ${NetworkEndpoint.describeUrl(url)}`,
        checkResult: error => this.destroyed || !EthereumProvider.isTransient(error)
      }
    )
  }
}

export namespace EthereumProvider {
  /** Tries per request while the node fails transiently, by default. */
  export const DefaultTransientAttempts = 5
  /** The wait between those tries by default, in milliseconds. */
  export const DefaultTransientDelayMs = 2_000
  /** ethers' code for an HTTP failure. */
  export const ServerErrorCode = "SERVER_ERROR"
  /** ethers' code for a request that timed out. */
  export const TimeoutCode = "TIMEOUT"
  /** The most characters of a failed response's body an error shows. */
  export const MaxBodyLength = 200
  /** What replaces a part of the URL found in a response's body. */
  export const RedactedText = "<redacted>"
  /** The shortest part of a URL that may be an access key (shorter ones are `v1`, `rpc`, …). */
  export const MinKeyLength = 8
  /** What separates the parts of a URL's path, query and credentials. */
  const UrlPartSeparator = /[/?&=@:#]/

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
   * connection. Anything else — a revert, another JSON-RPC error, a 4xx — is
   * the node's answer.
   *
   * @param error - The failure.
   * @returns `true` when it is transient.
   */
  export function isTransient(error: unknown): boolean {
    return match(error)
      .when(
        candidate => ethers.isError(candidate, ServerErrorCode),
        candidate => HttpError.isTransientStatus(Number.parseInt(String((candidate as ethers.ServerError).info?.responseStatus)))
      )
      .when(candidate => ethers.isError(candidate, TimeoutCode), () => true)
      .with({ code: P.string }, ({ code }) => Object.values<string>(ConnectionFailure).includes(code))
      .otherwise(() => false)
  }

  /**
   * A failure as it may be shown. ethers' error for an HTTP failure holds the
   * URL in its message, so it is made again with the host in its place; the
   * original is deliberately not kept as a cause, which would print it. Any
   * other failure names no URL and is returned as it is.
   *
   * @param error - The failure.
   * @param url - The URL dialled.
   * @returns The failure to throw.
   */
  export function withoutUrl(error: unknown, url: string): unknown {
    return match(error)
      .when(
        candidate => ethers.isError(candidate, ServerErrorCode),
        candidate => {
          const { shortMessage, info } = candidate as ethers.ServerError
          return ethers.makeError(shortMessage, ServerErrorCode, {
            request: NetworkEndpoint.describeUrl(url),
            info: {
              responseStatus: info?.responseStatus,
              responseBody: redactedBody(String(info?.responseBody ?? ""), url)
            }
          })
        }
      )
      .otherwise(identity)
  }

  /** The start of a response's body, without any part of the URL that may be a key (a server may echo its path). */
  function redactedBody(body: string, url: string): string {
    const host = NetworkEndpoint.describeUrl(url),
      keys = url.split(UrlPartSeparator).filter(part => part.length >= MinKeyLength && !host.startsWith(part))
    return truncate(
      keys.reduce((text, key) => text.replaceAll(key, RedactedText), body),
      { length: MaxBodyLength }
    )
  }
}
