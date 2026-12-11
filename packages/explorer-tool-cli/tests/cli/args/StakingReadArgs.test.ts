import { LiqEthReader, NetworkContractRegistry } from "@wireio/explorer-shared"
import { applyStakingReadArgs, ExplorerUsageError, toStakingReadOptions } from "@wireio/explorer-tool-cli"

import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("StakingReadArgs", () => {
  it("registers --block, --refresh and --concurrency, naming their defaults", () => {
    const { argv, options } = createYargsRecorder()
    applyStakingReadArgs(argv)
    expect(options.get("block")).toMatchObject({ type: "string" })
    expect(options.get("block").describe).toContain(`${NetworkContractRegistry.PinDepth} below the latest`)
    expect(options.get("refresh")).toMatchObject({ type: "boolean" })
    expect(options.get("concurrency").describe).toContain(`default ${LiqEthReader.DefaultConcurrency}`)
  })

  it("maps the flags to the read and the cache refresh", () => {
    expect(toStakingReadOptions({ block: "777", concurrency: 2, refresh: true })).toEqual({ block: 777, read: { concurrency: 2 }, refresh: true })
  })

  it("reads the first block when it is named", () => {
    expect(toStakingReadOptions({ block: "0" }).block).toBe(0)
  })

  it.each(["", "-1", "1.5", "1e3", "0x10", "latest", "1 2", String(Number.MAX_SAFE_INTEGER + 1)])("refuses block %j", block => {
    const read = () => toStakingReadOptions({ block })
    expect(read).toThrow(ExplorerUsageError)
    expect(read).toThrow(`--block must be a whole number of at least 0, got "${block}"`)
  })

  it.each([Number.NaN, 0, -1, 1.5])("refuses a concurrency of %p", concurrency => {
    const read = () => toStakingReadOptions({ concurrency })
    expect(read).toThrow(ExplorerUsageError)
    expect(read).toThrow(`--concurrency must be a whole number of at least 1, got ${concurrency}`)
  })

  it("leaves the block to the registry and the concurrency to the reader, and keeps the cache, when not given", () => {
    expect(toStakingReadOptions({})).toEqual({ block: undefined, read: { concurrency: undefined }, refresh: false })
  })
})
