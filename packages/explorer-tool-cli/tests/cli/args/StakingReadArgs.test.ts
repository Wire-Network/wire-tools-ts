import { LiqEthReader } from "@wireio/explorer-shared"
import { applyStakingReadArgs, toStakingReadOptions } from "@wireio/explorer-tool-cli"

import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("StakingReadArgs", () => {
  it("registers --block, --refresh and --concurrency, naming their defaults", () => {
    const { argv, options } = createYargsRecorder()
    applyStakingReadArgs(argv)
    expect(options.get("block")).toMatchObject({ type: "number" })
    expect(options.get("block").describe).toContain(`${LiqEthReader.PinDepth} below the latest`)
    expect(options.get("refresh")).toMatchObject({ type: "boolean" })
    expect(options.get("concurrency").describe).toContain(`default ${LiqEthReader.DefaultConcurrency}`)
  })

  it("maps the flags to the read and the cache refresh", () => {
    expect(toStakingReadOptions({ block: 777, concurrency: 2, refresh: true })).toEqual({ read: { block: 777, concurrency: 2 }, refresh: true })
  })

  it("leaves the block and concurrency to the reader, and keeps the cache, when not given", () => {
    expect(toStakingReadOptions({})).toEqual({ read: { block: undefined, concurrency: undefined }, refresh: false })
  })
})
