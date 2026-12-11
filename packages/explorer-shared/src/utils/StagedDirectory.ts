import Assert from "node:assert"
import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { isPidAlive, LongFileLockOptions, withFileLock } from "@wireio/cluster-tool"
import { getLogger, guard } from "@wireio/shared"
import { escapeRegExp } from "lodash"

import { ConfinedDirectory } from "./ConfinedDirectory.js"
import { DirectoryPublication } from "./DirectoryPublication.js"

const log = getLogger(__filename)

/**
 * A directory whose files a run replaces all at once. They are written to a
 * temporary directory of the run's own inside it, so until {@link publish} it
 * holds what it held before, and a run that fails leaves it unchanged. Several
 * runs may do so at the same time: the directory holds the files of the last
 * one that published, all of them and no other's.
 *
 * A run that is killed leaves its temporary directory, which a later run on the
 * same host removes; one killed while it publishes also leaves the files it was
 * replacing, which the next run puts back ({@link recover}).
 */
export class StagedDirectory {
  private readonly written = new Set<string>()
  private readonly directory: ConfinedDirectory
  private readonly publication: DirectoryPublication
  private stagingPath: string
  private discarded = false

  /**
   * @param path - The directory (created when the first file is written).
   */
  constructor(path: string) {
    this.directory = new ConfinedDirectory(path)
    this.publication = new DirectoryPublication(this.directory)
  }

  /** The directory, absolute. */
  get path(): string {
    return this.directory.path
  }

  /** The files written, as paths under the directory, in the order they were first written. */
  get files(): string[] {
    return [...this.written]
  }

  /**
   * Write a file aside.
   *
   * @param file - Its path under the directory.
   * @param content - What it holds.
   * @throws When the path leads out of the directory, itself or through a link,
   *   or the files have been discarded: nothing would remove this one.
   */
  write(file: string, content: string): void {
    Assert.ok(!this.discarded, `${file} was written to ${this.path} after its run ended`)
    this.directory.locate(file)
    const name = this.directory.relative(file),
      stagedFile = Path.join(this.assertStagingPath(), name)
    Fs.mkdirSync(Path.dirname(stagedFile), { recursive: true })
    Fs.writeFileSync(stagedFile, content)
    this.written.add(name)
  }

  /**
   * Put the files written in place, in the order they were written, in the
   * stead of those an earlier run put there. No other file in the directory is
   * touched; nothing at all when no file was written.
   *
   * @param earlierFiles - Reads the earlier run's files, as paths under the
   *   directory, once no other run can publish: the only ones replaced or
   *   removed. One that leads out of the directory is left alone.
   * @throws When the files cannot be put in place, or one would replace a file
   *   that is not an earlier run's; the directory then holds what it held before.
   */
  async publish(earlierFiles: () => string[]): Promise<void> {
    if (this.written.size === 0) return
    await this.locked(async () => {
      await this.publication.restore()
      await this.publication.publish(
        this.stagingPath,
        this.files,
        earlierFiles().map(file => this.directory.relative(file)).filter(file => !StagedDirectory.isReserved(file))
      )
    })
  }

  /** Put back the files a run was replacing when it was killed. */
  async recover(): Promise<void> {
    if (this.publication.unfinished) await this.locked(() => this.publication.restore())
  }

  /** Remove the temporary directory, with any file not put in place. No other can be written. */
  discard(): void {
    this.discarded = true
    if (this.stagingPath != null) Fs.rmSync(this.stagingPath, { recursive: true, force: true })
  }

  /** Run something while no other run can publish into the directory. */
  private locked(section: () => Promise<void>): Promise<void> {
    return withFileLock(Path.join(this.path, StagedDirectory.LockName), section, LongFileLockOptions)
  }

  /** The run's temporary directory, created on first use. */
  private assertStagingPath(): string {
    if (this.stagingPath == null) {
      Fs.mkdirSync(this.path, { recursive: true })
      this.removeAbandoned()
      this.stagingPath = Fs.mkdtempSync(Path.join(this.path, StagedDirectory.stagingPrefix()))
    }
    return this.stagingPath
  }

  /** Remove the temporary directories of runs that were killed. */
  private removeAbandoned(): void {
    Fs.readdirSync(this.path)
      .filter(StagedDirectory.isAbandoned)
      .forEach(name =>
        guard(
          () => Fs.rmSync(Path.join(this.path, name), { recursive: true, force: true }),
          error => log.warn(`[explorer] ${name}, which a killed run left in ${this.path}, could not be removed: ${error.message}`)
        )
      )
  }
}

export namespace StagedDirectory {
  /** What the names of the files and directories that runs keep in the directory for themselves start with. */
  export const ReservedPrefix = ".wex-"
  /** What a temporary directory's name starts with, before its run's host and process. */
  export const StagingPrefix = `${ReservedPrefix}staged-`
  /** The lock held to publish (its file adds `.lock`). */
  export const LockName = `${ReservedPrefix}publish`
  /** A temporary directory's name: its run's host and process, then what `mkdtemp` adds. */
  const StagingName = new RegExp(`^${escapeRegExp(StagingPrefix)}(?<host>.+)-(?<pid>\\d+)-[^-]+$`)

  /**
   * The start of the name of this process's temporary directories.
   *
   * @param pid - The process (default this one).
   * @returns The prefix `mkdtemp` completes.
   */
  export function stagingPrefix(pid: number = process.pid): string {
    return `${StagingPrefix}${Os.hostname()}-${pid}-`
  }

  /**
   * Whether a name is that of a temporary directory whose run has ended. A run
   * on another host, which cannot be told, counts as running.
   *
   * @param name - The name.
   * @returns `true` when its run was on this host, and its process is gone.
   */
  export function isAbandoned(name: string): boolean {
    const { host, pid } = StagingName.exec(name)?.groups ?? {}
    return host === Os.hostname() && !isPidAlive(Number(pid))
  }

  /**
   * Whether a path is one that runs keep for themselves.
   *
   * @param file - The path, under the directory.
   * @returns `true` when its first segment starts with {@link ReservedPrefix}.
   */
  export function isReserved(file: string): boolean {
    return file.startsWith(ReservedPrefix)
  }
}
