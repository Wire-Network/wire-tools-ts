import Assert from "node:assert"
import Fs from "node:fs"
import Path from "node:path"

import { Either } from "@3fv/prelude-ts"
import { SchemaCodec } from "@wireio/cluster-tool-shared"
import { getLogger, NestedError } from "@wireio/shared"
import { difference, reverse } from "lodash"
import { z } from "zod"

import { ConfinedDirectory } from "./ConfinedDirectory.js"
import { fileUtils } from "./fileUtils.js"
import { OutsideDirectoryError } from "./OutsideDirectoryError.js"

const log = getLogger(__filename)

/** What undoes a publication. */
export const DirectoryPublicationJournalSchema = z.object({
  /** The files it moves aside, in the order it moves them: those it replaces, and those it removes. */
  movedAside: z.array(z.string()),
  /** The files it puts where there were none. */
  added: z.array(z.string())
})

/** What undoes a publication. */
export type DirectoryPublicationJournal = z.infer<typeof DirectoryPublicationJournalSchema>

/** Reads and writes a {@link DirectoryPublicationJournal}. */
export const DirectoryPublicationJournalCodec = SchemaCodec.create<DirectoryPublicationJournal>(DirectoryPublicationJournalSchema)

/**
 * Replaces the files an earlier run put in a directory with new ones, all of
 * them or none, and no file that is not an earlier run's. Until the
 * last is in place, the files replaced or removed are kept aside, with a
 * journal of them, so that they can be put back: at once when the publication
 * fails, or by {@link restore} when it was interrupted. Its callers hold a lock
 * they share.
 */
export class DirectoryPublication {
  /**
   * @param directory - The directory.
   */
  constructor(private readonly directory: ConfinedDirectory) {}

  /** Whether a publication is under way, or was interrupted. */
  get unfinished(): boolean {
    return ConfinedDirectory.statsOf(this.workPath) != null
  }

  /**
   * Put files in place, in order, in the stead of those an earlier run put
   * there: each of the earlier ones is replaced by the new one of its path, or
   * removed. The last file is the first taken away: while it is there, so is
   * everything put in place with it.
   *
   * @param stagingPath - The directory that holds the new files, on the same file system.
   * @param files - The new files, as paths under both directories.
   * @param earlierFiles - The earlier run's files, as paths under the
   *   directory; one that is not there, or not in the directory, is left alone.
   * @throws When a new file is not in the directory, or would replace one that
   *   is not an earlier run's, or what is at a file's path cannot be told,
   *   before anything is changed; or when one cannot be put in place, after
   *   putting back those replaced.
   */
  async publish(stagingPath: string, files: string[], earlierFiles: string[]): Promise<void> {
    const replaced = files.filter(file => this.replaces(file))
    this.assertEarlier(replaced, earlierFiles)
    const removed = difference(earlierFiles, files).filter(file => this.isRemovable(file)),
      journal: DirectoryPublicationJournal = {
        movedAside: [...reverse([...replaced]), ...removed],
        added: difference(files, replaced)
      }
    fileUtils.replace(this.journalFile, DirectoryPublicationJournalCodec.serialize(journal))
    try {
      for (const file of journal.movedAside) await this.move(this.directory.locate(file), this.previousFile(file))
      for (const file of files) await this.move(Path.join(stagingPath, file), this.directory.locate(file))
      await Fs.promises.rm(this.journalFile)
    } catch (error) {
      await this.restore().catch(restoreError => {
        throw new NestedError(`could not put back the files of ${this.directory.path} that are in ${this.previousPath}; the next run tries again`, {
          cause: [error, restoreError]
        })
      })
      throw new NestedError(`could not put new files in ${this.directory.path}, which holds what it held before`, { cause: error })
    }
    await this.removeWork().catch(error => log.warn(`[explorer] ${this.workPath} could not be removed: ${error.message}`))
  }

  /**
   * Put back the files an unfinished publication moved aside, and remove those
   * it added. Nothing is changed when none is unfinished.
   *
   * @throws When a file cannot be put back, or whether there is one cannot be
   *   told, or those kept aside cannot be removed; another try continues where
   *   this one stopped.
   */
  async restore(): Promise<void> {
    if (!this.unfinished) return
    if (ConfinedDirectory.statsOf(this.journalFile) != null) {
      const { movedAside, added } = this.readJournal()
      log.warn(`[explorer] ${this.directory.path}: putting back the files an unfinished run had replaced`)
      for (const file of added) await this.remove(file)
      for (const file of reverse([...movedAside])) {
        const previousFile = this.previousFile(file)
        if (ConfinedDirectory.statsOf(previousFile) != null) await this.move(previousFile, this.directory.locate(file))
      }
      await Fs.promises.rm(this.journalFile)
    }
    await this.removeWork()
  }

