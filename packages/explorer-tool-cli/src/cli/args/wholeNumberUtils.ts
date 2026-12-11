import { ExplorerUsageError } from "../exit/index.js"

/**
 * A numeric flag's value, known to be a whole number. yargs reads a flag that
 * is no number (`--last abc`) as `NaN`, and one that is empty (`--last=`) as 0.
 *
 * @param flag - The flag's name, without its dashes.
 * @param value - Its parsed value; `undefined` when it was not given.
 * @param minimum - The least it may be.
 * @returns The value.
 * @throws {@link ExplorerUsageError} when it was given and is not a whole number of at least `minimum`.
 */
export function assertWholeNumber(flag: string, value: number, minimum: number): number {
  if (value != null && !(Number.isSafeInteger(value) && value >= minimum)) {
    throw new ExplorerUsageError(`--${flag} must be a whole number of at least ${minimum}, got ${value}`)
  }
  return value
}
