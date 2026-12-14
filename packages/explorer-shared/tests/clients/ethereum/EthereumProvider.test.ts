import { EthereumProvider } from "@wireio/explorer-shared"
import { Logger } from "@wireio/shared"
import { ethers } from "ethers"
import { identity } from "lodash"

import { FixtureBlockHash, receiptJson } from "./receiptFixtures.js"

const Key = "0123456789abcdef",
  KeyedUrl = `https://rpc.example/v1/rpc/${Key}`,
  ChainId = 560_048,
  Address = `0x${"11".repeat(20)}`,
  Word = ethers.toBeHex(7n, 32)

/** One JSON-RPC request the node received. */
interface Request {
  id: number
  method: string
}

/** What the node does with one HTTP request: an HTTP status, a dropped connection's error, or (by default) its answer. */
type Outcome = number | Error | undefined

/** A provider over a node that meets each HTTP request in turn with `outcomes`, then answers, and the requests it received. */
interface NodeFixture {
  provider: EthereumProvider
  /** The methods of each HTTP request that reached the node. */
  requests: string[][]
}

/** What a test may set on {@link createNode}'s node. */
interface NodeFixtureOptions {
  /** The provider's tries per request. */
  attempts?: number
  /** The body of a failed response. */
  body?: string
  /** The JSON-RPC error the node answers with, in place of `Word`. */
  error?: object
  /** Whether the node refuses, with HTTP 400, a batch holding a `debug_` or `trace_` method (as Alchemy does). */
  refusesBatchedDebug?: boolean
  /** Added to the id of each answer, so none answers its request. */
  answerIdOffset?: number
}

/** A method the node refuses inside a batch when {@link NodeFixtureOptions.refusesBatchedDebug} says so. */
const TraceMethod = "debug_traceTransaction"

/** A node met with `outcomes`, then answering. */
function createNode(outcomes: Outcome[], options: NodeFixtureOptions = {}): NodeFixture {
  const { attempts = 3, body = "<html>timeout</html>", error, refusesBatchedDebug = false, answerIdOffset = 0 } = options,
    requests: string[][] = [],
    pending = [...outcomes],
    request = new ethers.FetchRequest(KeyedUrl)
  request.getUrlFunc = async sent => {
    const payload = JSON.parse(ethers.toUtf8String(sent.body)) as Request | Request[],
      batch = [payload].flat(),
      outcome = pending.shift()
    requests.push(batch.map(({ method }) => method))
    if (outcome instanceof Error) throw outcome
    if (outcome != null) return { statusCode: outcome, statusMessage: "Failed", headers: {}, body: ethers.toUtf8Bytes(body) }
    if (refusesBatchedDebug && Array.isArray(payload) && batch.some(({ method }) => EthereumProvider.UnbatchedMethodPattern.test(method))) {
      return { statusCode: 400, statusMessage: "Bad Request", headers: {}, body: ethers.toUtf8Bytes("debug methods are not supported in batches") }
    }
    const answers = batch.map(({ id }) => ({ jsonrpc: "2.0", id: id + answerIdOffset, ...(error == null ? { result: Word } : { error }) }))
    return { statusCode: 200, statusMessage: "OK", headers: {}, body: ethers.toUtf8Bytes(JSON.stringify(Array.isArray(payload) ? answers : answers[0])) }
  }
  return { provider: new EthereumProvider(request, { chainId: ChainId, transientAttempts: attempts, transientDelayMs: 0 }), requests }
}

/** The failure `read` ends in. */
async function failureOf(read: Promise<unknown>): Promise<ethers.ServerError> {
  return read.then(
    () => Promise.reject(new Error("the read did not fail")),
    identity<ethers.ServerError>
  )
}

/** The failure an HTTP answer with `responseStatus` gives through ethers. */
function serverError(responseStatus: string): ethers.ServerError {
  return ethers.makeError("server response", "SERVER_ERROR", { request: new ethers.FetchRequest(KeyedUrl), info: { responseStatus } })
}

