import { ExplorerCommand } from "@wireio/explorer-tool-cli"

describe("ExplorerCommand", () => {
  it("names each command by itself", () => {
    expect(Object.entries(ExplorerCommand).every(([key, value]) => key === value)).toBe(true)
    expect(Object.values(ExplorerCommand)).toEqual([
      "state",
      "history",
      "tx",
      "contracts",
      "activity",
      "inspect",
      "trace",
      "staking",
      "completion"
    ])
  })
})