  /** Where the journal and the files moved aside are. */
  private get workPath(): string {
    return this.directory.locate(DirectoryPublication.WorkSubpath)
  }

  /** The journal; a path through a link is refused. */
  private get journalFile(): string {
    return this.directory.locate(Path.join(DirectoryPublication.WorkSubpath, DirectoryPublication.JournalFilename))
  }

  /** Where the files moved aside are, as messages name it. */
  private get previousPath(): string {
    return Path.join(this.workPath, DirectoryPublication.PreviousSubpath)
  }

  /** Where one of them is, or would be. */
  private previousFile(file: string): string {
    return this.directory.locate(Path.join(DirectoryPublication.WorkSubpath, DirectoryPublication.PreviousSubpath, file))
  }

  /** The journal's content. */
  private readJournal(): DirectoryPublicationJournal {
    return Either.try(() => DirectoryPublicationJournalCodec.deserialize(Fs.readFileSync(this.journalFile, "utf8")))
      .ifLeft(error => {
        throw new NestedError(
          `${this.journalFile} cannot be read, so the files an interrupted run moved to ${this.previousPath} must be put back by hand`,
          { cause: error }
        )
      })
      .getOrThrow()
  }

  /** Whether a file that is to be put in place replaces one; fails when it cannot be put there. */
  private replaces(file: string): boolean {
    const target = this.directory.locate(file),
      present = ConfinedDirectory.statsOf(target)
    if (present?.isDirectory()) throw new Error(`${target} is a directory`)
    return present != null
  }

  /** Fail when a file that would be replaced is not an earlier run's. */
  private assertEarlier(replaced: string[], earlierFiles: string[]): void {
    const [file, ...others] = difference(replaced, earlierFiles)
    Assert.ok(
      file == null,
      `${this.directory.path} holds ${file}${others.length > 0 ? ` and ${others.length} more` : ""}, which no earlier run wrote, ` +
        "where this one's files are to be; move them away, or name another directory"
    )
  }

  /** Whether an obsolete file is there to be removed; fails when that cannot be told, as nothing would list the file again. */
  private isRemovable(file: string): boolean {
    return Either.try(() => this.directory.locate(file)).match({
      Left: error => {
        if (!(error instanceof OutsideDirectoryError)) throw error
        log.warn(`[explorer] ${error.message}; it is left as it is`)
        return false
      },
      Right: target => ConfinedDirectory.statsOf(target)?.isDirectory() === false
    })
  }

  /** Move a file, creating the directory it goes to. */
  private async move(from: string, to: string): Promise<void> {
    await Fs.promises.mkdir(Path.dirname(to), { recursive: true })
    await Fs.promises.rename(from, to)
  }

  /** Remove a file, and the directories it leaves empty. */
  private async remove(file: string): Promise<void> {
    const target = this.directory.locate(file)
    if (ConfinedDirectory.statsOf(target) != null) await Fs.promises.rm(target)
    await this.removeEmptyParents(file)
  }

  /** Remove the directories a file was in, up to the first that is not empty. */
  private async removeEmptyParents(file: string): Promise<void> {
    const parent = Path.dirname(file)
    if (parent === DirectoryPublication.RootSegment) return
    const removed = await Fs.promises.rmdir(this.directory.locate(parent)).then(
      () => true,
      () => false
    )
    if (removed) await this.removeEmptyParents(parent)
  }

  /** Remove the files moved aside, once they are not wanted back. */
  private removeWork(): Promise<void> {
    return Fs.promises.rm(this.workPath, { recursive: true, force: true })
  }
}

export namespace DirectoryPublication {
  /** The directory, under the one published to, that holds a publication's journal and the files it moved aside. */
  export const WorkSubpath = ".wex-publication"
  /** The journal, in it. */
  export const JournalFilename = "journal.json"
  /** The files moved aside, in it. */
  export const PreviousSubpath = "previous"
  /** The directory of a path that names none. */
  export const RootSegment = "."
}
