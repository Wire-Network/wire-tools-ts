import { EthereumLog, EthereumLogCodec } from "@wireio/explorer-shared"

import { createAddress, createLog } from "./eventFixtures.js"

describe("EthereumLog", () => {
  const address = createAddress(1)

  it("reads a log's block and identity", () => {
    const entry = createLog(address, 26, 3)
    expect(EthereumLog.blockOf(entry)).toBe(26)
    expect(EthereumLog.keyOf(entry)).toBe(`${entry.transactionHash}:3`)
  })

  it("orders logs by block and position, keeping each once", () => {
    const first = createLog(address, 10, 0),
      second = createLog(address, 10, 2),
      third = createLog(address, 12, 0)
    expect(EthereumLog.ordered([third, second, first, second])).toEqual([first, second, third])
  })

  it("round-trips a log through its codec and refuses a malformed one", () => {
    const entry = createLog(address, 5)
    expect(EthereumLogCodec.deserialize(EthereumLogCodec.serializeCompact(entry))).toEqual(entry)
    expect(() => EthereumLogCodec.deserialize(JSON.stringify({ ...entry, blockNumber: 5 }))).toThrow()
  })
})
