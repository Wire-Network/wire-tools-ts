import Assert from "node:assert"
import Fs from "node:fs"
import Path from "node:path"

import { Either, Option } from "@3fv/prelude-ts"
import { getLogger } from "@wireio/shared"
import { identity } from "lodash"

import { ConfinedDirectory } from "./ConfinedDirectory.js"

const log = getLogger(__filename)

/**
 * Files one run writes while another reads them, and that a run may die in the
 * middle of writing: files of lines, only ever appended to, and whole files.
 */
export namespace fileUtils {
  /** What ends every line. */
  export const LineBreak = "\n"
  /** How many bytes at a time the start of a file's unfinished last line is sought by. */
  export const TailChunkBytes = 65_536
  /** What a whole file is called while it is written. */
  export const TemporarySuffix = ".tmp"

  /**
   * A file's text.
   *
   * @param file - The file.
   * @returns The text; none when there is no such file.
   * @throws When the file could not be read: one that is there is never taken for absent.
   */
  export function readText(file: string): Option<string> {
    return unlessAbsent(() => Option.some(Fs.readFileSync(file, "utf8")), Option.none<string>())
  }

  /**
   * The names in a directory.
   *
   * @param path - The directory.
   * @returns The names; none when there is no such directory.
   * @throws When the directory could not be read: one that is there is never taken for absent.
   */
  export function readNames(path: string): string[] {
    return unlessAbsent(() => Fs.readdirSync(path), [])
  }

  /**
   * A file's lines. A last line without its line break is still being written,
   * or its writer died; it is not one of them.
   *
   * @param file - The file.
   * @returns The lines, without empty ones; none when there is no such file.
   * @throws When the file could not be read (as {@link readText}).
   */
  export function readLines(file: string): string[] {
    const text = readText(file).getOrElse("")
    return text
      .slice(0, text.lastIndexOf(LineBreak) + 1)
      .split(LineBreak)
      .filter(line => line.length > 0)
  }

  /**
   * Append lines to a file, creating it. A last line whose writer died is
   * removed first, so that the first one appended does not continue it; the
   * caller holds the lock its writers share. Of the file only its last byte is
   * read, or its last line when that was not finished.
   *
   * @param file - The file.
   * @param lines - The lines, without their line breaks.
   */
  export function appendLines(file: string, lines: string[]): void {
    if (lines.length === 0) return
    Fs.mkdirSync(Path.dirname(file), { recursive: true })
    const descriptor = Fs.openSync(file, OpenFlag)
    try {
      removeUnfinishedLine(file, descriptor)
      Fs.appendFileSync(descriptor, lines.map(line => `${line}${LineBreak}`).join(""))
    } finally {
      Fs.closeSync(descriptor)
    }
  }

  /**
   * Write a whole file, creating it: a reader sees what it held before, or all
   * of what is written, never a part; the caller holds the lock its writers
   * share.
   *
   * @param file - The file.
   * @param text - What it holds from now on.
   */
  export function replace(file: string, text: string): void {
    const temporaryFile = `${file}${TemporarySuffix}`
    Fs.mkdirSync(Path.dirname(file), { recursive: true })
    Fs.writeFileSync(temporaryFile, text)
    Fs.renameSync(temporaryFile, file)
  }

  /** What a read gives, or `absent` when there is nothing at its path; any other failure is thrown. */
  function unlessAbsent<T>(read: () => T, absent: T): T {
    return Either.try(read).match({
      Left: (error: NodeJS.ErrnoException) => {
        if (error.code !== ConfinedDirectory.AbsenceCode.ENOENT) throw error
        return absent
      },
      Right: identity<T>
    })
  }

  /** How a file of lines is opened: to be read and appended to, and created when there is none. */
  const OpenFlag = "a+"

  /** Cut an open file after its last line break. */
  function removeUnfinishedLine(file: string, descriptor: number): void {
    const { size } = Fs.fstatSync(descriptor),
      end = finishedSize(file, descriptor, size, 1)
    if (end === size) return
    log.warn(`[explorer] ${file} ends in a line that was never finished; removing it`)
    Fs.ftruncateSync(descriptor, end)
  }

  /** How many of an open file's first `end` bytes its finished lines are, sought back from there, the first `length` bytes at once. */
  function finishedSize(file: string, descriptor: number, end: number, length: number): number {
    if (end === 0) return 0
    const chunk = Buffer.alloc(Math.min(length, end)),
      start = end - chunk.length
    // A part taken for the whole could hide a line break, and the lines up to it would be cut off.
    Assert.equal(Fs.readSync(descriptor, chunk, 0, chunk.length, start), chunk.length, `${file} could not be read in full`)
    const position = chunk.lastIndexOf(LineBreak)
    return position >= 0 ? start + position + 1 : finishedSize(file, descriptor, start, TailChunkBytes)
  }
}
