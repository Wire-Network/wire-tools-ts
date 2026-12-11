import { assertWholeNumber, ExplorerUsageError } from "@wireio/explorer-tool-cli"

describe("assertWholeNumber", () => {
  it("returns a whole number from the minimum up, and a flag that was not given as it is", () => {
    expect(assertWholeNumber("last", 1, 1)).toBe(1)
    expect(assertWholeNumber("readings", 0, 0)).toBe(0)
    expect(assertWholeNumber("last", Number.MAX_SAFE_INTEGER, 1)).toBe(Number.MAX_SAFE_INTEGER)
    expect(assertWholeNumber("last", undefined, 1)).toBeUndefined()
  })

  it.each([Number.NaN, 0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1])("refuses %p where 1 is the least, as a usage error", value => {
    const check = () => assertWholeNumber("last", value, 1)
    expect(check).toThrow(ExplorerUsageError)
    expect(check).toThrow(`--last must be a whole number of at least 1, got ${value}`)
  })

  it("refuses a flag given twice, which yargs reads as a list", () => {
    expect(() => assertWholeNumber("last", [2, 3] as unknown as number, 1)).toThrow("--last must be a whole number of at least 1, got 2,3")
  })
})
