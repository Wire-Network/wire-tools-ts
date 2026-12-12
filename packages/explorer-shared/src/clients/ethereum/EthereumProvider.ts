import Assert from "node:assert"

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
  /** The JSON-RPC method that reads every receipt of one block. */
  export const BlockReceiptsMethod = "eth_getBlockReceipts"
  /** ethers' code for an HTTP failure. */
  export const ServerErrorCode = "SERVER_ERROR"
  /** ethers' code for a request that timed out. */
  export const TimeoutCode = "TIMEOUT"
  /** ethers' code for a method the node does not have. */
  export const UnsupportedOperationCode = "UNSUPPORTED_OPERATION"
  /** The JSON-RPC codes of a method the node does not have: "method not found" and "method not supported". */
  export const UnsupportedMethodCodes: readonly number[] = [-32_601, -32_004]
  /** How nodes word that they do not have a method, or do not offer it. */
  export const UnsupportedMethodPattern =
    /\b(?:method|[a-z]+_[a-z]+)\b.*\b(?:does not exist|not (?:found|supported|available|allowed|enabled|whitelisted))|\bunsupported method\b/i
  /** The HTTP statuses that refuse a request. */
  export const ClientErrorStatuses = { first: 400, last: 499 } as const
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
        candidate => HttpError.isTransientStatus(statusOf(candidate as ethers.ServerError))
      )
      .when(candidate => ethers.isError(candidate, TimeoutCode), () => true)
      .with({ code: P.string }, ({ code }) => Object.values<string>(ConnectionFailure).includes(code))
      .otherwise(() => false)
  }

  /**
   * Whether a request failed because the node does not have the method, or
   * does not offer it to this caller, so it will never answer it: as opposed
   * to a failure of this one request.
   *
   * @param error - The failure.
   * @returns `true` when the method is not available.
   */
  export function isUnsupportedMethod(error: unknown): boolean {
    return match(error)
      .when(candidate => ethers.isError(candidate, UnsupportedOperationCode), () => true)
      .when(
        candidate => ethers.isError(candidate, ServerErrorCode),
        candidate => {
          const status = statusOf(candidate as ethers.ServerError)
          return status >= ClientErrorStatuses.first && status <= ClientErrorStatuses.last && !HttpError.isTransientStatus(status)
        }
      )
      .with({ error: { code: P.number, message: P.string } }, ({ error: { code, message } }) => isUnsupportedAnswer(code, message))
      .with({ message: P.string }, ({ message }) => isUnsupportedAnswer(undefined, message))
      .otherwise(() => false)
  }

  /**
   * A block the chain is known to have. Behind a public endpoint several nodes
   * answer, and one of them may not have the newest block yet: the block is
   * asked for again until one has it.
   *
   * @param provider - Reads the block.
   * @param block - The block's number or tag.
   * @param prefetchTransactions - Whether to read its transactions too.
   * @param options - The tries and the wait between them.
   * @returns The block.
   * @throws When the node still has no such block after the last try.
   */
  export async function awaitBlock(
    provider: ethers.Provider,
    block: ethers.BlockTag,
    prefetchTransactions = false,
    options: EthereumRetryOptions = {}
  ): Promise<ethers.Block> {
    return awaitPresent(`block ${block}`, () => provider.getBlock(block, prefetchTransactions), options)
  }

  /**
   * The receipt of a transaction known to be mined, asked for again (as
   * {@link awaitBlock} is) until a node has it.
   *
   * @param provider - Reads the receipt.
   * @param hash - The transaction's hash.
   * @param options - The tries and the wait between them.
   * @returns The receipt.
   * @throws When the node still has no such receipt after the last try.
   */
  export async function awaitReceipt(
    provider: ethers.Provider,
    hash: string,
    options: EthereumRetryOptions = {}
  ): Promise<ethers.TransactionReceipt> {
    return awaitPresent(`receipt of transaction ${hash}`, () => provider.getTransactionReceipt(hash), options)
  }

  /**
   * Every receipt of a mined block in one `eth_getBlockReceipts` request,
   * asked for again (as {@link awaitBlock} is) until a node has them. A receipt
   * without a gas price (some nodes leave it out of old receipts) takes its
   * transaction's, as ethers does when it reads one receipt.
   *
   * @param provider - Reads the receipts.
   * @param block - The block, read with its transactions.
   * @param options - The tries and the wait between them.
   * @returns The receipts, in the block's order.
   * @throws When the node does not have the method ({@link isUnsupportedMethod} says so), or still
   *   has no receipts for the block after the last try.
   */
  export async function awaitBlockReceipts(
    provider: ethers.JsonRpcApiProvider,
    block: ethers.Block,
    options: EthereumRetryOptions = {}
  ): Promise<ethers.TransactionReceipt[]> {
    const network = await provider.getNetwork()
    return awaitPresent(
      `receipts of block ${block.number}`,
      async () => {
        const receipts: ReceiptJson[] = await provider.send(BlockReceiptsMethod, [ethers.toQuantity(block.number)])
        // ethers declares the formatted shape, but formats the node's JSON itself (its own getTransactionReceipt passes the JSON too).
        return receipts?.map(receipt =>
          provider._wrapTransactionReceipt(withGasPrice(receipt, block) as unknown as ethers.TransactionReceiptParams, network)
        )
      },
      options
    )
  }

  /** A receipt as the node sends it: the fields read before ethers formats it. */
  export interface ReceiptJson {
    /** The transaction's hash. */
    transactionHash: string
    /** The gas price, as hex (some nodes name the effective price so). */
    gasPrice?: string
    /** The effective gas price, as hex. */
    effectiveGasPrice?: string
  }

  /** A receipt with a gas price: its own, else its transaction's. */
  function withGasPrice(receipt: ReceiptJson, block: ethers.Block): ReceiptJson {
    if (receipt.gasPrice != null || receipt.effectiveGasPrice != null) return receipt
    const transaction = block.prefetchedTransactions.find(({ hash }) => hash === receipt.transactionHash)
    Assert.ok(
      transaction != null,
      `the receipt of ${receipt.transactionHash} names no gas price and block ${block.number} has no such transaction`
    )
    return { ...receipt, effectiveGasPrice: ethers.toQuantity(transaction.gasPrice) }
  }

  /** What a read answers once it answers something; only its absence is tried again. */
  async function awaitPresent<T>(name: string, read: () => Promise<T>, options: EthereumRetryOptions): Promise<T> {
    const { transientAttempts = DefaultTransientAttempts, transientDelayMs = DefaultTransientDelayMs } = options,
      missing = new Error(`the node has no ${name}`)
    return retry(
      async () => {
        const found = await read()
        if (found == null) throw missing
        return found
      },
      {
        maxAttempts: transientAttempts,
        delayMs: transientDelayMs,
        label: `[explorer] reading ${name}`,
        checkResult: error => error !== missing
      }
    )
  }

  /** Whether a JSON-RPC error says the node does not have the method. */
  function isUnsupportedAnswer(code: number, message: string): boolean {
    return UnsupportedMethodCodes.includes(code) || UnsupportedMethodPattern.test(message)
  }

  /** The HTTP status of a failed response; `NaN` when it names none. */
  function statusOf(error: ethers.ServerError): number {
    return Number.parseInt(String(error.info?.responseStatus))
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
