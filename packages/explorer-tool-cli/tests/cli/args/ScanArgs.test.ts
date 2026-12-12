import { applyScanArgs, ExplorerUsageError, toScanOptions } from "@wireio/explorer-tool-cli"

import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("ScanArgs", () => {
  it("registers the scan flags", () => {
    const { argv, options } = createYargsRecorder()
    expect(applyScanArgs(argv)).toBe(argv)
    expect([...options.keys()]).toEqual(["direct-only", "include-onblock", "poll-ms", "concurrency"])
    expect(options.get("poll-ms")?.type).toBe("number")
    expect(options.get("concurrency")?.type).toBe("number")
  })

  it("maps the flags to activity options, leaving the unset ones unset", () => {
    expect(toScanOptions({ directOnly: true, pollMs: 500, concurrency: 8 })).toEqual({
      directOnly: true,
      includeOnblock: undefined,
      pollIntervalMs: 500,
      concurrency: 8
    })
    expect(toScanOptions({})).toEqual({
      directOnly: undefined,
      includeOnblock: undefined,
      pollIntervalMs: undefined,
      concurrency: undefined
    })
  })

  it.each([Number.NaN, 0, -1])("refuses to poll every %p milliseconds", pollMs => {
    expect(() => toScanOptions({ pollMs })).toThrow(ExplorerUsageError)
    expect(() => toScanOptions({ pollMs })).toThrow(`--poll-ms must be a whole number of at least 1, got ${pollMs}`)
  })

  it.each([Number.NaN, 0, 2.5])("refuses %p requests in flight", concurrency => {
    expect(() => toScanOptions({ concurrency })).toThrow(ExplorerUsageError)
    expect(() => toScanOptions({ concurrency })).toThrow(`--concurrency must be a whole number of at least 1, got ${concurrency}`)
  })
})
