import { OutsideDirectoryError } from "@wireio/explorer-shared"

describe("OutsideDirectoryError", () => {
  it("is an error told from the file system's", () => {
    const error = new OutsideDirectoryError("../a is not a file under /out")
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toBe("../a is not a file under /out")
    expect(Object.assign(new Error("EIO: i/o error"), { code: "EIO" })).not.toBeInstanceOf(OutsideDirectoryError)
  })
})
