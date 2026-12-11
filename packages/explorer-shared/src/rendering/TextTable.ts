import { stripVTControlCharacters } from "node:util"

import { identity } from "lodash"

/** How a column's cells line up (identity enum). */
export enum TextTableAlign {
  /** Text, padded on the right. */
  left = "left",
  /** Numbers, padded on the left so their last digits line up. */
  right = "right"
}

/** One column of a {@link TextTable}. */
export interface TextTableColumn {
  /** The heading. */
  header: string
  /** How its cells line up (default {@link TextTableAlign.left}). */
  align?: TextTableAlign
  /** Leave the column out when every cell is empty. */
  omitEmpty?: boolean
}

/**
 * Aligned text columns: a heading row, then one row per item, each column as
 * wide as its widest cell. Widths ignore ANSI colour codes, so cells may be
 * coloured. Trailing spaces are trimmed from every line.
 */
export namespace TextTable {
  /** The space between columns. */
  export const ColumnGap = "  "

  /** How a table is drawn. */
  export interface Options {
    /** Styles the heading row (default unchanged). */
    header?: (text: string) => string
  }

  /**
   * The table's lines.
   *
   * @param columns - The columns.
   * @param rows - One list of cells per row, in column order (a missing cell is empty).
   * @param options - How it is drawn.
   * @returns The heading line, then one line per row; no lines when there are no rows.
   */
  export function render(columns: TextTableColumn[], rows: string[][], options: Options = {}): string[] {
    if (rows.length === 0) return []
    const { header = identity<string> } = options,
      kept = columns
        .map((column, position) => ({ column, position }))
        .filter(({ column, position }) => !column.omitEmpty || rows.some(row => (row[position] ?? "") !== "")),
      widths = kept.map(({ column, position }) => Math.max(width(column.header), ...rows.map(row => width(row[position] ?? "")))),
      line = (cells: string[]) =>
        cells
          .map((cell, index) => pad(cell, widths[index], kept[index].column.align))
          .join(ColumnGap)
          .trimEnd()
    return [
      header(line(kept.map(({ column }) => column.header))),
      ...rows.map(row => line(kept.map(({ position }) => row[position] ?? "")))
    ]
  }

  /**
   * The width a cell takes on a terminal (its ANSI colour codes take none).
   *
   * @param text - The cell.
   * @returns Its visible length.
   */
  export function width(text: string): number {
    return stripVTControlCharacters(text).length
  }

  /** A cell padded to a width. */
  function pad(cell: string, cellWidth: number, align: TextTableAlign = TextTableAlign.left): string {
    const padding = " ".repeat(Math.max(0, cellWidth - width(cell)))
    return align === TextTableAlign.right ? `${padding}${cell}` : `${cell}${padding}`
  }
}
