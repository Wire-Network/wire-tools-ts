import { applyStateOptionArgs, StateOptionKeys, toStateOptions } from "@wireio/explorer-tool-cli"

import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("StateOptionArgs", () => {
  it("registers one flag per state option", () => {
    const { argv, options } = createYargsRecorder()
    expect(applyStateOptionArgs(argv)).toBe(argv)
    expect([...options.keys()]).toEqual([...StateOptionKeys])
    expect(options.get("limit")?.type).toBe("number")
  })

  it("keeps only the state options of the parsed flags", () => {
    const parsed = { table: "epochstate", limit: 2, json: true }
    expect(toStateOptions(parsed)).toEqual({ table: "epochstate", limit: 2 })
    expect(toStateOptions({})).toEqual({})
  })
})
