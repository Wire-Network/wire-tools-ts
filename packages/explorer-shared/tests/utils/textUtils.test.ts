import { textUtils } from "@wireio/explorer-shared"

describe("textUtils", () => {
  it("escapes a character by its code", () => {
    expect(textUtils.escapeCode("\x1b")).toBe("\\u001b")
    expect(textUtils.escapeCode("‮")).toBe("\\u202e")
  })

  it("escapes every control character of a string, and leaves the rest of it", () => {
    expect(textUtils.escapeControls("\x1b[2J\x1b[1;1Hone\r\n\ttwo\x07\x7f\x9b31m")).toBe(
      "\\u001b[2J\\u001b[1;1Hone\\r\\n\\ttwo\\u0007\\u007f\\u009b31m"
    )
    expect(textUtils.escapeControls("‮evil⁩")).toBe("\\u202eevil\\u2069")
    expect(textUtils.escapeControls("naïve · 5 → 6 … 日本")).toBe("naïve · 5 → 6 … 日本")
  })

  it("leaves an escaped string as it is", () => {
    const escaped = textUtils.escapeControls("\x1b[31m\n")
    expect(textUtils.escapeControls(escaped)).toBe(escaped)
  })

  it("escapes the strings of a value at any depth, its keys too, and leaves every other value", () => {
    const time = new Date(),
      value = { "ke\ny": ["a\x1b", { deep: "\r" }], time, amount: 5n, count: 3, flag: true, none: null as string, absent: undefined as string },
      before = structuredClone(value)
    expect(textUtils.printable(value)).toEqual({
      "ke\\ny": ["a\\u001b", { deep: "\\r" }],
      time,
      amount: 5n,
      count: 3,
      flag: true,
      none: null,
      absent: undefined
    })
    expect(textUtils.printable(value).time).toBe(time)
    expect(value).toEqual(before)
  })
})
