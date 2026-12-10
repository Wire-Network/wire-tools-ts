import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { fileUtils } from "@wireio/explorer-shared"
import { Logger } from "@wireio/shared"

describe("fileUtils", () => {
  let directory: string, file: string

  beforeEach(() => {
    directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-files-"))
    file = Path.join(directory, "nested", "lines.jsonl")
  })

  afterEach(() => {
    jest.restoreAllMocks()
    Fs.rmSync(directory, { recursive: true, force: true })
  })

  /** Leave `text` in the file, as a writer that died would. */
  function leave(text: string): void {
    Fs.mkdirSync(Path.dirname(file), { recursive: true })
    Fs.writeFileSync(file, text)
  }

  describe("readLines", () => {
    it("gives the lines of a file, and none when there is no such file", () => {
      expect(fileUtils.readLines(file)).toEqual([])
      leave("one\n\ntwo\n")
      expect(fileUtils.readLines(file)).toEqual(["one", "two"])
      leave("")
      expect(fileUtils.readLines(file)).toEqual([])
    })

    it("leaves out a last line that was never finished", () => {
      leave('one\n{"tw')
      expect(fileUtils.readLines(file)).toEqual(["one"])
      leave('{"on')
      expect(fileUtils.readLines(file)).toEqual([])
    })
  })

  describe("appendLines", () => {
    it("appends lines, creating the file and its directory", () => {
      fileUtils.appendLines(file, ["one", "two"])
      fileUtils.appendLines(file, ["three"])
      expect(Fs.readFileSync(file, "utf8")).toBe("one\ntwo\nthree\n")
    })

    it("creates nothing for no lines", () => {
      fileUtils.appendLines(file, [])
      expect(Fs.existsSync(Path.dirname(file))).toBe(false)
    })

    it("removes a last line that was never finished first, with a warning", () => {
      const record = jest.spyOn(Logger.prototype, "log")
      leave('one\n{"tw')
      fileUtils.appendLines(file, ["two"])
      expect(Fs.readFileSync(file, "utf8")).toBe("one\ntwo\n")
      expect(record.mock.calls.filter(([level, message]) => level === "warn" && String(message).includes("never finished"))).toHaveLength(1)
      leave('{"on')
      fileUtils.appendLines(file, ["one"])
      expect(Fs.readFileSync(file, "utf8")).toBe("one\n")
    })
  })

  describe("replace", () => {
    it("writes a whole file, creating its directory, and leaves nothing else beside it", () => {
      fileUtils.replace(file, "first")
      fileUtils.replace(file, "second")
      expect(Fs.readFileSync(file, "utf8")).toBe("second")
      expect(Fs.readdirSync(Path.dirname(file))).toEqual([Path.basename(file)])
    })

    it("keeps what the file held when the new text cannot be written in full", () => {
      fileUtils.replace(file, "first")
      const write = Fs.writeFileSync
      jest.spyOn(Fs, "writeFileSync").mockImplementationOnce(target => {
        write(target, "sec")
        throw new Error("disk full")
      })
      expect(() => fileUtils.replace(file, "second")).toThrow("disk full")
      expect(Fs.readFileSync(file, "utf8")).toBe("first")
    })
  })
})
