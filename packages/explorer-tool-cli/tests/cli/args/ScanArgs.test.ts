import { applyScanArgs, ExplorerUsageError, toScanOptions } from "@wireio/explorer-tool-cli"

import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("ScanArgs", () => {
  it("registers the scan flags", () => {
    const { argv, options } = createYargsRecorder()
    expect(applyScanArgs(argv)).toBe(argv)
    expect([...options.keys()]).toEqual(["direct-only", "include-onblock", "poll-ms"])
    expect(options.get("poll-ms")?.type).toBe("number")
  })

  it("maps the flags to activity options, leaving the unset ones unset", () => {
    expect(toScanOptions({ directOnly: true, pollMs: 500 })).toEqual({
      directOnly: true,
      includeOnblock: undefined,
      pollIntervalMs: 500
    })
    expect(toScanOptions({})).toEqual({ directOnly: undefined, includeOnblock: undefined, pollIntervalMs: undefined })
  })

  it.each([Number.NaN, 0, -1])("refuses to poll every %p milliseconds", pollMs => {
    expect(() => toScanOptions({ pollMs })).toThrow(ExplorerUsageError)
    expect(() => toScanOptions({ pollMs })).toThrow(`--poll-ms must be a whole number of at least 1, got ${pollMs}`)
  })
})
