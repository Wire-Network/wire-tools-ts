import Assert from "node:assert"

import { match, P } from "ts-pattern"

/**
 * How a caller names a window of time. Instants accept `now`, a relative offset
 * (`-10m`, `+1h30m`), a wall-clock time today in local time (`18:35`,
 * `18:35:10`, `6:35pm`, `6pm`) or any `Date`-parsable spelling (ISO 8601);
 * durations are one or more `<number><unit>` parts (`30s`, `5m`, `1h30m`,
 * `250ms`, `2d`).
 */
export interface TimeWindowOptions {
  /** The window's start instant. */
  from?: string
  /** The window's end instant. */
  to?: string
  /** The window's length, from {@link from}, back from {@link to}, or forward from now. */
  duration?: string
}

/** A resolved window of time to show chain activity in. */
export interface TimeWindow {
  /** The first instant included. */
  from: Date
  /** The last instant included. */
  to: Date
  /** Whether {@link to} is still in the future, so new activity is awaited until then. */
  follow: boolean
}

export namespace TimeWindow {
  /** A duration unit. */
  export enum DurationUnit {
    ms = "ms",
    s = "s",
    m = "m",
    h = "h",
    d = "d"
  }

  /** Milliseconds per {@link DurationUnit}. */
  export const DurationUnitMs: Readonly<Record<DurationUnit, number>> = {
    [DurationUnit.ms]: 1,
    [DurationUnit.s]: 1_000,
    [DurationUnit.m]: 60_000,
    [DurationUnit.h]: 3_600_000,
    [DurationUnit.d]: 86_400_000
  }

  /** A 12-hour clock suffix. */
  export enum Meridiem {
    am = "am",
    pm = "pm"
  }

  /**
   * The time zone a spelling without one is read in: a wall-clock time
   * (`18:35`) and a date-time that names no zone (`2026-12-13 06:30`). A
   * spelling that names its zone (`Z`, `+02:00`), a relative instant and `now`
   * mean the same instant in either.
   */
  export enum Zone {
    /** The host's local time zone. */
    local = "local",
    /** Coordinated Universal Time. */
    utc = "utc"
  }

  /** The instant spelling for the current time. */
  export const Now = "now"
  /** Hours on a 12-hour clock face; `12am` is hour 0 and `12pm` hour 12. */
  export const HoursPerMeridiem = 12
  /** Hours in a day. */
  export const HoursPerDay = 24
  /** Minutes in an hour, and seconds in a minute. */
  export const SexagesimalBase = 60

  /** Unit alternation, longest spelling first so `ms` is never read as `m` + `s`. */
  const UnitAlternation = Object.values(DurationUnit)
    .toSorted((left, right) => right.length - left.length)
    .join("|")

