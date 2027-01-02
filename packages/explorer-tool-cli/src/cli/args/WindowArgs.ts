import { TimeWindow, type TimeWindowOptions } from "@wireio/explorer-shared"
import type { Argv } from "yargs"

/** Parsed time-window flags. */
export interface WindowArgs {
  /** `--from`: the window's start. */
  from?: string
  /** `--to`: the window's end. */
  to?: string
  /** `--for`: the window's length. */
  for?: string
}

/** How the time-window flags spell an instant, for their descriptions. */
export const InstantSpellings = "18:35, 6:35pm, 18:35:10 (today, local time), -10m, now, or ISO 8601"

/** The time-window flags' names. */
export namespace WindowFlag {
  /** The window's start. */
  export const From = "from"
  /** The window's end. */
  export const To = "to"
  /** The window's length. */
  export const For = "for"
}

/** The flags that name one moment rather than bound a window. */
export namespace InstantFlag {
  /** The moment a view is chosen by (`wex staking submittal --at`). */
  export const At = "at"
}

/** How `--at` spells an instant, for its description: every spelling without a zone is UTC. */
export const UtcInstantSpellings =
  "2026-12-13 06:30 or 2026-12-13T06:30:00 (UTC), 06:30, 6:30pm or 06:30:10 (today, UTC), -2h (now less 2 hours), now, or ISO 8601 with Z or an offset"

/** The flags that take an instant, which may be a relative spelling such as `-10m`. */
export const InstantFlags = [WindowFlag.From, WindowFlag.To, InstantFlag.At] as const

/** What precedes a long flag on the command line. */
const LongFlagPrefix = "--"
/** What joins a long flag to its value in one argument. */
const FlagValueSeparator = "="

/**
 * Join each instant flag to a relative instant that follows it, `--from -10m`
 * becoming `--from=-10m`. Without this the parser reads `-10m` as the short
 * flags `-1`, `-0` and `-m` and refuses the command line.
 *
 * @param argv - The arguments (without node and script).
 * @returns The arguments, relative instants joined to their flags.
 */
export function joinRelativeInstants(argv: string[]): string[] {
  const flags = InstantFlags.map(flag => `${LongFlagPrefix}${flag}`)
  return argv.reduce<string[]>((joined, argument) => {
    const previous = joined.at(-1)
    return flags.includes(previous) && TimeWindow.RelativePattern.test(argument)
      ? [...joined.slice(0, -1), `${previous}${FlagValueSeparator}${argument}`]
      : [...joined, argument]
  }, [])
}

/**
 * Register the time-window flags.
 *
 * @param builder - The command's yargs builder.
 * @returns The builder.
 */
export function applyWindowArgs(builder: Argv): Argv {
  return builder
    .option(WindowFlag.From, { type: "string", describe: `the window's start: ${InstantSpellings}` })
    .option(WindowFlag.To, { type: "string", describe: `the window's end: ${InstantSpellings}` })
    .option(WindowFlag.For, {
      type: "string",
      describe:
        "the window's length (30s, 5m, 1h30m): forward from --from, back from --to, or alone the next stretch from now, followed live"
    })
}

/**
 * The window the flags describe, unresolved (`TimeWindow.resolve` reads it
 * against the current time when the command runs).
 *
 * @param args - The parsed flags.
 * @returns The window's spellings.
 */
export function toTimeWindowOptions(args: WindowArgs): TimeWindowOptions {
  const { from, to, for: duration } = args
  return { from, to, duration }
}
