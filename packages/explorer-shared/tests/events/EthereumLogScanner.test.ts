import { createEthereumLogScannerDefaultOptions, EthereumLogScanner, type EthereumLog } from "@wireio/explorer-shared"
import { ethers } from "ethers"

import { createAddress, createLog, type GetLogsFilter } from "./eventFixtures.js"

/** One recorded `eth_getLogs` request. */
interface Request {
  addresses: string[]
  from: number
  to: number
}

/** A node over fixed logs and the requests it received. */
interface NodeFixture {
  provider: ethers.JsonRpcProvider
  requests: Request[]
}

/** A node answering `eth_getLogs` with `answer`, recording each request. */
function createNode(answer: (request: Request) => EthereumLog[]): NodeFixture {
  const requests: Request[] = [],
    provider = {
      send: jest.fn(async (method: string, [filter]: [GetLogsFilter]) => {
        expect(method).toBe(EthereumLogScanner.GetLogsMethod)
        const request = { addresses: filter.address, from: Number(filter.fromBlock), to: Number(filter.toBlock) }
        requests.push(request)
        return answer(request)
      })
    } as unknown as ethers.JsonRpcProvider
  return { provider, requests }
}

describe("EthereumLogScanner", () => {
  it("defaults to publicnode's limits", () => {
    expect(createEthereumLogScannerDefaultOptions()).toEqual({
      maxAddresses: 10,
      maxBlockRange: 50_000,
      minBlockRange: 500,
      transientAttempts: 5,
      transientDelayMs: 2_000
    })
  })

  it("names at most maxAddresses addresses per request, once each, in lower case", async () => {
    const addresses = Array.from({ length: 11 }, (_unused, index) => createAddress(index + 1)),
      { provider, requests } = createNode(() => [])
    await new EthereumLogScanner(provider).scan([...addresses, addresses[0].toUpperCase().replace("0X", "0x")], 1, 2)
    expect(requests.map(({ addresses: named }) => named.length)).toEqual([10, 1])
  })

  it("reads a long range in slices, returning the logs in chain order", async () => {
    const address = createAddress(1),
      { provider, requests } = createNode(({ from }) => [createLog(address, from + 1, 1), createLog(address, from, 0)]),
      logs = await new EthereumLogScanner(provider, { maxBlockRange: 100 }).scan([address], 1, 250)
    expect(requests.map(({ from, to }) => [from, to])).toEqual([
      [1, 100],
      [101, 200],
      [201, 250]
    ])
    expect(logs.map(EthereumLogScannerBlock)).toEqual([1, 2, 101, 102, 201, 202])
  })

  it("halves a refused span, then asks every later window within that limit", async () => {
    const address = createAddress(1),
      { provider, requests } = createNode(({ from, to }) => {
        if (to - from + 1 > 100) throw new Error("query returned more than 10000 results")
        return []
      }),
      scanner = new EthereumLogScanner(provider, { maxBlockRange: 400, minBlockRange: 50 })
    expect(scanner.blockRangeLimit).toBe(400)
    await scanner.scan([address], 1, 300)
    expect(requests.map(({ from, to }) => [from, to])).toEqual([
      [1, 300],
      [1, 150],
      [1, 75],
      [76, 150],
      [151, 225],
      [226, 300]
    ])
    expect(scanner.blockRangeLimit).toBe(75)
  })

  it("never halves below the narrowest range", async () => {
    const { provider, requests } = createNode(({ from, to }) => {
        if (to - from + 1 > 60) throw new Error("block range too wide")
        return []
      }),
      scanner = new EthereumLogScanner(provider, { maxBlockRange: 100, minBlockRange: 50 })
    await scanner.scan([createAddress(1)], 1, 120)
    expect(requests.map(({ from, to }) => [from, to])).toEqual([
      [1, 100],
      [1, 50],
      [51, 100],
      [101, 120]
    ])
    expect(scanner.blockRangeLimit).toBe(50)
  })

  it("keeps what it learned for the next address group and the next scan", async () => {
    const addresses = Array.from({ length: 3 }, (_unused, index) => createAddress(index + 1)),
      { provider, requests } = createNode(({ from, to }) => {
        if (to - from + 1 > 100) throw new Error("block range too wide")
        return []
      }),
      scanner = new EthereumLogScanner(provider, { maxAddresses: 2, maxBlockRange: 200, minBlockRange: 50 })
    await scanner.scan(addresses, 1, 200)
    await scanner.scan([addresses[0]], 201, 300)
    expect(requests.map(({ addresses: named, from, to }) => [named.length, from, to])).toEqual([
      [2, 1, 200],
      [2, 1, 100],
      [2, 101, 200],
      [1, 1, 100],
      [1, 101, 200],
      [1, 201, 300]
    ])
  })

  it("yields each answered request with its address group and blocks", async () => {
    const [first, second] = [createAddress(1), createAddress(2)],
      { provider } = createNode(({ addresses, from }) => addresses.map(address => createLog(address, from, 0))),
      scanner = new EthereumLogScanner(provider, { maxAddresses: 1, maxBlockRange: 100 }),
      windows: EthereumLogScanner.Window[] = []
    for await (const window of scanner.windows([first, second], 1, 150)) windows.push(window)
    expect(windows.map(({ addresses, fromBlock, toBlock, logs }) => [addresses, fromBlock, toBlock, logs.length])).toEqual([
      [[first], 1, 100, 1],
      [[first], 101, 150, 1],
      [[second], 1, 100, 1],
      [[second], 101, 150, 1]
    ])
  })

  it("fails at the narrowest range, naming the blocks and keeping the refusal", async () => {
    const { provider } = createNode(() => {
      throw new Error("rate limited")
    })
    await expect(new EthereumLogScanner(provider, { maxBlockRange: 100, minBlockRange: 50 }).scan([createAddress(1)], 1, 100)).rejects.toMatchObject({
      message: expect.stringContaining("eth_getLogs refused blocks 1-50 even at 50 blocks"),
      cause: expect.objectContaining({ message: "rate limited" })
    })
  })

  it("tries a request again while the node fails transiently, without narrowing the range", async () => {
    let failures = 2
    const { provider, requests } = createNode(() => {
        if (failures-- > 0) throw gatewayTimeout()
        return []
      }),
      scanner = new EthereumLogScanner(provider, { maxBlockRange: 100, transientDelayMs: 0 })
    await scanner.scan([createAddress(1)], 1, 100)
    expect(requests.map(({ from, to }) => [from, to])).toEqual([
      [1, 100],
      [1, 100],
      [1, 100]
    ])
    expect(scanner.blockRangeLimit).toBe(100)
  })

  it("fails after its transient tries, naming the blocks and keeping the last failure, its limit unchanged", async () => {
    const { provider, requests } = createNode(() => {
        throw gatewayTimeout()
      }),
      scanner = new EthereumLogScanner(provider, { maxBlockRange: 100, minBlockRange: 50, transientAttempts: 3, transientDelayMs: 0 })
    await expect(scanner.scan([createAddress(1)], 1, 100)).rejects.toMatchObject({
      message: expect.stringContaining("eth_getLogs 1-100 failed 3 times"),
      cause: expect.objectContaining({ code: "SERVER_ERROR" })
    })
    expect(requests).toHaveLength(3)
    expect(scanner.blockRangeLimit).toBe(100)
  })

  it("asks nothing for an empty range", async () => {
    const { provider, requests } = createNode(() => [])
    await expect(new EthereumLogScanner(provider).scan([createAddress(1)], 10, 9)).resolves.toEqual([])
    expect(requests).toEqual([])
  })

  describe("isTransient", () => {
    it("is true for a server failure, a rate limit, a timeout and a dropped connection", () => {
      expect(EthereumLogScanner.isTransient(gatewayTimeout())).toBe(true)
      expect(EthereumLogScanner.isTransient(serverError("429 Too Many Requests"))).toBe(true)
      expect(EthereumLogScanner.isTransient(ethers.makeError("request timeout", "TIMEOUT"))).toBe(true)
      expect(EthereumLogScanner.isTransient(Object.assign(new Error("socket hang up"), { code: EthereumLogScanner.ConnectionFailure.ECONNRESET }))).toBe(
        true
      )
    })

    it("is false for the node refusing the request", () => {
      expect(EthereumLogScanner.isTransient(serverError("413 Payload Too Large"))).toBe(false)
      expect(EthereumLogScanner.isTransient(ethers.makeError("query exceeds max block range 10000", "UNKNOWN_ERROR"))).toBe(false)
      expect(EthereumLogScanner.isTransient(new Error("query returned more than 10000 results"))).toBe(false)
      expect(EthereumLogScanner.isTransient(undefined)).toBe(false)
    })
  })

  it("spells block numbers as JSON-RPC quantities", () => {
    expect(EthereumLogScanner.toQuantity(3_780_844)).toBe("0x39b0ec")
  })
})

/** A log's block number. */
function EthereumLogScannerBlock(entry: EthereumLog): number {
  return Number(entry.blockNumber)
}

/** The failure an HTTP gateway timeout gives through ethers. */
function gatewayTimeout(): ethers.ServerError {
  return serverError("504 Gateway Timeout")
}

/** The failure an HTTP answer with `responseStatus` gives through ethers. */
function serverError(responseStatus: string): ethers.ServerError {
  return ethers.makeError("server response", "SERVER_ERROR", { request: new ethers.FetchRequest("https://rpc.example"), info: { responseStatus } })
}
