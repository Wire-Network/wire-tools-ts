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

  describe("readText", () => {
    it("gives a file's text, and none when there is no such file", () => {
      expect(fileUtils.readText(file).isNone()).toBe(true)
      leave("one\ntwo")
      expect(fileUtils.readText(file).getOrThrow()).toBe("one\ntwo")
      leave("")
      expect(fileUtils.readText(file).getOrThrow()).toBe("")
    })

    it("fails on one it cannot read, with the failure's own code", () => {
      expect(() => fileUtils.readText(directory)).toThrow(expect.objectContaining({ code: "EISDIR" }))
    })

    it("reads the file whatever a check for it says", () => {
      leave("one\n")
      jest.spyOn(Fs, "existsSync").mockReturnValue(false)
      expect(fileUtils.readText(file).getOrThrow()).toBe("one\n")
    })
  })

  describe("readNames", () => {
    it("gives the names in a directory, and none when there is no such directory", () => {
      expect(fileUtils.readNames(Path.dirname(file))).toEqual([])
      leave("one\n")
      expect(fileUtils.readNames(Path.dirname(file))).toEqual([Path.basename(file)])
    })

    it("fails on one it cannot read, with the failure's own code", () => {
      leave("one\n")
      expect(() => fileUtils.readNames(file)).toThrow(expect.objectContaining({ code: "ENOTDIR" }))
    })

    it("reads the directory whatever a check for it says", () => {
      leave("one\n")
      jest.spyOn(Fs, "existsSync").mockReturnValue(false)
      expect(fileUtils.readNames(Path.dirname(file))).toEqual([Path.basename(file)])
    })
  })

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

  it("does not take the lines of a file it cannot read for none", () => {
    expect(() => fileUtils.readLines(directory)).toThrow(expect.objectContaining({ code: "EISDIR" }))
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

  describe("appendLines, of a file that holds much already", () => {
    const { TailChunkBytes } = fileUtils

    /** How many bytes of files are read while something runs. */
    function bytesReadBy(section: () => void): number {
      const { readSync, readFileSync } = Fs
      let bytes = 0
      jest.spyOn(Fs, "readSync").mockImplementation(((...args: Parameters<typeof Fs.readSync>) => {
        const count = readSync(...args)
        bytes += count
        return count
      }) as typeof Fs.readSync)
      jest.spyOn(Fs, "readFileSync").mockImplementation(((...args: Parameters<typeof Fs.readFileSync>) => {
        const content = readFileSync(...args)
        bytes += content.length
        return content
      }) as typeof Fs.readFileSync)
      section()
      jest.restoreAllMocks()
      return bytes
    }

    it("reads one byte for each append when the last line was finished", () => {
      const lines = Array.from({ length: 64 }, (_line, position) => `${position}`.padEnd(1_023, "."))
      fileUtils.appendLines(file, [lines[0]])
      expect(bytesReadBy(() => lines.slice(1).forEach(line => fileUtils.appendLines(file, [line])))).toBe(lines.length - 1)
      expect(fileUtils.readLines(file)).toEqual(lines)
    })

    it("reads no further back than the last line break when the last line was not finished", () => {
      const finished = `${"x".repeat(8 * TailChunkBytes)}\n`
      leave(`${finished}unfinished`)
      expect(bytesReadBy(() => fileUtils.appendLines(file, ["next"]))).toBeLessThanOrEqual(TailChunkBytes + 1)
      expect(Fs.readFileSync(file, "utf8")).toBe(`${finished}next\n`)
    })

    it.each([-2, -1, 0, 1, 2].flatMap(offset => [1, 3].map(chunks => chunks * TailChunkBytes + offset)))(
      "removes an unfinished line of %i bytes, whole, and nothing before it",
      length => {
        const finished = "one\n\nt\u00e9\u20acwo\n"
        leave(`${finished}${"x".repeat(length)}`)
        fileUtils.appendLines(file, ["three"])
        expect(Fs.readFileSync(file, "utf8")).toBe(`${finished}three\n`)
        leave("x".repeat(length))
        fileUtils.appendLines(file, ["one"])
        expect(Fs.readFileSync(file, "utf8")).toBe("one\n")
      }
    )

    it("changes nothing when it cannot read the end of the file", () => {
      leave("one\ntw")
      jest.spyOn(Fs, "readSync").mockImplementation(() => {
        throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" })
      })
      expect(() => fileUtils.appendLines(file, ["two"])).toThrow("EIO")
      jest.restoreAllMocks()
      jest.spyOn(Fs, "readSync").mockReturnValue(0)
      expect(() => fileUtils.appendLines(file, ["two"])).toThrow("could not be read in full")
      jest.restoreAllMocks()
      expect(Fs.readFileSync(file, "utf8")).toBe("one\ntw")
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
