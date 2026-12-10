import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { StagedDirectory } from "@wireio/explorer-shared"

describe("StagedDirectory", () => {
  let rootPath: string, path: string

  beforeEach(() => {
    rootPath = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-staged-"))
    path = Path.join(rootPath, "out")
  })

  afterEach(() => Fs.rmSync(rootPath, { recursive: true, force: true }))

  /** A file's content. */
  function read(file: string): string {
    return Fs.readFileSync(Path.join(path, file), "utf8")
  }

  /** Every file under the directory, as paths under it, sorted. */
  function list(): string[] {
    return (Fs.readdirSync(path, { recursive: true }) as string[]).filter(file => Fs.statSync(Path.join(path, file)).isFile()).sort()
  }

  /** A directory whose files are written. */
  function staged(files: Record<string, string>): StagedDirectory {
    const directory = new StagedDirectory(path)
    Object.entries(files).forEach(([file, content]) => directory.write(file, content))
    return directory
  }

  it("creates nothing until a file is written", () => {
    const directory = new StagedDirectory(path)
    directory.publish([])
    directory.discard()
    expect(directory.files).toEqual([])
    expect(Fs.existsSync(path)).toBe(false)
  })

  it("holds what it held until its files are put in place, then those of the run", () => {
    staged({ "kept.json": "1", "dropped/deep.json": "1" }).publish([])
    const directory = staged({ "kept.json": "2", "new/deep.json": "2" })
    expect(read("kept.json")).toBe("1")
    expect(Fs.existsSync(Path.join(path, "new"))).toBe(false)
    directory.publish(["kept.json", "dropped/deep.json"])
    directory.discard()
    expect(list()).toEqual(["kept.json", "new/deep.json"])
    expect(read("kept.json")).toBe("2")
  })

  it("lists each file once, in the order first written, its content the last", () => {
    const directory = staged({ "b.json": "1", "a.json": "1" })
    directory.write("./b.json", "2")
    expect(directory.files).toEqual(["b.json", "a.json"])
    directory.publish([])
    expect(read("b.json")).toBe("2")
  })

  it("touches no file an earlier run did not write, nor any outside it", () => {
    Fs.mkdirSync(path)
    Fs.writeFileSync(Path.join(path, "notes.txt"), "mine")
    Fs.writeFileSync(Path.join(rootPath, "outside.txt"), "mine")
    const directory = staged({ "a.json": "1" })
    directory.publish(["../outside.txt", Path.join(rootPath, "outside.txt"), "", "absent.json", "./a.json"])
    directory.discard()
    expect(list()).toEqual(["a.json", "notes.txt"])
    expect(Fs.readFileSync(Path.join(rootPath, "outside.txt"), "utf8")).toBe("mine")
  })

  it("refuses to write outside it", () => {
    expect(() => staged({ "../outside.json": "1" })).toThrow(`../outside.json is not a file under ${path}`)
    expect(Fs.existsSync(path)).toBe(false)
  })

  it("leaves no trace of files discarded", () => {
    const directory = staged({ "a.json": "1" })
    expect(Fs.readdirSync(path)).toEqual([StagedDirectory.StagingSubpath])
    directory.discard()
    expect(Fs.readdirSync(path)).toEqual([])
  })

  it("starts without the files a killed run left", () => {
    staged({ "left.json": "1" })
    const directory = staged({ "a.json": "2" })
    expect(list()).toEqual([Path.join(StagedDirectory.StagingSubpath, "a.json")])
    directory.publish([])
    directory.discard()
    expect(list()).toEqual(["a.json"])
  })
})
