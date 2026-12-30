import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { ConfinedDirectory, OutsideDirectoryError } from "@wireio/explorer-shared"

describe("ConfinedDirectory", () => {
  let rootPath: string, path: string, directory: ConfinedDirectory

  beforeEach(() => {
    rootPath = Fs.realpathSync(Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-confined-")))
    path = Path.join(rootPath, "out")
    Fs.mkdirSync(path)
    directory = new ConfinedDirectory(path)
  })

  afterEach(() => {
    jest.restoreAllMocks()
    Fs.rmSync(rootPath, { recursive: true, force: true })
  })

  it("locates a file, there or not, by its path under the directory or its absolute one", () => {
    const located = Path.join(path, "a", "b.json")
    ;["a/b.json", "./a/c/../b.json", located].forEach(file => {
      expect(directory.locate(file)).toBe(located)
      expect(directory.relative(file)).toBe(Path.join("a", "b.json"))
    })
    expect(directory.locate("..data/b.json")).toBe(Path.join(path, "..data", "b.json"))
  })

  it("is the same directory, given by a relative path, wherever the process goes", () => {
    const workingPath = process.cwd()
    try {
      process.chdir(rootPath)
      const relative = new ConfinedDirectory("out")
      expect(relative.path).toBe(path)
      process.chdir(path)
      expect(relative.locate("a/b.json")).toBe(Path.join(path, "a", "b.json"))
      expect(relative.relative(Path.join(path, "a", "b.json"))).toBe(Path.join("a", "b.json"))
    } finally {
      process.chdir(workingPath)
    }
  })

  it("refuses a path that leads out of the directory, and the directory itself", () => {
    ;["../b.json", "a/../../b.json", Path.join(rootPath, "b.json"), "", "."].forEach(file =>
      expect(() => directory.locate(file)).toThrow(`${file} is not a file under ${path}`)
    )
  })

  it("refuses a path through a symbolic link, wherever it leads, but not a link itself", () => {
    Fs.mkdirSync(Path.join(path, "a", "real"), { recursive: true })
    Fs.symlinkSync(rootPath, Path.join(path, "a", "outside"))
    Fs.symlinkSync(Path.join(path, "a", "real"), Path.join(path, "a", "inside"))
    Fs.symlinkSync(Path.join(rootPath, "absent"), Path.join(path, "dangling"))
    expect(() => directory.locate("a/outside/b.json")).toThrow(`a/outside/b.json is not a file under ${path}: a/outside is a symbolic link`)
    expect(() => directory.locate("a/inside/deep/b.json")).toThrow("a/inside is a symbolic link")
    expect(() => directory.locate("dangling/b.json")).toThrow("dangling is a symbolic link")
    expect(() => directory.locate("dangling/b.json")).toThrow(OutsideDirectoryError)
    expect(() => directory.locate("../b.json")).toThrow(OutsideDirectoryError)
    expect(directory.locate("a/outside")).toBe(Path.join(path, "a", "outside"))
  })

  it("may itself be a symbolic link", () => {
    const linkPath = Path.join(rootPath, "link")
    Fs.symlinkSync(path, linkPath)
    expect(new ConfinedDirectory(linkPath).locate("a/b.json")).toBe(Path.join(linkPath, "a", "b.json"))
  })

  it("tells what is at a path: a link and not what it leads to, and nothing under a file or where there is nothing", () => {
    const file = Path.join(path, "file"),
      link = Path.join(path, "link")
    Fs.writeFileSync(file, "")
    Fs.symlinkSync(file, link)
    expect(ConfinedDirectory.statsOf(file).isFile()).toBe(true)
    expect(ConfinedDirectory.statsOf(link).isSymbolicLink()).toBe(true)
    expect(ConfinedDirectory.statsOf(Path.join(file, "deep"))).toBeUndefined()
    expect(ConfinedDirectory.statsOf(Path.join(path, "absent"))).toBeUndefined()
    expect(() => directory.locate("file/deep/b.json")).not.toThrow()
  })

  it.each(["EIO", "EACCES"])("fails with %s where what is at a path cannot be told", code => {
    const failure = Object.assign(new Error(`${code}: could not look`), { code })
    jest.spyOn(Fs, "lstatSync").mockImplementation(() => {
      throw failure
    })
    expect(() => ConfinedDirectory.statsOf(path)).toThrow(failure)
    expect(() => directory.locate("a/b.json")).toThrow(failure)
  })
})