/** A dropped connection's error. */
function connectionError(code: string): Error {
  return Object.assign(new Error("socket hang up"), { code })
}

describe("EthereumProvider", () => {
  let providers: EthereumProvider[] = []

  /** {@link createNode}, its provider destroyed after the test. */
  function node(...args: Parameters<typeof createNode>): NodeFixture {
    const fixture = createNode(...args)
    providers.push(fixture.provider)
    return fixture
  }

  afterEach(() => {
    providers.forEach(provider => provider.destroy())
    providers = []
  })

  it("sends a request again after a gateway timeout, a rate limit and a dropped connection", async () => {
    const { provider, requests } = node([504, 503, connectionError(EthereumProvider.ConnectionFailure.ECONNRESET)], { attempts: 4 })
    await expect(provider.getStorage(Address, 0)).resolves.toBe(Word)
    expect(requests).toEqual(Array.from({ length: 4 }, () => ["eth_getStorageAt"]))
  })

  it("sends a batch again as one request, answering each of its reads", async () => {
    const { provider, requests } = node([504])
    await expect(Promise.all([provider.getStorage(Address, 0), provider.getCode(Address)])).resolves.toEqual([Word, Word])
    expect(requests).toEqual([
      ["eth_getStorageAt", "eth_getCode"],
      ["eth_getStorageAt", "eth_getCode"]
    ])
  })

  it("fails after its tries with the last failure, naming the node's host and never its URL", async () => {
    const { provider, requests } = node([504, 504, 504, 504]),
      failure = await failureOf(provider.getStorage(Address, 0))
    expect(requests).toHaveLength(3)
    expect(failure).toMatchObject({ code: "SERVER_ERROR", shortMessage: "server response 504 Failed" })
    expect(failure.message).toContain("rpc.example")
    expect(EthereumProvider.isTransient(failure)).toBe(true)
    expect(`${failure.message}${failure.stack}${JSON.stringify(failure)}`).not.toContain(Key)
  })

  it("sends nothing again when the node refuses the request, or answers with a JSON-RPC error", async () => {
    const refused = node([403]),
      reverted = node([], { error: { code: 3, message: "execution reverted", data: "0x" } })
    await expect(refused.provider.getStorage(Address, 0)).rejects.toMatchObject({ code: "SERVER_ERROR" })
    await expect(reverted.provider.call({ to: Address })).rejects.toMatchObject({ code: "CALL_EXCEPTION" })
    expect(refused.requests).toHaveLength(1)
    expect(reverted.requests).toHaveLength(1)
  })

  it("stops trying once it is destroyed", async () => {
    const { provider, requests } = node([504, 504, 504], { attempts: 3 }),
      failure = failureOf(provider._send({ id: 1, jsonrpc: "2.0", method: "eth_blockNumber", params: [] }))
    provider.destroy()
    await expect(failure).resolves.toMatchObject({ code: "SERVER_ERROR" })
    expect(requests).toHaveLength(1)
  })

  describe("a debug_ or trace_ request", () => {
    it("is sent alone, at once, while requests made with it of other methods share one batch", async () => {
      const { provider, requests } = node([])
      await expect(
        Promise.all([
          provider.send(TraceMethod, [Word]),
          provider.send("trace_transaction", [Word]),
          provider.getStorage(Address, 0),
          provider.getCode(Address)
        ])
      ).resolves.toEqual([Word, Word, Word, Word])
      expect(requests).toHaveLength(3)
      expect(requests).toEqual(expect.arrayContaining([[TraceMethod], ["trace_transaction"], ["eth_getStorageAt", "eth_getCode"]]))
    })

    it("is answered by a node that refuses debug methods inside a batch, however many are sent together", async () => {
      const { provider, requests } = node([], { refusesBatchedDebug: true })
      await expect(Promise.all([1, 2, 3, 4].map(() => provider.send(TraceMethod, [Word])))).resolves.toEqual([Word, Word, Word, Word])
      expect(requests).toEqual(Array.from({ length: 4 }, () => [TraceMethod]))
    })

    it("is sent again after a gateway timeout, alone", async () => {
      const { provider, requests } = node([504])
      await expect(provider.send(TraceMethod, [Word])).resolves.toBe(Word)
      expect(requests).toEqual([[TraceMethod], [TraceMethod]])
    })

    it("fails with the node's JSON-RPC error, as ethers words it, sending nothing again", async () => {
      const { provider, requests } = node([], { error: { code: -32_601, message: "the method debug_traceTransaction does not exist" } }),
        failure = await failureOf(provider.send(TraceMethod, [Word]))
      expect(EthereumProvider.isUnsupportedMethod(failure)).toBe(true)
      expect(requests).toHaveLength(1)
    })

    it("fails when the node's answer holds no response to it", async () => {
      const { provider } = node([], { answerIdOffset: 1_000 })
      await expect(provider.send(TraceMethod, [Word])).rejects.toMatchObject({ code: EthereumProvider.BadDataCode })
    })

    it("is refused, unsent, once the provider is destroyed", async () => {
      const { provider, requests } = node([])
      provider.destroy()
      await expect(provider.send(TraceMethod, [Word])).rejects.toMatchObject({ code: EthereumProvider.UnsupportedOperationCode })
      expect(requests).toEqual([])
    })
  })

  it("asks the node for its chain id only when it is not told", async () => {
    const told = node([])
    await expect(told.provider.getNetwork()).resolves.toMatchObject({ chainId: BigInt(ChainId) })
    expect(told.requests).toEqual([])
  })

  describe("awaitBlock and awaitReceipt", () => {
    /** A provider whose reads answer `answers` in turn. */
    function readerOf(...answers: unknown[]) {
      const read = jest.fn(async (..._args: unknown[]) => answers.shift())
      return { read, provider: { getBlock: read, getTransactionReceipt: read } as unknown as ethers.Provider }
    }

    it("ask again while the node has no such block or receipt", async () => {
      const blocks = readerOf(null, null, { number: 7 }),
        receipts = readerOf(null, { hash: Word })
      await expect(EthereumProvider.awaitBlock(blocks.provider, 7, true, { transientDelayMs: 0 })).resolves.toEqual({ number: 7 })
      await expect(EthereumProvider.awaitReceipt(receipts.provider, Word, { transientDelayMs: 0 })).resolves.toEqual({ hash: Word })
      expect(blocks.read.mock.calls).toEqual([[7, true], [7, true], [7, true]])
      expect(receipts.read.mock.calls).toEqual([[Word], [Word]])
    })

    it("fail, naming what is missing, once their tries are used up", async () => {
      const options = { transientAttempts: 2, transientDelayMs: 0 },
        { read, provider } = readerOf()
      await expect(EthereumProvider.awaitBlock(provider, "finalized", false, options)).rejects.toThrow("the node has no block finalized")
      await expect(EthereumProvider.awaitReceipt(provider, Word, options)).rejects.toThrow(`the node has no receipt of transaction ${Word}`)
      expect(read).toHaveBeenCalledTimes(4)
    })

    it("pass on a read that fails, without asking again", async () => {
      const read = jest.fn().mockRejectedValue(new Error("node gone"))
      await expect(EthereumProvider.awaitBlock({ getBlock: read } as unknown as ethers.Provider, 7)).rejects.toThrow("node gone")
      expect(read).toHaveBeenCalledTimes(1)
    })
  })

  describe("awaitBlockReceipt", () => {
    const OtherBlockHash = `0x${"ef".repeat(32)}`,
      block = { number: 7, hash: FixtureBlockHash } as unknown as ethers.Block

    /** A provider whose receipt reads answer `answers` in turn. */
    function receiptReaderOf(...answers: unknown[]) {
      const read = jest.fn(async (..._args: unknown[]) => answers.shift())
      return { read, provider: { getTransactionReceipt: read } as unknown as ethers.Provider }
    }

    it("answers the receipt of the block that lists the transaction, its hash compared without case", async () => {
      const { read, provider } = receiptReaderOf({ hash: Word, blockNumber: 7, blockHash: FixtureBlockHash.toUpperCase().replace("0X", "0x") })
      await expect(EthereumProvider.awaitBlockReceipt(provider, Word, block, { transientDelayMs: 0 })).resolves.toMatchObject({ hash: Word })
      expect(read.mock.calls).toEqual([[Word]])
    })

    it("asks again while the node has no receipt, or places the transaction in another block, warning which", async () => {
      const record = jest.spyOn(Logger.prototype, "log"),
        { read, provider } = receiptReaderOf(
          null,
          { hash: Word, blockNumber: 8, blockHash: OtherBlockHash },
          { hash: Word, blockNumber: 7, blockHash: FixtureBlockHash }
        )
      await expect(EthereumProvider.awaitBlockReceipt(provider, Word, block, { transientDelayMs: 0 })).resolves.toMatchObject({
        blockHash: FixtureBlockHash
      })
      expect(read).toHaveBeenCalledTimes(3)
      expect(
        record.mock.calls.filter(
          ([level, message]) => level === "warn" && String(message).includes(`places transaction ${Word} in block 8 (${OtherBlockHash}), not block 7`)
        )
      ).toHaveLength(1)
    })

    it("fails, naming the block, when its tries end with the transaction still in another block", async () => {
      const { read, provider } = receiptReaderOf(
        { hash: Word, blockNumber: 8, blockHash: OtherBlockHash },
        { hash: Word, blockNumber: 8, blockHash: OtherBlockHash }
      )
      await expect(
        EthereumProvider.awaitBlockReceipt(provider, Word, block, { transientAttempts: 2, transientDelayMs: 0 })
      ).rejects.toThrow(`the node has no receipt of transaction ${Word} in block 7 (${FixtureBlockHash})`)
      expect(read).toHaveBeenCalledTimes(2)
    })

    it("passes on a read that fails, without asking again", async () => {
      const read = jest.fn().mockRejectedValue(new Error("node gone"))
      await expect(
        EthereumProvider.awaitBlockReceipt({ getTransactionReceipt: read } as unknown as ethers.Provider, Word, block)
      ).rejects.toThrow("node gone")
      expect(read).toHaveBeenCalledTimes(1)
    })
  })

  describe("awaitBlockReceipts", () => {
    const Sender = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
      Other = ethers.toBeHex(8n, 32),
      log = { address: Address, topics: [Word], data: "0x01" }

    /** Block 7, read with its two transactions. */
    function blockOf(gasPrice = 5n): ethers.Block {
      return {
        number: 7,
        hash: FixtureBlockHash,
        prefetchedTransactions: [
          { hash: Word, gasPrice },
          { hash: Other, gasPrice }
        ]
      } as unknown as ethers.Block
    }

    /** A provider whose `eth_getBlockReceipts` answers `answers` in turn. */
    function receiptsNode(...answers: unknown[]) {
      const { provider } = node([]),
        send = jest.spyOn(provider, "send").mockImplementation(async () => answers.shift())
      return { provider, send }
    }

    it("reads every receipt of a block in one request, as ethers receipts in the block's order", async () => {
      const { provider, send } = receiptsNode([
          receiptJson({ hash: Word, block: 7, from: Sender, to: Address, gasPrice: 3n, logs: [log] }),
          receiptJson({ hash: Other, block: 7, index: 1, from: Sender, to: Address, gasPrice: 3n, status: 0 })
        ]),
        receipts = await EthereumProvider.awaitBlockReceipts(provider, blockOf())
      expect(send.mock.calls).toEqual([[EthereumProvider.BlockReceiptsMethod, ["0x7"]]])
      expect(receipts.every(receipt => receipt instanceof ethers.TransactionReceipt)).toBe(true)
      expect(receipts.map(({ hash, index, status, gasPrice }) => ({ hash, index, status, gasPrice }))).toEqual([
        { hash: Word, index: 0, status: 1, gasPrice: 3n },
        { hash: Other, index: 1, status: 0, gasPrice: 3n }
      ])
      expect(receipts[0].logs.map(({ address, topics, data }) => ({ address, topics, data }))).toEqual([log])
    })

    it("gives a receipt that names no gas price its transaction's", async () => {
      const { provider } = receiptsNode([receiptJson({ hash: Other, block: 7, from: Sender, to: Address })]),
        [receipt] = await EthereumProvider.awaitBlockReceipts(provider, blockOf(9n))
      expect(receipt.gasPrice).toBe(9n)
    })

    it.each([
      [
        "from another block of that number",
        receiptJson({ hash: Word, block: 7, blockHash: ethers.toBeHex(1n, 32), from: Sender, to: Address, gasPrice: 3n }),
        blockOf()
      ],
      ["naming no gas price, with no transaction in the block", receiptJson({ hash: ethers.toBeHex(9n, 32), block: 7, from: Sender, to: Address }), blockOf()],
      ["naming no gas price, its transaction naming none either", receiptJson({ hash: Word, block: 7, from: Sender, to: Address }), blockOf(null)]
    ])("leaves out a receipt %s, so it is read alone, and keeps the others", async (_reason, doubtful, block) => {
      const kept = receiptJson({ hash: Other, block: 7, index: 1, from: Sender, to: Address, gasPrice: 3n }),
        { provider } = receiptsNode([doubtful, kept]),
        receipts = await EthereumProvider.awaitBlockReceipts(provider, block)
      expect(receipts.map(({ hash }) => hash)).toEqual([Other])
    })

    it("matches the block's hash whatever its case", async () => {
      const { provider } = receiptsNode([
          receiptJson({ hash: Word, block: 7, blockHash: FixtureBlockHash.toUpperCase().replace("0X", "0x"), from: Sender, to: Address, gasPrice: 3n })
        ]),
        receipts = await EthereumProvider.awaitBlockReceipts(provider, blockOf())
      expect(receipts.map(({ hash }) => hash)).toEqual([Word])
    })

    it("asks again while the node has no receipts for the block, then fails naming them", async () => {
      const answered = receiptsNode(null, []),
        missing = receiptsNode(null, null),
        options = { transientAttempts: 2, transientDelayMs: 0 }
      await expect(EthereumProvider.awaitBlockReceipts(answered.provider, blockOf(), options)).resolves.toEqual([])
      await expect(EthereumProvider.awaitBlockReceipts(missing.provider, blockOf(), options)).rejects.toThrow("the node has no receipts of block 7")
      expect(answered.send).toHaveBeenCalledTimes(2)
      expect(missing.send).toHaveBeenCalledTimes(2)
    })

    it("passes on a node that does not have the method, without asking again", async () => {
      const refusal = new Error("the method eth_getBlockReceipts does not exist/is not available"),
        { provider, send } = receiptsNode()
      send.mockRejectedValue(refusal)
      await expect(EthereumProvider.awaitBlockReceipts(provider, blockOf())).rejects.toBe(refusal)
      expect(EthereumProvider.isUnsupportedMethod(refusal)).toBe(true)
      expect(send).toHaveBeenCalledTimes(1)
    })
  })

  describe("isUnsupportedMethod", () => {
    it("is true when the node says it does not have, or does not offer, the method", async () => {
      const answers = [
        { code: -32_601, message: "nope" },
        { code: -32_004, message: "nope" },
        { code: -32_600, message: "the method debug_traceTransaction does not exist/is not available" },
        { code: -32_000, message: "debug_traceTransaction is not available on the Free tier" },
        { code: 35, message: "Method is not whitelisted" },
        { code: -32_000, message: "Unsupported method: debug_traceTransaction" }
      ]
      for (const error of answers) {
        const failure = await failureOf(node([], { error }).provider.send("debug_traceTransaction", [Word]))
        expect([error.message, EthereumProvider.isUnsupportedMethod(failure)]).toEqual([error.message, true])
      }
      expect(EthereumProvider.isUnsupportedMethod(serverError("403 Forbidden"))).toBe(true)
      expect(EthereumProvider.isUnsupportedMethod(new Error("the method debug_traceTransaction does not exist"))).toBe(true)
    })

    it("is false for a failure of the one request", async () => {
      const answers = [
        { code: -32_000, message: "transaction not found" },
        { code: -32_000, message: "required historical state unavailable" },
        { code: -32_000, message: "execution timeout" }
      ]
      for (const error of answers) {
        const failure = await failureOf(node([], { error }).provider.send("debug_traceTransaction", [Word]))
        expect([error.message, EthereumProvider.isUnsupportedMethod(failure)]).toEqual([error.message, false])
      }
      const others = [serverError("504 Gateway Timeout"), serverError("429 Too Many Requests"), connectionError("ECONNRESET"), undefined]
      expect(others.map(error => EthereumProvider.isUnsupportedMethod(error))).toEqual([false, false, false, false])
    })
  })

  describe("isTransient", () => {
    it("is true for a server failure, a rate limit, a timeout and a dropped connection", () => {
      expect(EthereumProvider.isTransient(serverError("504 Gateway Timeout"))).toBe(true)
      expect(EthereumProvider.isTransient(serverError("429 Too Many Requests"))).toBe(true)
      expect(EthereumProvider.isTransient(ethers.makeError("request timeout", "TIMEOUT"))).toBe(true)
      expect(EthereumProvider.isTransient(connectionError(EthereumProvider.ConnectionFailure.ECONNRESET))).toBe(true)
    })

    it("is false for the node's answer", () => {
      expect(EthereumProvider.isTransient(serverError("413 Payload Too Large"))).toBe(false)
      expect(EthereumProvider.isTransient(ethers.makeError("query exceeds max block range 10000", "UNKNOWN_ERROR"))).toBe(false)
      expect(EthereumProvider.isTransient(Object.assign(new Error("execution reverted"), { code: "CALL_EXCEPTION" }))).toBe(false)
      expect(EthereumProvider.isTransient(new Error("query returned more than 10000 results"))).toBe(false)
      expect(EthereumProvider.isTransient(undefined)).toBe(false)
    })
  })

  describe("withoutUrl", () => {
    it("keeps the status and the start of the body, with any key the body echoes redacted", async () => {
      const { provider } = node([403], { body: `No access to /v1/rpc/${Key}. ${"x".repeat(500)}` }),
        { info, message } = await failureOf(provider.getStorage(Address, 0))
      expect(info.responseStatus).toBe("403 Failed")
      expect(info.responseBody).toContain(`No access to /v1/rpc/${EthereumProvider.RedactedText}.`)
      expect(info.responseBody).toHaveLength(EthereumProvider.MaxBodyLength)
      expect(message).not.toContain(Key)
    })

    it("redacts a key the body escapes or a query holds", () => {
      const error = ethers.makeError("server response", "SERVER_ERROR", {
          request: KeyedUrl,
          info: { responseStatus: "404 Not Found", responseBody: "/v2?a=1&amp;apikey=secret-value" }
        }),
        shown = EthereumProvider.withoutUrl(error, "https://rpc.example/v2?a=1&apikey=secret-value") as ethers.ServerError
      expect(shown.info.responseBody).toBe(`/v2?a=1&amp;apikey=${EthereumProvider.RedactedText}`)
    })

    it("returns any other failure as it is", () => {
      const error = connectionError(EthereumProvider.ConnectionFailure.ETIMEDOUT)
      expect(EthereumProvider.withoutUrl(error, KeyedUrl)).toBe(error)
    })
  })
})
