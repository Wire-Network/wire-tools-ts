import { OutputFormat } from "@wireio/explorer-shared"
import { applyOutputArgs, toOutputOptions, toStreamOutputOptions, toStreamText } from "@wireio/explorer-tool-cli"

import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("OutputArgs", () => {
  it("registers --json, --color and --full as booleans", () => {
    const { argv, options } = createYargsRecorder()
    expect(applyOutputArgs(argv)).toBe(argv)
    expect([...options.keys()]).toEqual(["json", "color", "full"])
    expect([...options.values()].every(option => option.type === "boolean")).toBe(true)
  })

  it("prints coloured text on a terminal, plain text elsewhere", () => {
    expect(toOutputOptions({}, true)).toEqual({
      format: OutputFormat.text,
      render: { color: true, fullValues: false }
    })
    expect(toOutputOptions({}, false).render.color).toBe(false)
    expect(toOutputOptions({ color: true, full: true }, false).render).toEqual({ color: true, fullValues: true })
  })

  it("never colours JSON", () => {
    expect(toOutputOptions({ json: true, color: true }, true)).toEqual({
      format: OutputFormat.json,
      render: { color: false, fullValues: false }
    })
  })

  it("writes a stream's JSON one document per line", () => {
    expect(toStreamOutputOptions({ json: true }, true)).toEqual({
      format: OutputFormat.json,
      render: { color: false, fullValues: false, pretty: false }
    })
    expect(toStreamOutputOptions({}, true).render).toEqual({ color: true, fullValues: false, pretty: false })
  })

  it("keeps a stream's text blocks apart and its JSON lines as they are", () => {
    expect(toStreamText(OutputFormat.text, "block")).toBe("block\n")
    expect(toStreamText(OutputFormat.json, '{"id":1}')).toBe('{"id":1}')
  })
})
