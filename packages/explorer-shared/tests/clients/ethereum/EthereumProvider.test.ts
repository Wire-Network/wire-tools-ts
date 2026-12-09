import { EthereumProvider } from "@wireio/explorer-shared"
import { ethers } from "ethers"
import { identity } from "lodash"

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
}

/** A node met with `outcomes`, then answering. */
function createNode(outcomes: Outcome[], options: NodeFixtureOptions = {}): NodeFixture {
  const { attempts = 3, body = "<html>timeout</html>", error } = options,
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
    const answers = batch.map(({ id }) => ({ jsonrpc: "2.0", id, ...(error == null ? { result: Word } : { error }) }))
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

  it("asks the node for its chain id only when it is not told", async () => {
    const told = node([])
    await expect(told.provider.getNetwork()).resolves.toMatchObject({ chainId: BigInt(ChainId) })
    expect(told.requests).toEqual([])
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
