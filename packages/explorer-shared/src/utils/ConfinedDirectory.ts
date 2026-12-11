import Fs from "node:fs"
import Path from "node:path"

import { Either } from "@3fv/prelude-ts"
import { identity } from "lodash"

import { OutsideDirectoryError } from "./OutsideDirectoryError.js"

/**
 * A directory whose files are found without leaving it: a path leads to one
 * neither through `..` nor through a symbolic link to a directory elsewhere.
 * The directory itself may be such a link.
 */
export class ConfinedDirectory {
  /** The directory, absolute: where a file is does not change with the process's working directory. */
  readonly path: string

  /**
   * @param path - The directory.
   */
  constructor(path: string) {
    this.path = Path.resolve(path)
  }

  /**
   * A file's path under the directory, in its shortest form.
   *
   * @param file - The file's path, absolute or under the directory.
   * @returns The path; one that leads out of the directory starts with `..`.
   */
  relative(file: string): string {
    return Path.relative(this.path, Path.resolve(this.path, file))
  }

  /**
   * Where a file is, or would be.
   *
   * @param file - The file's path, absolute or under the directory.
   * @returns Its absolute path.
   * @throws {@link OutsideDirectoryError} when the path leads out of the
   *   directory, itself or through a link; the file system's error when that
   *   cannot be told.
   */
  locate(file: string): string {
    const relative = this.relative(file),
      segments = relative.split(Path.sep),
      outside = relative === "" || Path.isAbsolute(relative) || segments[0] === ConfinedDirectory.ParentSegment,
      parents = segments.slice(0, -1).map((_segment, position) => segments.slice(0, position + 1).join(Path.sep)),
      link = outside ? undefined : parents.find(parent => ConfinedDirectory.statsOf(Path.join(this.path, parent))?.isSymbolicLink())
    if (outside) throw new OutsideDirectoryError(`${file} is not a file under ${this.path}`)
    if (link != null) throw new OutsideDirectoryError(`${file} is not a file under ${this.path}: ${link} is a symbolic link`)
    return Path.join(this.path, relative)
  }
}

export namespace ConfinedDirectory {
  /** The path segment that leads out of a directory. */
  export const ParentSegment = ".."

  /** The codes of the errors that say nothing is at a path: no such name, or one under a file. */
  export enum AbsenceCode {
    ENOENT = "ENOENT",
    ENOTDIR = "ENOTDIR"
  }

  /**
   * What is at a path: a link itself, not what it leads to.
   *
   * @param path - The path.
   * @returns Its kind; `undefined` when nothing is there.
   * @throws When what is there cannot be told.
   */
  export function statsOf(path: string): Fs.Stats {
    return Either.try(() => Fs.lstatSync(path)).match({
      Left: error => {
        if (!isAbsence(error)) throw error
        return undefined
      },
      Right: identity<Fs.Stats>
    })
  }

  /** Whether an error says nothing is at a path. */
  function isAbsence({ code }: NodeJS.ErrnoException): boolean {
    return Object.values<string>(AbsenceCode).includes(code)
  }
}
