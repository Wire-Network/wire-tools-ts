import { ExplorerUsageError } from "@wireio/explorer-tool-cli"
import { NestedError } from "@wireio/shared"

describe("ExplorerUsageError", () => {
  it("is a NestedError carrying the usage message", () => {
    const error = new ExplorerUsageError("Missing required argument: rpc")
    expect(error).toBeInstanceOf(NestedError)
    expect(error.message).toContain("Missing required argument: rpc")
  })
})
