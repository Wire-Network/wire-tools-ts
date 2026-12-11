import { identity } from "lodash"
import { match, P } from "ts-pattern"

/** JSON spelling of the package's values: bigints as decimal strings, everything else as `JSON.stringify` writes it. */
export namespace jsonUtils {
  /** Spaces per indent level of a pretty document. */
  export const PrettyIndent = 2

  /**
   * A `JSON.stringify` replacer writing bigints as decimal strings.
   *
   * @param _key - The member's key (unused).
   * @param value - The member's value.
   * @returns The value, a bigint as its decimal string.
   */
  export function bigintReplacer(_key: string, value: unknown): unknown {
    return match(value)
      .with(P.bigint, big => big.toString())
      .otherwise(identity)
  }

  /**
   * A value as a pretty JSON document ending in a newline.
   *
   * @param value - Any JSON-shaped value (bigints allowed).
   * @returns The document.
   */
  export function toDocument(value: unknown): string {
    return `${JSON.stringify(value, bigintReplacer, PrettyIndent)}\n`
  }

  /**
   * A value as one JSON line (for a JSON-lines file), ending in a newline.
   *
   * @param value - Any JSON-shaped value (bigints allowed).
   * @returns The line.
   */
  export function toLine(value: unknown): string {
    return `${JSON.stringify(value, bigintReplacer)}\n`
  }
}
