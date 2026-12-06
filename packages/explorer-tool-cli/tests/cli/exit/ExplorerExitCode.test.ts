import { ExplorerExitCode } from "@wireio/explorer-tool-cli"

describe("ExplorerExitCode", () => {
  it("documents the process exit codes", () => {
    expect(ExplorerExitCode.success).toBe(0)
    expect(ExplorerExitCode.failure).toBe(1)
    expect(ExplorerExitCode.usage).toBe(2)
    expect(ExplorerExitCode.interrupted).toBe(130)
  })
})
