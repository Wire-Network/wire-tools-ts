import { TextTable, TextTableAlign } from "@wireio/explorer-shared"

const Bold = (text: string): string => `\u001b[1m${text}\u001b[22m`

describe("TextTable", () => {
  it("aligns each column to its widest cell, right-aligned columns to the right, trimming each line", () => {
    expect(
      TextTable.render(
        [{ header: "NAME" }, { header: "AMOUNT", align: TextTableAlign.right }, { header: "NOTE" }],
        [
          ["alpha", "1.5", ""],
          ["b", "1234.5", "late"]
        ]
      )
    ).toEqual(["NAME   AMOUNT  NOTE", "alpha     1.5", "b      1234.5  late"])
  })

  it("leaves out a column marked omit-empty when no row fills it", () => {
    expect(
      TextTable.render(
        [{ header: "NAME" }, { header: "QUEUE", omitEmpty: true }, { header: "X" }],
        [["a", "", "1"]]
      )
    ).toEqual(["NAME  X", "a     1"])
  })

  it("measures cells without their colour codes and styles the header line", () => {
    expect(TextTable.render([{ header: "S" }, { header: "T" }], [[Bold("ok"), "x"]], { header: Bold })).toEqual([
      Bold("S   T"),
      `${Bold("ok")}  x`
    ])
    expect(TextTable.width(Bold("abc"))).toBe(3)
  })

  it("renders nothing for no rows", () => {
    expect(TextTable.render([{ header: "NAME" }], [])).toEqual([])
  })
})
