import {
  applyWindowArgs,
  InstantFlag,
  InstantFlags,
  InstantSpellings,
  joinRelativeInstants,
  toTimeWindowOptions,
  UtcInstantSpellings,
  WindowFlag
} from "@wireio/explorer-tool-cli"

import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("WindowArgs", () => {
  it("registers --from, --to and --for", () => {
    const { argv, options } = createYargsRecorder()
    expect(applyWindowArgs(argv)).toBe(argv)
    expect([...options.keys()]).toEqual([WindowFlag.From, WindowFlag.To, WindowFlag.For])
    expect([WindowFlag.From, WindowFlag.To, WindowFlag.For]).toEqual(["from", "to", "for"])
    expect(InstantFlags).toEqual([WindowFlag.From, WindowFlag.To, InstantFlag.At])
    expect(InstantFlag.At).toBe("at")
    expect(UtcInstantSpellings).toContain("(UTC)")
    expect(options.get("from").describe).toContain(InstantSpellings)
  })

  it("joins a relative instant to the flag before it, so it is not read as short flags", () => {
    expect(joinRelativeInstants(["activity", "--from", "-10m", "--to", "-1h30m", "-d", "/tmp/c"])).toEqual([
      "activity",
      "--from=-10m",
      "--to=-1h30m",
      "-d",
      "/tmp/c"
    ])
    expect(joinRelativeInstants(["history", "--from", "+5m"])).toEqual(["history", "--from=+5m"])
    expect(joinRelativeInstants(["staking", "submittal", "--at", "-2h"])).toEqual(["staking", "submittal", "--at=-2h"])
  })

  it("leaves every other argument alone", () => {
    const argv = ["history", "--from", "18:35", "--to", "now", "--for", "5m", "-10m", "--chain", "-1m", "--from"]
    expect(joinRelativeInstants(argv)).toEqual(argv)
    expect(joinRelativeInstants([])).toEqual([])
  })

  it("maps --for to the window's duration", () => {
    expect(toTimeWindowOptions({ from: "18:35", to: "18:45" })).toEqual({ from: "18:35", to: "18:45", duration: undefined })
    expect(toTimeWindowOptions({ for: "5m" })).toEqual({ from: undefined, to: undefined, duration: "5m" })
  })
})
