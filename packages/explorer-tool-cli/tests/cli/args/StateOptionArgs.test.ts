import { OutputFormat } from "@wireio/explorer-shared"
import { applyStateOptionArgs, ExplorerUsageError, StateOptionKeys, toStateOptions, toStateOutputOptions } from "@wireio/explorer-tool-cli"

import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("StateOptionArgs", () => {
  it("registers one flag per state option, then the empty-slot flag", () => {
    const { argv, options } = createYargsRecorder()
    expect(applyStateOptionArgs(argv)).toBe(argv)
    expect([...options.keys()]).toEqual([...StateOptionKeys, "empty-slots"])
    expect(options.get("limit")?.type).toBe("number")
    expect(options.get("empty-slots")?.type).toBe("boolean")
  })

  it("keeps only the state options of the parsed flags", () => {
    const parsed = { table: "epochstate", limit: 2, json: true, emptySlots: true }
    expect(toStateOptions(parsed)).toEqual({ table: "epochstate", limit: 2 })
    expect(toStateOptions({})).toEqual({})
  })

  it.each([Number.NaN, 0, -1])("refuses a limit of %p", limit => {
    expect(() => toStateOptions({ limit })).toThrow(ExplorerUsageError)
    expect(() => toStateOptions({ limit })).toThrow(`--limit must be a whole number of at least 1, got ${limit}`)
  })

  it("prints the used slots unless the flags ask for every slot", () => {
    const output = { format: OutputFormat.text, render: { color: true, fullValues: false } }
    expect(toStateOutputOptions(output, {})).toEqual({ ...output, render: { ...output.render, emptySlots: false } })
    expect(toStateOutputOptions(output, { emptySlots: true }).render.emptySlots).toBe(true)
    expect(output.render).toEqual({ color: true, fullValues: false })
  })
})
