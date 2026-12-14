import { asOption } from "@3fv/prelude-ts"
import { retry } from "@wireio/cluster-tool"
import { getLogger } from "@wireio/shared"
import { ethers } from "ethers"
import { castArray, identity, truncate, uniq } from "lodash"
import { match, P } from "ts-pattern"

import { NetworkEndpoint } from "../../profiles/index.js"
import { HttpError } from "../http/index.js"

const log = getLogger(__filename)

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
 *
 * A request of a method some nodes refuse inside a JSON-RPC batch
 * ({@link EthereumProvider.UnbatchedMethodPattern}: the `debug_` and `trace_`
 * namespaces) is sent alone; every other request joins ethers' batch.
 */
export class EthereumProvider extends ethers.JsonRpcProvider {
  private readonly transientAttempts: number
  private readonly transientDelayMs: number
  private nextUnbatchedId = EthereumProvider.FirstUnbatchedId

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
   * Send one request. ethers gathers the requests made together into one
   * JSON-RPC batch, and some nodes refuse a batch holding a method of the
   * `debug_` or `trace_` namespaces (Alchemy does), which would fail every
   * request in it; such a request ({@link EthereumProvider.UnbatchedMethodPattern})
   * is sent alone, at once, as its own HTTP request, so requests made together
   * are still sent together, each one separately. Every other request joins
   * ethers' batch. Either way {@link _send} sends it again while the node does
   * not answer.
   *
   * @param method - The JSON-RPC method.
   * @param params - Its parameters.
   * @returns The node's result.
   * @throws The node's error for the request, as ethers words it; or when the provider is destroyed.
   */
  override async send(method: string, params: any[] | Record<string, any>): Promise<any> {
    if (!EthereumProvider.UnbatchedMethodPattern.test(method)) return super.send(method, params)
    await this._start()
    if (this.destroyed) {
      throw ethers.makeError("provider destroyed; cancelled request", EthereumProvider.UnsupportedOperationCode, { operation: method })
    }
    const payload: ethers.JsonRpcPayload = { method, params, id: this.nextUnbatchedId++, jsonrpc: EthereumProvider.JsonRpcVersion },
      responses: (ethers.JsonRpcResult | ethers.JsonRpcError)[] = await this._send(payload),
      response = responses.find(({ id }) => id === payload.id)
    if (response == null) {
      throw ethers.makeError("missing response for request", EthereumProvider.BadDataCode, { value: responses, info: { payload } })
    }
    if ("error" in response) throw this.getRpcError(payload, response)
    return response.result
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
  /** ethers' code for a method the node does not have, and for a request to a destroyed provider. */
  export const UnsupportedOperationCode = "UNSUPPORTED_OPERATION"
  /** ethers' code for an answer that holds no response to the request. */
  export const BadDataCode = "BAD_DATA"
  /** The JSON-RPC version every request names. */
  export const JsonRpcVersion = "2.0"
  /**
   * The methods sent alone, never in a JSON-RPC batch: the `debug_` and
   * `trace_` namespaces, which some nodes refuse inside one (Alchemy's batch
   * requests leave out its debug and trace APIs).
   */
  export const UnbatchedMethodPattern = /^(?:debug|trace)_/
  /** The id of the first request sent alone; each later one takes the next. */
  export const FirstUnbatchedId = 1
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
   * The receipt of a transaction in the block that lists it, asked for again
   * (as {@link awaitBlock} is) until a node has it there. Behind a load
   * balancer, the node answering may place the transaction in another block of
   * the chain (the chain reorganized between the block's read and this one); its
   * receipt is not taken for `block`'s, and each such answer is logged with the
   * block it names.
   *
   * @param provider - Reads the receipt.
   * @param hash - The transaction's hash.
   * @param block - The block that lists it.
   * @param options - The tries and the wait between them.
   * @returns The receipt, from `block`.
   * @throws When, after the last try, the node still has no receipt of it in `block`.
   */
  export async function awaitBlockReceipt(
    provider: ethers.Provider,
    hash: string,
    block: ethers.Block,
    options: EthereumRetryOptions = {}
  ): Promise<ethers.TransactionReceipt> {
    return awaitPresent(
      `receipt of transaction ${hash} in block ${block.number} (${block.hash})`,
      async () => {
        const receipt = await provider.getTransactionReceipt(hash)
        if (receipt == null || isSameBlockHash(receipt.blockHash, block.hash)) return receipt
        log.warn(
          `[explorer] the node places transaction ${hash} in block ${receipt.blockNumber} (${receipt.blockHash}), ` +
            `not block ${block.number} (${block.hash}) that lists it: the chain reorganized between the reads`
        )
        return undefined
      },
      options
    )
  }

  /**
   * The receipts of a mined block, read in one `eth_getBlockReceipts`
   * request and asked for again (as {@link awaitBlock} is) until a node has
   * them. A receipt without a gas price (some nodes leave it out of old
   * receipts) takes its transaction's, as ethers does when it reads one
   * receipt. A receipt this cannot vouch for is left out, so the caller reads
   * it alone: one from another block of that number (the node answering is on
   * another fork), or one with no gas price its transaction can give.
   *
   * @param provider - Reads the receipts.
   * @param block - The block, read with its transactions.
   * @param options - The tries and the wait between them.
   * @returns The receipts of `block`, in its order; those left out are missing.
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
        if (receipts == null) return undefined
        const usable = receipts.map(receipt => usableReceipt(receipt, block)).filter(receipt => receipt != null)
        if (usable.length < receipts.length)
          log.debug(
            `[explorer] ${receipts.length - usable.length} of block ${block.number}'s receipts left to be read alone: ` +
              `from another block ${block.number} than ${block.hash}, or with no gas price`
          )
        // ethers declares the formatted shape, but formats the node's JSON itself (its own getTransactionReceipt passes the JSON too).
        return usable.map(receipt =>
          provider._wrapTransactionReceipt(receipt as unknown as ethers.TransactionReceiptParams, network)
        )
      },
      options
    )
  }

  /** A receipt as the node sends it: the fields read before ethers formats it. */
  export interface ReceiptJson {
    /** The transaction's hash. */
    transactionHash: string
    /** The hash of the block it is in. */
    blockHash: string
    /** The gas price, as hex (some nodes name the effective price so). */
    gasPrice?: string
    /** The effective gas price, as hex. */
    effectiveGasPrice?: string
  }

  /**
   * A receipt of `block` with a gas price: its own, else its transaction's;
   * nothing when it is from another block, or neither names a gas price.
   */
  function usableReceipt(receipt: ReceiptJson, block: ethers.Block): ReceiptJson {
    const { transactionHash, blockHash, gasPrice, effectiveGasPrice } = receipt
    if (!isSameBlockHash(blockHash, block.hash)) return undefined
    if (gasPrice != null || effectiveGasPrice != null) return receipt
    return asOption(block.prefetchedTransactions.find(({ hash }) => hash === transactionHash)?.gasPrice)
      .map(price => ({ ...receipt, effectiveGasPrice: ethers.toQuantity(price) }))
      .getOrUndefined()
  }

  /** Whether two block hashes name one block, however each is cased; never for a missing one. */
  function isSameBlockHash(first: string, second: string): boolean {
    return first != null && second != null && first.toLowerCase() === second.toLowerCase()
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
