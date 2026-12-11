import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { ConfinedDirectory, DirectoryPublication } from "@wireio/explorer-shared"
import type { NestedError } from "@wireio/shared"
import { identity } from "lodash"

describe("DirectoryPublication", () => {
  const { rename } = Fs.promises,
    { WorkSubpath, JournalFilename, PreviousSubpath } = DirectoryPublication
  let rootPath: string, path: string, stagingPath: string, publication: DirectoryPublication

  beforeEach(() => {
    rootPath = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-publication-"))
    path = Path.join(rootPath, "out")
    stagingPath = Path.join(rootPath, "staging")
    ;[path, stagingPath].forEach(directory => Fs.mkdirSync(directory))
    publication = new DirectoryPublication(new ConfinedDirectory(path))
  })

  afterEach(() => {
    jest.restoreAllMocks()
    Fs.rmSync(rootPath, { recursive: true, force: true })
  })

  /** Write files, by path under a directory. */
  function write(directory: string, files: Record<string, string>): void {
    Object.entries(files).forEach(([file, content]) => {
      Fs.mkdirSync(Path.dirname(Path.join(directory, file)), { recursive: true })
      Fs.writeFileSync(Path.join(directory, file), content)
    })
  }

  /** Everything under a directory: each file's content, each directory as `undefined`. */
  function contents(directory: string = path): Record<string, string> {
    return Object.fromEntries(
      (Fs.readdirSync(directory, { recursive: true }) as string[]).sort().map(name => {
        const file = Path.join(directory, name)
        return [name, Fs.statSync(file).isDirectory() ? undefined : Fs.readFileSync(file, "utf8")]
      })
    )
  }

  /** Stage files and publish them over an earlier run's: by default the ones in {@link Earlier}. */
  function publish(files: Record<string, string>, earlier: string[] = Object.keys(Earlier)): Promise<void> {
    write(stagingPath, files)
    return publication.publish(stagingPath, Object.keys(files), earlier)
  }

  /** Let `moves` files be moved; the rest fail. */
  function failMovesAfter(moves: number): jest.SpyInstance {
    let left = moves
    return jest.spyOn(Fs.promises, "rename").mockImplementation(async (from, to) => {
      if (left === 0) throw new Error("disk full")
      left -= 1
      return rename(from, to)
    })
  }

  /** Fail to look at one path, as a disk does that cannot read it. */
  function failToLookAt(unreadable: string): jest.SpyInstance {
    const { lstatSync } = Fs
    return jest.spyOn(Fs, "lstatSync").mockImplementation(((file: string) => {
      if (file === unreadable) throw Object.assign(new Error(`EIO: i/o error, lstat '${file}'`), { code: "EIO" })
      return lstatSync(file)
    }) as typeof Fs.lstatSync)
  }

  /** What the directory holds before, the last file a manifest. */
  const Earlier = { "kept.json": "1", "dropped/deep.json": "1", "manifest.json": "1" },
    /** What is published over it. */
    Later = { "kept.json": "2", "new/deep.json": "2", "manifest.json": "2" }

  it("replaces files, adds files and removes the obsolete ones, leaving nothing else behind", async () => {
    write(path, { ...Earlier, "notes.txt": "mine" })
    await publish(Later)
    expect(contents()).toEqual({ dropped: undefined, "kept.json": "2", "manifest.json": "2", new: undefined, "new/deep.json": "2", "notes.txt": "mine" })
    expect(publication.unfinished).toBe(false)
  })

  it.each([
    ["a file", (file: string) => Fs.writeFileSync(file, "mine")],
    ["a link", (file: string) => Fs.symlinkSync("notes.txt", file)],
    ["a link to nothing", (file: string) => Fs.symlinkSync("nowhere", file)]
  ])("changes nothing when %s no earlier run wrote is where one is to be, and publishes once it is gone", async (_what, create) => {
    write(path, { ...Earlier, "notes.txt": "mine", "new/mine.json": "mine" })
    const taken = Path.join(path, "new", "deep.json"),
      before = contents()
    create(taken)
    const withTaken = Fs.readdirSync(path, { recursive: true }).sort()
    await expect(publish(Later)).rejects.toThrow(`${path} holds new/deep.json, which no earlier run wrote`)
    expect(Fs.readdirSync(path, { recursive: true }).sort()).toEqual(withTaken)
    expect(publication.unfinished).toBe(false)
    Fs.rmSync(taken)
    expect(contents()).toEqual(before)
    await publish(Later)
    expect(contents()).toMatchObject({ ...Later, "notes.txt": "mine", "new/mine.json": "mine" })
  })

  it("changes nothing when a file no earlier run wrote is where a directory is to be", async () => {
    write(path, { ...Earlier, new: "mine" })
    const before = contents()
    await expect(publish(Later)).rejects.toThrow("which holds what it held before")
    expect(contents()).toEqual(before)
  })

  it("says how many more such files there are", async () => {
    write(path, { ...Earlier, "new/deep.json": "mine" })
    await expect(publish(Later, ["dropped/deep.json"])).rejects.toThrow(`${path} holds kept.json and 2 more, which no earlier run wrote`)
    expect(contents()).toMatchObject({ ...Earlier, "new/deep.json": "mine" })
  })

  it("takes the last file away first and puts it in place last, so while it is there all of them are", async () => {
    write(path, Earlier)
    const moves = jest.spyOn(Fs.promises, "rename")
    await publish(Later)
    expect(moves.mock.calls.map(([, to]) => Path.relative(path, String(to)))).toEqual([
      ...["manifest.json", "kept.json", "dropped/deep.json"].map(file => Path.join(WorkSubpath, PreviousSubpath, file)),
      ...Object.keys(Later)
    ])
  })

  it.each([0, 1, 2, 3, 4, 5])("puts back every file it replaced when move %i fails", async moves => {
    write(path, { ...Earlier, "notes.txt": "mine" })
    const before = contents()
    let left = moves
    jest.spyOn(Fs.promises, "rename").mockImplementation(async (from, to) => {
      left -= 1
      if (left === -1) throw new Error("disk full")
      return rename(from, to)
    })
    const failure = (await publish(Later).catch(identity<unknown>)) as NestedError
    expect(failure.message).toContain(`could not put new files in ${path}, which holds what it held before`)
    expect(failure.causes).toEqual([expect.objectContaining({ message: "disk full" })])
    expect(contents()).toEqual(before)
    expect(publication.unfinished).toBe(false)
  })

  it.each([0, 1, 2, 3, 4, 5])("puts back every file it replaced when it was interrupted after %i moves", async moves => {
    write(path, { ...Earlier, "notes.txt": "mine" })
    const before = contents()
    failMovesAfter(moves)
    await expect(publish(Later)).rejects.toThrow()
    jest.restoreAllMocks()

    const next = new DirectoryPublication(new ConfinedDirectory(path))
    await next.restore()
    expect(contents()).toEqual(before)
    await next.publish(stagingPath, [], [])
    expect(contents()).toEqual(before)
  })

  it("says so when it cannot put the files back, keeping both failures, and continues at the next try", async () => {
    write(path, Earlier)
    const before = contents()
    failMovesAfter(4)
    const failure = (await publish(Later).catch(identity<unknown>)) as NestedError
    expect(failure.message).toContain(`could not put back the files of ${path}`)
    expect(failure.causes).toHaveLength(2)
    expect(publication.unfinished).toBe(true)
    jest.restoreAllMocks()

    failMovesAfter(1)
    await expect(publication.restore()).rejects.toThrow("disk full")
    jest.restoreAllMocks()
    await publication.restore()
    expect(contents()).toEqual(before)
  })

  it.each([
    ["the publication", WorkSubpath],
    ["its journal", Path.join(WorkSubpath, JournalFilename)],
    ["a file it kept aside", Path.join(WorkSubpath, PreviousSubpath, "kept.json")],
    ["a file it added", Path.join("new", "deep.json")]
  ])("loses nothing when it cannot look at %s, and puts everything back once it can", async (_what, unreadable) => {
    write(path, Earlier)
    const before = contents()
    failMovesAfter(5)
    await expect(publish(Later)).rejects.toThrow("could not put back")
    jest.restoreAllMocks()
    const keptAside = { [Path.join(WorkSubpath, JournalFilename)]: expect.any(String), [Path.join(WorkSubpath, PreviousSubpath, "kept.json")]: "1" }
    expect(contents()).toMatchObject(keptAside)

    failToLookAt(Path.join(path, unreadable))
    await expect(publication.restore()).rejects.toThrow("EIO")
    expect(contents()).toMatchObject(keptAside)
    jest.restoreAllMocks()
    await publication.restore()
    expect(contents()).toEqual(before)
  })

  it("puts back what it last replaced, in a directory under the working one given by its name", async () => {
    const workingPath = process.cwd(),
      [first, second] = ["1", "2"].map(content => ({ "a.json": content, "manifest.json": content }))
    try {
      process.chdir(rootPath)
      publication = new DirectoryPublication(new ConfinedDirectory(Path.basename(path)))
      write(path, { "a.json": "0", "manifest.json": "0" })
      await publish(first, Object.keys(first))
      await publish(second, Object.keys(first))
      expect(contents()).toEqual(second)
      failMovesAfter(0)
      await expect(publish(first, Object.keys(second))).rejects.toThrow("could not put new files in")
      expect(contents()).toEqual(second)
    } finally {
      process.chdir(workingPath)
    }
  })

  it("puts a file back where an added directory of its name was", async () => {
    write(path, { views: "1" })
    failMovesAfter(2)
    await expect(publish({ "views/a.json": "2", "views/b.json": "2" }, ["views"])).rejects.toThrow()
    jest.restoreAllMocks()
    await publication.restore()
    expect(contents()).toEqual({ views: "1" })
  })

  it("restores nothing when no publication is unfinished, and drops one that had moved nothing", async () => {
    write(path, Earlier)
    const before = contents()
    await publication.restore()
    expect(contents()).toEqual(before)
    Fs.mkdirSync(Path.join(path, WorkSubpath))
    await publication.restore()
    expect(contents()).toEqual(before)
  })

  it("has published once its files are in place, even when those kept aside cannot be removed, and removes them at the next try", async () => {
    write(path, Earlier)
    const { rm } = Fs.promises
    jest.spyOn(Fs.promises, "rm").mockImplementation(async (file, options) => {
      if (options?.recursive) throw new Error("busy")
      return rm(file, options)
    })
    await publish(Later)
    expect(contents()).toMatchObject(Later)
    expect(publication.unfinished).toBe(true)
    await expect(publication.restore()).rejects.toThrow("busy")
    jest.restoreAllMocks()
    await publication.restore()
    expect(contents()).toEqual({ dropped: undefined, new: undefined, ...Later })
  })

  it("changes nothing when it cannot read what an interrupted publication replaced", async () => {
    write(path, { [Path.join(WorkSubpath, JournalFilename)]: "not a journal", [Path.join(WorkSubpath, PreviousSubpath, "kept.json")]: "1" })
    const before = contents()
    await expect(publication.restore()).rejects.toThrow("must be put back by hand")
    expect(contents()).toEqual(before)
  })

  describe("through symbolic links", () => {
    const outside = (): Record<string, string> => contents(Path.join(rootPath, "elsewhere"))

    beforeEach(() => write(rootPath, { "elsewhere/deep.json": "theirs" }))

    it("puts no file, changing nothing", async () => {
      write(path, Earlier)
      Fs.symlinkSync(Path.join(rootPath, "elsewhere"), Path.join(path, "new"))
      const before = contents()
      await expect(publish(Later)).rejects.toThrow("new is a symbolic link")
      expect(contents()).toEqual(before)
      expect(outside()).toEqual({ "deep.json": "theirs" })
    })

    it("removes no obsolete file, and puts the rest in place", async () => {
      Fs.symlinkSync(Path.join(rootPath, "elsewhere"), Path.join(path, "dropped"))
      await publish({ "kept.json": "2" })
      expect(Fs.readFileSync(Path.join(path, "kept.json"), "utf8")).toBe("2")
      expect(outside()).toEqual({ "deep.json": "theirs" })
    })

    it("replaces a link itself, not the file it leads to", async () => {
      Fs.symlinkSync(Path.join(rootPath, "elsewhere", "deep.json"), Path.join(path, "kept.json"))
      await publish({ "kept.json": "2" })
      expect(Fs.lstatSync(Path.join(path, "kept.json")).isFile()).toBe(true)
      expect(outside()).toEqual({ "deep.json": "theirs" })
    })

    it.each([WorkSubpath, Path.join(WorkSubpath, PreviousSubpath)])("moves nothing aside to, nor back from, %s", async linked => {
      write(path, { "deep.json": "ours" })
      Fs.mkdirSync(Path.dirname(Path.join(path, linked)), { recursive: true })
      Fs.symlinkSync(Path.join(rootPath, "elsewhere"), Path.join(path, linked))
      write(path, { [Path.join(WorkSubpath, JournalFilename)]: JSON.stringify({ movedAside: ["deep.json"], added: [] }) })
      const before = outside()
      await expect(publication.restore()).rejects.toThrow("is a symbolic link")
      expect(outside()).toEqual(before)
      expect(Fs.readFileSync(Path.join(path, "deep.json"), "utf8")).toBe("ours")
    })
  })

  it.each([
    ["an obsolete file", Path.join("dropped", "deep.json")],
    ["a directory it is in", "dropped"],
    ["a file it would replace", "kept.json"]
  ])("changes nothing when it cannot look at %s, and publishes once it can", async (_what, unreadable) => {
    write(path, Earlier)
    const before = contents()
    failToLookAt(Path.join(path, unreadable))
    await expect(publish(Later)).rejects.toThrow("EIO")
    jest.restoreAllMocks()
    expect(contents()).toEqual(before)
    expect(publication.unfinished).toBe(false)
    await publish(Later)
    expect(contents()).toEqual({ dropped: undefined, new: undefined, ...Later })
  })

  it("leaves an obsolete path alone that is a directory, or not there, and fails where a file would replace a directory", async () => {
    write(path, { "dropped/deep.json": "1", "notes.txt": "mine" })
    await publish({ "kept.json": "2" }, ["dropped", "absent.json", "../staging/kept.json"])
    expect(contents()).toEqual({ dropped: undefined, "dropped/deep.json": "1", "kept.json": "2", "notes.txt": "mine" })
    await expect(publish({ "kept.json": "3", dropped: "3" })).rejects.toThrow(`${Path.join(path, "dropped")} is a directory`)
    expect(contents()).toMatchObject({ "dropped/deep.json": "1", "kept.json": "2" })
  })
})
