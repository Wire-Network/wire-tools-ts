import { createEthereumLogScannerDefaultOptions, EthereumLogScanner, type EthereumLog } from "@wireio/explorer-shared"
import type { ethers } from "ethers"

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
    expect(createEthereumLogScannerDefaultOptions()).toEqual({ maxAddresses: 10, maxBlockRange: 50_000, minBlockRange: 500 })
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

  it("halves a refused range and widens it again after a success", async () => {
    const address = createAddress(1),
      { provider, requests } = createNode(({ from, to }) => {
        if (to - from + 1 > 100) throw new Error("query returned more than 10000 results")
        return []
      })
    await new EthereumLogScanner(provider, { maxBlockRange: 200, minBlockRange: 50 }).scan([address], 1, 300)
    expect(requests.map(({ from, to }) => [from, to])).toEqual([
      [1, 200],
      [1, 100],
      [101, 300],
      [101, 200],
      [201, 300]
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

  it("asks nothing for an empty range", async () => {
    const { provider, requests } = createNode(() => [])
    await expect(new EthereumLogScanner(provider).scan([createAddress(1)], 10, 9)).resolves.toEqual([])
    expect(requests).toEqual([])
  })

  it("spells block numbers as JSON-RPC quantities", () => {
    expect(EthereumLogScanner.toQuantity(3_780_844)).toBe("0x39b0ec")
  })
})

/** A log's block number. */
function EthereumLogScannerBlock(entry: EthereumLog): number {
  return Number(entry.blockNumber)
}