  /** One `<number><unit>` part of a duration. */
  export const DurationPartPattern = new RegExp(
    `(\\d+(?:\\.\\d+)?)(${UnitAlternation})`,
    "g"
  )
  /** A whole duration: one or more parts. */
  export const DurationPattern = new RegExp(
    `^(?:\\d+(?:\\.\\d+)?(?:${UnitAlternation}))+$`
  )
  /** A relative instant: a sign, then a duration. */
  export const RelativePattern = new RegExp(
    `^([+-])((?:\\d+(?:\\.\\d+)?(?:${UnitAlternation}))+)$`
  )
  /** A wall-clock time today: `H[:MM[:SS]]` with an optional `am` / `pm`. */
  export const ClockPattern = new RegExp(
    `^(\\d{1,2})(?::(\\d{2}))?(?::(\\d{2}))?\\s*(${Object.values(Meridiem).join("|")})?$`
  )
  /**
   * The only absolute spellings {@link Zone.utc} reads: an ISO 8601 date
   * `YYYY-MM-DD`, then optionally `T` (either case) or a space, a time
   * `H[H]:MM[:SS[.fraction]]` and a zone — `Z` (either case) or an offset
   * `±HH[[:]MM]`. A date-time without a zone is UTC; a fraction beyond the
   * millisecond is dropped.
   */
  export const UtcDateTimePattern = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?([Zz]|[+-]\d{2}(?::?\d{2})?)?)?$/
  /** An offset from UTC, `±HH[[:]MM]`, as {@link UtcDateTimePattern} captures it. */
  export const UtcOffsetPattern = /^([+-])(\d{2}):?(\d{2})?$/
  /** The zone designator of UTC itself, in lower case. */
  export const UtcDesignator = "z"
  /** The sign of an offset west of UTC, whose local time is behind it. */
  export const WestOffsetSign = "-"
  /** The digits of a millisecond field. */
  export const MillisecondDigits = 3
  /** The sign of a relative instant that points into the past. */
  export const PastSign = "-"

  /**
   * Resolve a window from its options:
   * - `duration` alone: from now until now + duration (follows new activity);
   * - `from` + `to`: exactly that span;
   * - `from` + `duration`: from `from` for `duration`;
   * - `to` + `duration`: the `duration` ending at `to`;
   * - `from` alone: from `from` until now.
   *
   * @param options - The window's instants and duration.
   * @param now - The current time (a parameter so callers and tests pin it).
   * @returns The window; `follow` is set when it ends in the future.
   * @throws When no start can be resolved, all three are given, or it ends before it starts.
   */
  export function resolve(
    options: TimeWindowOptions,
    now: Date = new Date()
  ): TimeWindow {
    const { from, to, duration } = options
    Assert.ok(
      !(from != null && to != null && duration != null),
      "TimeWindow: give at most two of from, to and duration"
    )
    Assert.ok(
      from != null || duration != null,
      "TimeWindow: give a start (from) or a duration"
    )
    const durationMs = duration == null ? null : parseDuration(duration),
      start =
        from != null
          ? parseInstant(from, now)
          : to != null
            ? new Date(parseInstant(to, now).getTime() - durationMs)
            : new Date(now),
      end =
        to != null
          ? parseInstant(to, now)
          : durationMs != null
            ? new Date(start.getTime() + durationMs)
            : new Date(now)
    Assert.ok(
      start.getTime() <= end.getTime(),
      `TimeWindow: the window ends (${end.toISOString()}) before it starts (${start.toISOString()})`
    )
    return { from: start, to: end, follow: end.getTime() > now.getTime() }
  }

  /**
   * An instant from its spelling (see {@link TimeWindowOptions}).
   *
   * @param text - The spelling.
   * @param now - The current time, which `now`, relative and wall-clock spellings resolve against.
   * @param zone - The zone a wall-clock time, or a date-time that names no zone, is read in (default {@link Zone.local});
   *   {@link Zone.utc} reads only {@link UtcDateTimePattern} as an absolute instant.
   * @returns The instant.
   * @throws When the spelling is none of the accepted forms, or (in {@link Zone.utc}) an absolute spelling other than {@link UtcDateTimePattern}.
   */
  export function parseInstant(text: string, now: Date = new Date(), zone: Zone = Zone.local): Date {
    const spelling = text.trim().toLowerCase()
    return match(spelling)
      .with(Now, () => new Date(now))
      .with(P.string.regex(RelativePattern), relative =>
        parseRelative(relative, now)
      )
      .with(P.string.regex(ClockPattern), clock => parseClock(clock, now, zone))
      .otherwise(() => parseAbsolute(text.trim(), zone))
  }

  /**
   * A duration from its spelling (`30s`, `5m`, `1h30m`, `250ms`, `2d`).
   *
   * @param text - The spelling.
   * @returns The duration in milliseconds.
   * @throws When the spelling is not a duration.
   */
  export function parseDuration(text: string): number {
    const spelling = text.trim().toLowerCase()
    Assert.ok(
      DurationPattern.test(spelling),
      `TimeWindow: "${text}" is not a duration (e.g. 30s, 5m, 1h30m)`
    )
    return Array.from(spelling.matchAll(DurationPartPattern)).reduce(
      (total, [, amount, unit]) =>
        total + Number(amount) * DurationUnitMs[unit as DurationUnit],
      0
    )
  }

  /** The units {@link formatDuration} spells, largest first: changing it changes how every duration prints. */
  export const FormatUnits: readonly DurationUnit[] = [DurationUnit.d, DurationUnit.h, DurationUnit.m, DurationUnit.s]

  /**
   * A duration in the spelling {@link parseDuration} reads: each unit of
   * {@link FormatUnits} it holds, largest first, the fraction of a second
   * dropped (`1h30m`, `20m`, `1d2h`).
   *
   * @param ms - The duration in milliseconds; a negative one counts as none.
   * @returns The spelling; `0s` under a second.
   */
  export function formatDuration(ms: number): string {
    const { parts } = FormatUnits.reduce(
      ({ rest, parts }, unit) => {
        const amount = Math.floor(rest / DurationUnitMs[unit])
        return { rest: rest - amount * DurationUnitMs[unit], parts: amount > 0 ? [...parts, `${amount}${unit}`] : parts }
      },
      { rest: Math.max(0, ms), parts: [] as string[] }
    )
    return parts.length === 0 ? `0${DurationUnit.s}` : parts.join("")
  }

  /**
   * Whether `time` falls inside `window` (both ends included).
   *
   * @param window - The window.
   * @param time - The instant.
   * @returns `true` when `window.from <= time <= window.to`.
   */
  export function contains(window: TimeWindow, time: Date): boolean {
    const at = time.getTime()
    return at >= window.from.getTime() && at <= window.to.getTime()
  }

  /**
   * Whether a window's activity can be read in full now: it was already over
   * when it was resolved, or it has ended since and what happened in its last
   * moments has had time to arrive. Ask before reading, not after: what is
   * read once it is over is complete.
   *
   * @param window - The window.
   * @param graceMs - How long after the window's end its last activity may still arrive, in milliseconds.
   * @param now - The current time, in milliseconds since the Unix epoch.
   * @returns `true` when nothing more arrives in it.
   */
  export function hasClosed(window: TimeWindow, graceMs = 0, now: number = Date.now()): boolean {
    return !window.follow || now > window.to.getTime() + graceMs
  }

  /** A `±<duration>` spelling against `now`. */
  function parseRelative(spelling: string, now: Date): Date {
    const [, sign, duration] = RelativePattern.exec(spelling),
      offsetMs = parseDuration(duration)
    return new Date(now.getTime() + (sign === PastSign ? -offsetMs : offsetMs))
  }

  /** A wall-clock spelling, today in `zone`. */
  function parseClock(spelling: string, now: Date, zone: Zone): Date {
    const [, hourText, minuteText = "0", secondText = "0", meridiem] =
        ClockPattern.exec(spelling),
      hour = Number(hourText),
      minute = Number(minuteText),
      second = Number(secondText),
      hourOfDay = match(meridiem as Meridiem)
        .with(Meridiem.am, () => hour % HoursPerMeridiem)
        .with(Meridiem.pm, () => (hour % HoursPerMeridiem) + HoursPerMeridiem)
        .otherwise(() => hour)
    Assert.ok(
      meridiem == null
        ? hour < HoursPerDay
        : hour >= 1 && hour <= HoursPerMeridiem,
      `TimeWindow: "${spelling}" has no hour ${hour}`
    )
    Assert.ok(
      minute < SexagesimalBase && second < SexagesimalBase,
      `TimeWindow: "${spelling}" is not a time of day`
    )
    const instant = new Date(now)
    match(zone)
      .with(Zone.local, () => instant.setHours(hourOfDay, minute, second, 0))
      .with(Zone.utc, () => instant.setUTCHours(hourOfDay, minute, second, 0))
      .exhaustive()
    return instant
  }

  /**
   * An absolute instant. {@link Zone.local} reads any `Date`-parsable spelling
   * (ISO 8601 and friends). {@link Zone.utc} reads {@link UtcDateTimePattern}
   * only, so a spelling it cannot place in UTC is refused rather than read in
   * the host's zone.
   */
  function parseAbsolute(text: string, zone: Zone): Date {
    const instant = match(zone)
      .with(Zone.local, () => new Date(text))
      .with(Zone.utc, () => {
        const fields = UtcDateTimePattern.exec(text)
        return fields == null ? new Date(Number.NaN) : utcDateTime(fields)
      })
      .exhaustive()
    Assert.ok(
      !Number.isNaN(instant.getTime()),
      match(zone)
        .with(Zone.local, () => `TimeWindow: "${text}" is not an instant (now, -10m, 18:35, 6:35pm or ISO 8601)`)
        .with(
          Zone.utc,
          () => `TimeWindow: "${text}" is not an instant in UTC (now, -10m, 18:35, 6:35pm, 2026-12-13 06:30 or ISO 8601 with Z or an offset)`
        )
        .exhaustive()
    )
    return instant
  }

  /**
   * The instant of a {@link UtcDateTimePattern} match: its date and time read
   * as UTC, less its offset. A date or time that does not exist, or an offset
   * out of range, reads as not a date.
   */
  function utcDateTime(fields: RegExpExecArray): Date {
    const [, year, month, day, hour = "0", minute = "0", second = "0", fraction = "0", zone] = fields,
      [yearNumber, monthNumber, dayNumber, hourNumber, minuteNumber, secondNumber] = [year, month, day, hour, minute, second].map(Number),
      millisecond = Number(fraction.slice(0, MillisecondDigits).padEnd(MillisecondDigits, "0")),
      wall = new Date(Date.UTC(yearNumber, monthNumber - 1, dayNumber, hourNumber, minuteNumber, secondNumber, millisecond)),
      exact =
        wall.getUTCFullYear() === yearNumber &&
        wall.getUTCMonth() === monthNumber - 1 &&
        wall.getUTCDate() === dayNumber &&
        wall.getUTCHours() === hourNumber &&
        wall.getUTCMinutes() === minuteNumber &&
        wall.getUTCSeconds() === secondNumber
    return exact ? new Date(wall.getTime() - offsetMs(zone)) : new Date(Number.NaN)
  }

  /**
   * A zone's offset from UTC, in milliseconds: zero without a zone or for `Z`;
   * not a number for an offset whose hours or minutes are out of range.
   */
  function offsetMs(zone: string): number {
    const offset = zone == null || zone.toLowerCase() === UtcDesignator ? undefined : UtcOffsetPattern.exec(zone)
    if (offset == null) return 0
    const [, sign, hours, minutes = "0"] = offset,
      [hourNumber, minuteNumber] = [hours, minutes].map(Number),
      inRange = hourNumber < HoursPerDay && minuteNumber < SexagesimalBase,
      ms = (hourNumber * SexagesimalBase + minuteNumber) * DurationUnitMs[DurationUnit.m]
    return inRange ? (sign === WestOffsetSign ? -ms : ms) : Number.NaN
  }
}
