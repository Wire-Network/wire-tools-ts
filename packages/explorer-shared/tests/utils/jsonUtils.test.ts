import { jsonUtils } from "@wireio/explorer-shared"

describe("jsonUtils", () => {
  const value = { amount: 12_345_678_901_234_567_890n, nested: [1n, "x", { flag: true }] }

  it("writes bigints as decimal strings and leaves everything else alone", () => {
    expect(jsonUtils.bigintReplacer("amount", 5n)).toBe("5")
    expect(jsonUtils.bigintReplacer("name", "x")).toBe("x")
    expect(jsonUtils.bigintReplacer("count", 3)).toBe(3)
  })

  it("spells a value as a pretty document ending in a newline", () => {
    const document = jsonUtils.toDocument(value)
    expect(document.endsWith("\n")).toBe(true)
    expect(document).toContain(`\n${" ".repeat(jsonUtils.PrettyIndent)}"amount": "12345678901234567890"`)
    expect(JSON.parse(document)).toEqual({ amount: "12345678901234567890", nested: ["1", "x", { flag: true }] })
  })

  it("spells a value as one JSON line", () => {
    const line = jsonUtils.toLine(value)
    expect(line).toBe('{"amount":"12345678901234567890","nested":["1","x",{"flag":true}]}\n')
  })
})
