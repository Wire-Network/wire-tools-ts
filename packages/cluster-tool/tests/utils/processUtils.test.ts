import ChildProcess from "node:child_process"
import Os from "node:os"
import { processCommandBasename } from "@wireio/cluster-tool/utils"

describe("Darwin process identity", () => {
  beforeEach(() => {
    jest.spyOn(Os, "platform").mockReturnValue("darwin")
  })
  afterEach(() => jest.restoreAllMocks())

  it.each([
    ["S+   /a path with spaces/solana-test-validator", "solana-test-validator"],
    ["Z    anvil", ""],
    ["S    (node)", ""],
    ["S    /a path/(node)", "(node)"],
    ["", ""],
    ["incomplete", ""]
  ])("reads only a live executable from %j", (row, executable) => {
    jest.spyOn(ChildProcess, "execFileSync").mockReturnValue(row)
    expect(processCommandBasename(process.pid)).toBe(executable)
  })

  it("leaves an unreadable process unidentified", () => {
    jest.spyOn(ChildProcess, "execFileSync").mockImplementation(() => {
      throw new Error("ps unavailable")
    })
    expect(processCommandBasename(process.pid)).toBe("")
  })

  it("never queries a process group", () => {
    const query = jest.spyOn(ChildProcess, "execFileSync")
    expect(processCommandBasename(0)).toBe("")
    expect(processCommandBasename(-1)).toBe("")
    expect(query).not.toHaveBeenCalled()
  })
})
