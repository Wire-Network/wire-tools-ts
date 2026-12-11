import { identity, isPlainObject, mapKeys, mapValues } from "lodash"
import { match, P } from "ts-pattern"

/**
 * Text that comes from a chain, as a terminal may show it. Anybody can put
 * any characters in a transaction, and some of them are orders to a terminal
 * (clear the screen, go back over a line, reverse the reading order), which
 * would let it forge what is shown.
 */
export namespace textUtils {
  /** The control characters, and those that change the reading order. */
  export const ControlCharacters = /[\p{Cc}\p{Bidi_Control}]/gu
  /** How the usual control characters are escaped; any other is `\uXXXX`. */
  export const Escapes: Record<string, string> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" }
  /** Starts a character escaped by its code. */
  export const CodePrefix = "\\u"
  /** The base of an escaped character's code. */
  export const CodeRadix = 16
  /** The hex digits of an escaped character's code. */
  export const CodeDigits = 4

  /**
   * A string with its control characters escaped. A string already escaped
   * stays as it is.
   *
   * @param text - Any string.
   * @returns The string, in one line and without any order to a terminal.
   */
  export function escapeControls(text: string): string {
    return text.replace(ControlCharacters, character => Escapes[character] ?? escapeCode(character))
  }

  /**
   * A value with the control characters of every string in it escaped: the
   * elements of lists, and the keys and values of plain objects, at any depth.
   * Anything else (a number, a time) is returned as it is.
   *
   * @param value - Any value.
   * @returns The value as a terminal may show it.
   */
  export function printable<T>(value: T): T {
    return match(value as unknown)
      .with(P.string, escapeControls)
      .with(P.array(), elements => elements.map(printable))
      .when(isPlainObject, record => mapKeys(mapValues(record as Record<string, unknown>, printable), (_member, key) => escapeControls(key)))
      .otherwise(identity) as T
  }

  /**
   * A character by its code.
   *
   * @param character - The character.
   * @returns `\uXXXX`.
   */
  export function escapeCode(character: string): string {
    return `${CodePrefix}${character.charCodeAt(0).toString(CodeRadix).padStart(CodeDigits, "0")}`
  }
}
