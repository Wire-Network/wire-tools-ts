import { spawnSync } from "node:child_process"
import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { DirectoryPublication, StagedDirectory } from "@wireio/explorer-shared"

/** Reads no earlier run's files. */
const noFiles = (): string[] => []

describe("StagedDirectory", () => {
  const { rename } = Fs.promises
  let rootPath: string, path: string

  beforeEach(() => {
    rootPath = Fs.realpathSync(Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-staged-")))
    path = Path.join(rootPath, "out")
  })

  afterEach(() => {
    jest.restoreAllMocks()
    Fs.rmSync(rootPath, { recursive: true, force: true })
  })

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

  it("creates nothing until a file is written", async () => {
    const directory = new StagedDirectory(path)
    await directory.recover()
    await directory.publish(noFiles)
    directory.discard()
    expect(directory.files).toEqual([])
    expect(Fs.existsSync(path)).toBe(false)
  })

  it("removes nothing when no file was written", async () => {
    await staged({ "a.json": "1" }).publish(noFiles)
    await new StagedDirectory(path).publish(() => ["a.json"])
    expect(read("a.json")).toBe("1")
  })

  it("holds what it held until its files are put in place, then those of the run", async () => {
    const earlier = staged({ "kept.json": "1", "dropped/deep.json": "1" })
    await earlier.publish(noFiles)
    earlier.discard()
    const directory = staged({ "kept.json": "2", "new/deep.json": "2" })
    expect(read("kept.json")).toBe("1")
    expect(Fs.existsSync(Path.join(path, "new"))).toBe(false)
    await directory.publish(() => ["kept.json", "dropped/deep.json"])
    directory.discard()
    expect(list()).toEqual(["kept.json", "new/deep.json"])
    expect(read("kept.json")).toBe("2")
  })

  it("lists each file once, in the order first written, its content the last", async () => {
    const directory = staged({ "b.json": "1", "a.json": "1" })
    directory.write("./b.json", "2")
    expect(directory.files).toEqual(["b.json", "a.json"])
    await directory.publish(noFiles)
    expect(read("b.json")).toBe("2")
  })

  it("touches no file an earlier run did not write, nor any outside it", async () => {
    Fs.mkdirSync(path)
    Fs.writeFileSync(Path.join(path, "notes.txt"), "mine")
    Fs.writeFileSync(Path.join(rootPath, "outside.txt"), "mine")
    const directory = staged({ "a.json": "1" })
    await directory.publish(() => ["../outside.txt", Path.join(rootPath, "outside.txt"), "", "absent.json", "./a.json"])
    directory.discard()
    expect(list()).toEqual(["a.json", "notes.txt"])
    expect(Fs.readFileSync(Path.join(rootPath, "outside.txt"), "utf8")).toBe("mine")
  })

  it("publishes nothing over a file an earlier run did not write", async () => {
    Fs.mkdirSync(path)
    Fs.writeFileSync(Path.join(path, "a.json"), "mine")
    const directory = staged({ "a.json": "1", "b.json": "1" })
    await expect(directory.publish(noFiles)).rejects.toThrow(`${path} holds a.json, which no earlier run wrote`)
    directory.discard()
    expect(list()).toEqual(["a.json"])
    expect(read("a.json")).toBe("mine")
  })

  it("refuses to write outside it, or through a symbolic link", () => {
    expect(() => staged({ "../outside.json": "1" })).toThrow(`../outside.json is not a file under ${path}`)
    expect(Fs.existsSync(path)).toBe(false)
    Fs.mkdirSync(path)
    Fs.symlinkSync(rootPath, Path.join(path, "views"))
    expect(() => staged({ "views/a.json": "1" })).toThrow("views is a symbolic link")
    expect(Fs.readdirSync(path)).toEqual(["views"])
  })

  it("leaves no trace of files discarded", () => {
    const directory = staged({ "a.json": "1" })
    expect(Fs.readdirSync(path)).toEqual([expect.stringContaining(StagedDirectory.stagingPrefix())])
    directory.discard()
    expect(Fs.readdirSync(path)).toEqual([])
  })

  it("writes no file once they are discarded", () => {
    const directory = staged({ "a.json": "1" })
    directory.discard()
    expect(() => directory.write("b.json", "1")).toThrow(`b.json was written to ${path} after its run ended`)
    expect(Fs.readdirSync(path)).toEqual([])
    const unused = new StagedDirectory(path)
    unused.discard()
    expect(() => unused.write("a.json", "1")).toThrow("after its run ended")
    expect(Fs.readdirSync(path)).toEqual([])
  })

  it("puts its files in the directory a relative path named when it was made", async () => {
    const workingPath = process.cwd(),
      elsewherePath = Path.join(rootPath, "elsewhere")
    Fs.mkdirSync(elsewherePath)
    try {
      process.chdir(rootPath)
      const directory = new StagedDirectory("out")
      expect(directory.path).toBe(path)
      process.chdir(elsewherePath)
      directory.write("a.json", "1")
      await directory.publish(noFiles)
      directory.discard()
    } finally {
      process.chdir(workingPath)
    }
    expect(Fs.readdirSync(elsewherePath)).toEqual([])
    expect(list()).toEqual(["a.json"])
  })

  it("removes the files a killed run left, but no running one's, nor another host's", () => {
    const { pid } = spawnSync(process.execPath, ["--version"]),
      names = {
        killed: `${StagedDirectory.stagingPrefix(pid)}abc123`,
        running: `${StagedDirectory.stagingPrefix(process.ppid)}abc123`,
        elsewhere: `${StagedDirectory.StagingPrefix}another-host-${pid}-abc123`,
        mine: `${StagedDirectory.StagingPrefix}notes`
      }
    Object.values(names).forEach(name => Fs.mkdirSync(Path.join(path, name, "views"), { recursive: true }))
    const directory = staged({ "a.json": "2" })
    directory.discard()
    expect(Fs.readdirSync(path).sort()).toEqual([names.running, names.elsewhere, names.mine].sort())
  })

  it("puts back what a killed run was replacing, before it replaces it", async () => {
    await staged({ "kept.json": "1", "dropped.json": "1" }).publish(noFiles)
    let moves = 3
    jest.spyOn(Fs.promises, "rename").mockImplementation(async (from, to) => {
      moves -= 1
      if (moves < 0) throw new Error("killed")
      return rename(from, to)
    })
    await expect(staged({ "kept.json": "2", "added.json": "2" }).publish(() => ["kept.json", "dropped.json"])).rejects.toThrow()
    jest.restoreAllMocks()
    expect(Fs.existsSync(Path.join(path, DirectoryPublication.WorkSubpath))).toBe(true)
    expect(Fs.existsSync(Path.join(path, "dropped.json"))).toBe(false)

    const next = staged({ "kept.json": "3" })
    await next.recover()
    expect([read("kept.json"), read("dropped.json")]).toEqual(["1", "1"])
    expect(Fs.existsSync(Path.join(path, "added.json"))).toBe(false)
    expect(Fs.existsSync(Path.join(path, DirectoryPublication.WorkSubpath))).toBe(false)
    const seen: string[] = []
    await next.publish(() => {
      seen.push(...list().filter(file => !StagedDirectory.isReserved(file)))
      return ["kept.json", "dropped.json"]
    })
    expect(seen).toEqual(["dropped.json", "kept.json"])
  })

  it("puts back what a killed run was replacing when it publishes, without being told to recover", async () => {
    await staged({ "kept.json": "1", "dropped.json": "1" }).publish(noFiles)
    jest.spyOn(Fs.promises, "rename").mockImplementationOnce(rename).mockRejectedValue(new Error("killed"))
    await expect(staged({ "kept.json": "2" }).publish(() => ["kept.json", "dropped.json"])).rejects.toThrow("could not put back")
    jest.restoreAllMocks()
    const next = staged({ "kept.json": "3" })
    await next.publish(() => ["kept.json"])
    expect([read("kept.json"), read("dropped.json")]).toEqual(["3", "1"])
  })

  it("keeps the runs' files apart, and each removes those of the run it replaces", async () => {
    const manifest = (): string[] => (Fs.existsSync(Path.join(path, "manifest.json")) ? (JSON.parse(read("manifest.json")) as string[]) : []),
      first = staged({ "a.json": "first", "only-first.json": "first", "manifest.json": JSON.stringify(["a.json", "only-first.json", "manifest.json"]) }),
      second = staged({ "a.json": "second", "only-second.json": "second", "manifest.json": JSON.stringify(["a.json", "only-second.json", "manifest.json"]) })
    await Promise.all([first.publish(manifest), second.publish(manifest)])
    first.discard()
    second.discard()
    const last = read("a.json")
    expect(list()).toEqual(["a.json", "manifest.json", `only-${last}.json`])
    expect(read(`only-${last}.json`)).toBe(last)
  })

  it("is not affected by a run that discards its files meanwhile", async () => {
    const first = staged({ "a.json": "first" }),
      second = staged({ "a.json": "second" })
    second.discard()
    await first.publish(noFiles)
    first.discard()
    expect(list()).toEqual(["a.json"])
    expect(read("a.json")).toBe("first")
  })

  it("never removes what runs keep for themselves, whatever an earlier run's list says", async () => {
    const other = staged({ "b.json": "other" }),
      [reserved] = list(),
      directory = staged({ "a.json": "1" })
    await directory.publish(() => [reserved])
    directory.discard()
    await other.publish(() => ["a.json"])
    other.discard()
    expect(StagedDirectory.isReserved(reserved)).toBe(true)
    expect(list()).toEqual(["b.json"])
  })

  it("tells a killed run's temporary directory by the host and process in its name", () => {
    const { pid } = spawnSync(process.execPath, ["--version"])
    expect(StagedDirectory.isAbandoned(`${StagedDirectory.stagingPrefix(pid)}abc123`)).toBe(true)
    expect(StagedDirectory.isAbandoned(`${StagedDirectory.stagingPrefix()}abc123`)).toBe(false)
    expect(StagedDirectory.isAbandoned(`${StagedDirectory.stagingPrefix(pid)}`)).toBe(false)
    expect(StagedDirectory.isAbandoned(DirectoryPublication.WorkSubpath)).toBe(false)
    expect(StagedDirectory.isAbandoned("notes.txt")).toBe(false)
  })
})
