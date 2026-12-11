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

  /** Stage files and publish them over the ones in {@link Earlier}. */
  function publish(files: Record<string, string>, obsolete: string[] = Object.keys(Earlier)): Promise<void> {
    write(stagingPath, files)
    return publication.publish(stagingPath, Object.keys(files), obsolete)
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
      await publish({ "kept.json": "2" }, [])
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

  it("leaves an obsolete path alone that is a directory, or not there, and fails where a file would replace a directory", async () => {
    write(path, { "dropped/deep.json": "1", "notes.txt": "mine" })
    await publish({ "kept.json": "2" }, ["dropped", "absent.json", "../staging/kept.json"])
    expect(contents()).toEqual({ dropped: undefined, "dropped/deep.json": "1", "kept.json": "2", "notes.txt": "mine" })
    await expect(publish({ "kept.json": "3", dropped: "3" })).rejects.toThrow(`${Path.join(path, "dropped")} is a directory`)
    expect(contents()).toMatchObject({ "dropped/deep.json": "1", "kept.json": "2" })
  })
})
