import Fs from "node:fs"
import Path from "node:path"

/**
 * A directory whose files a run replaces all at once. They are written to a
 * temporary directory inside it, so until {@link publish} it holds what it held
 * before, and a run that fails leaves it unchanged. A run that is killed leaves
 * its temporary directory, which the next one removes.
 */
export class StagedDirectory {
  private readonly written = new Set<string>()
  private stagingPath: string

  /**
   * @param path - The directory (created when the first file is written).
   */
  constructor(readonly path: string) {}

  /** The files written, as paths under the directory, in the order they were first written. */
  get files(): string[] {
    return [...this.written]
  }

  /**
   * Write a file aside.
   *
   * @param file - Its path under the directory.
   * @param content - What it holds.
   * @throws When the path leads out of the directory.
   */
  write(file: string, content: string): void {
    if (!this.contains(file)) throw new Error(`${file} is not a file under ${this.path}`)
    const stagedFile = Path.join(this.assertStagingPath(), file)
    Fs.mkdirSync(Path.dirname(stagedFile), { recursive: true })
    Fs.writeFileSync(stagedFile, content)
    this.written.add(Path.normalize(file))
  }

  /**
   * Put the files written in place, in the order they were written, after
   * removing those an earlier run put there that this one did not write. No
   * other file in the directory is touched.
   *
   * @param earlierFiles - The earlier run's files, as paths under the
   *   directory; one that leads out of it is left alone.
   */
  publish(earlierFiles: string[]): void {
    earlierFiles
      .filter(file => this.contains(file) && !this.written.has(Path.normalize(file)))
      .forEach(file => Fs.rmSync(Path.join(this.path, file), { force: true }))
    this.written.forEach(file => {
      const target = Path.join(this.path, file)
      Fs.mkdirSync(Path.dirname(target), { recursive: true })
      Fs.renameSync(Path.join(this.assertStagingPath(), file), target)
    })
  }

  /** Remove the temporary directory, with any file not put in place. */
  discard(): void {
    if (this.stagingPath != null) Fs.rmSync(this.stagingPath, { recursive: true, force: true })
  }

  /** The temporary directory, created empty on first use. */
  private assertStagingPath(): string {
    if (this.stagingPath == null) {
      this.stagingPath = Path.join(this.path, StagedDirectory.StagingSubpath)
      Fs.rmSync(this.stagingPath, { recursive: true, force: true })
      Fs.mkdirSync(this.stagingPath, { recursive: true })
    }
    return this.stagingPath
  }

  /** Whether a path is one under the directory. */
  private contains(file: string): boolean {
    const relative = Path.relative(this.path, Path.resolve(this.path, file))
    return relative !== "" && !Path.isAbsolute(relative) && relative.split(Path.sep)[0] !== StagedDirectory.ParentSegment
  }
}

export namespace StagedDirectory {
  /** The temporary directory's name. */
  export const StagingSubpath = ".wex-staged"
  /** The path segment that leads out of a directory. */
  export const ParentSegment = ".."
}
