import Fs from "node:fs"
import Path from "node:path"

import { getLogger } from "@wireio/shared"

const log = getLogger(__filename)

/**
 * Files one run writes while another reads them, and that a run may die in the
 * middle of writing: files of lines, only ever appended to, and whole files.
 */
export namespace fileUtils {
  /** What ends every line. */
  export const LineBreak = "\n"
  /** What a whole file is called while it is written. */
  export const TemporarySuffix = ".tmp"

  /**
   * A file's lines. A last line without its line break is still being written,
   * or its writer died; it is not one of them.
   *
   * @param file - The file.
   * @returns The lines, without empty ones; none when there is no such file.
   */
  export function readLines(file: string): string[] {
    if (!Fs.existsSync(file)) return []
    const text = Fs.readFileSync(file, "utf8")
    return text
      .slice(0, text.lastIndexOf(LineBreak) + 1)
      .split(LineBreak)
      .filter(line => line.length > 0)
  }

  /**
   * Append lines to a file, creating it. A last line whose writer died is
   * removed first, so that the first one appended does not continue it; the
   * caller holds the lock its writers share.
   *
   * @param file - The file.
   * @param lines - The lines, without their line breaks.
   */
  export function appendLines(file: string, lines: string[]): void {
    if (lines.length === 0) return
    Fs.mkdirSync(Path.dirname(file), { recursive: true })
    removeUnfinishedLine(file)
    Fs.appendFileSync(file, lines.map(line => `${line}${LineBreak}`).join(""))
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

  /** Cut a file after its last line break. */
  function removeUnfinishedLine(file: string): void {
    if (!Fs.existsSync(file)) return
    const content = Fs.readFileSync(file),
      end = content.lastIndexOf(LineBreak) + 1
    if (end === content.length) return
    log.warn(`[explorer] ${file} ends in a line that was never finished; removing it`)
    Fs.truncateSync(file, end)
  }
}
