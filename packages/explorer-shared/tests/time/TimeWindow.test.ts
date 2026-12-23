import { TimeWindow } from "@wireio/explorer-shared"

/** 2026-12-04 18:40:00.000, local time. */
const Now = new Date(2026, 11, 4, 18, 40, 0, 0)
const MinuteMs = 60_000

/** The local time of day of `Now` at `hours:minutes:seconds`. */
function today(hours: number, minutes = 0, seconds = 0): Date {
  const instant = new Date(Now)
  instant.setHours(hours, minutes, seconds, 0)
  return instant
}

describe("TimeWindow", () => {
  describe("parseDuration", () => {
    it("adds every part of a compound duration", () => {
      expect(TimeWindow.parseDuration("1h30m")).toBe(90 * MinuteMs)
      expect(TimeWindow.parseDuration("1.5s")).toBe(1_500)
      expect(TimeWindow.parseDuration("250ms")).toBe(250)
      expect(TimeWindow.parseDuration(" 2D ")).toBe(2 * TimeWindow.DurationUnitMs.d)
    })

    it("refuses a spelling that is not a duration", () => {
      expect(() => TimeWindow.parseDuration("5 minutes")).toThrow(/is not a duration/)
      expect(() => TimeWindow.parseDuration("")).toThrow(/is not a duration/)
    })
  })

  describe("formatDuration", () => {
    it("spells each unit a duration holds, largest first, as parseDuration reads it", () => {
      expect(TimeWindow.formatDuration(20 * 60_000)).toBe("20m")
      expect(TimeWindow.formatDuration(90 * 60_000)).toBe("1h30m")
      expect(TimeWindow.formatDuration(26 * 3_600_000 + 5_000)).toBe("1d2h5s")
      expect(TimeWindow.parseDuration(TimeWindow.formatDuration(5_405_000))).toBe(5_405_000)
      expect(TimeWindow.FormatUnits).toEqual([TimeWindow.DurationUnit.d, TimeWindow.DurationUnit.h, TimeWindow.DurationUnit.m, TimeWindow.DurationUnit.s])
    })

    it("drops the fraction of a second, and spells less than a second or a negative duration as 0s", () => {
      expect(TimeWindow.formatDuration(61_999)).toBe("1m1s")
      expect(TimeWindow.formatDuration(999)).toBe("0s")
      expect(TimeWindow.formatDuration(0)).toBe("0s")
      expect(TimeWindow.formatDuration(-5_000)).toBe("0s")
    })
  })

  describe("parseInstant", () => {
    it("reads now", () => {
      expect(TimeWindow.parseInstant(" NOW ", Now)).toEqual(Now)
    })

    it("reads offsets into the past and the future", () => {
      expect(TimeWindow.parseInstant("-10m", Now)).toEqual(new Date(Now.getTime() - 10 * MinuteMs))
      expect(TimeWindow.parseInstant("+30s", Now)).toEqual(new Date(Now.getTime() + 30_000))
    })

    it("reads a 24-hour time of day as today, local time", () => {
      expect(TimeWindow.parseInstant("18:35", Now)).toEqual(today(18, 35))
      expect(TimeWindow.parseInstant("18:35:10", Now)).toEqual(today(18, 35, 10))
      expect(TimeWindow.parseInstant("7", Now)).toEqual(today(7))
    })

    it("reads am and pm", () => {
      expect(TimeWindow.parseInstant("6:35pm", Now)).toEqual(today(18, 35))
      expect(TimeWindow.parseInstant("12:05 PM", Now)).toEqual(today(12, 5))
      expect(TimeWindow.parseInstant("12am", Now)).toEqual(today(0))
      expect(TimeWindow.parseInstant("6:35am", Now)).toEqual(today(6, 35))
    })

    it("refuses an hour or minute the clock does not have", () => {
      expect(() => TimeWindow.parseInstant("13pm", Now)).toThrow(/has no hour 13/)
      expect(() => TimeWindow.parseInstant("25:00", Now)).toThrow(/has no hour 25/)
      expect(() => TimeWindow.parseInstant("18:61", Now)).toThrow(/is not a time of day/)
    })

    it("reads ISO 8601", () => {
      expect(TimeWindow.parseInstant("2026-12-04T18:35:00Z", Now)).toEqual(
        new Date(Date.UTC(2026, 11, 4, 18, 35))
      )
    })

    it("refuses an unreadable instant", () => {
      expect(() => TimeWindow.parseInstant("yesterday", Now)).toThrow(/is not an instant/)
    })

    it("reads a date-time that names no zone as local time by default", () => {
      expect(TimeWindow.parseInstant("2026-12-04T06:30:00", Now)).toEqual(new Date(2026, 11, 4, 6, 30))
      expect(TimeWindow.parseInstant("2026-12-04T06:30:00", Now, TimeWindow.Zone.local)).toEqual(new Date(2026, 11, 4, 6, 30))
    })
  })

  describe("parseInstant in UTC", () => {
    const Utc = TimeWindow.Zone.utc,
      /** 2026-12-04 18:40:00 UTC. */
      UtcNow = new Date(Date.UTC(2026, 11, 4, 18, 40))

    it("reads a date-time that names no zone as UTC, with a space or a T, to the millisecond", () => {
      expect(TimeWindow.parseInstant("2026-12-13 06:30", UtcNow, Utc)).toEqual(new Date(Date.UTC(2026, 11, 13, 6, 30)))
      expect(TimeWindow.parseInstant("2026-12-13T06:30:15", UtcNow, Utc)).toEqual(new Date(Date.UTC(2026, 11, 13, 6, 30, 15)))
      expect(TimeWindow.parseInstant(" 2026-12-13 06:30:15.5 ", UtcNow, Utc)).toEqual(new Date(Date.UTC(2026, 11, 13, 6, 30, 15, 500)))
      expect(TimeWindow.parseInstant("2026-12-13", UtcNow, Utc)).toEqual(new Date(Date.UTC(2026, 11, 13)))
    })

    it("reads a wall-clock time as today in UTC", () => {
      expect(TimeWindow.parseInstant("06:30", UtcNow, Utc)).toEqual(new Date(Date.UTC(2026, 11, 4, 6, 30)))
      expect(TimeWindow.parseInstant("6:30pm", UtcNow, Utc)).toEqual(new Date(Date.UTC(2026, 11, 4, 18, 30)))
    })

    it("keeps a named zone, a relative instant and now as they are", () => {
      expect(TimeWindow.parseInstant("2026-12-13T06:30:00+02:00", UtcNow, Utc)).toEqual(new Date(Date.UTC(2026, 11, 13, 4, 30)))
      expect(TimeWindow.parseInstant("2026-12-13T06:30:00Z", UtcNow, Utc)).toEqual(new Date(Date.UTC(2026, 11, 13, 6, 30)))
      expect(TimeWindow.parseInstant("-2h", UtcNow, Utc)).toEqual(new Date(Date.UTC(2026, 11, 4, 16, 40)))
      expect(TimeWindow.parseInstant("now", UtcNow, Utc)).toEqual(UtcNow)
    })

    it("reads a one-digit hour, a lower-case t or z, and a fraction beyond the millisecond as UTC", () => {
      expect(TimeWindow.parseInstant("2026-12-13 6:30", UtcNow, Utc)).toEqual(new Date(Date.UTC(2026, 11, 13, 6, 30)))
      expect(TimeWindow.parseInstant("2026-12-13t06:30", UtcNow, Utc)).toEqual(new Date(Date.UTC(2026, 11, 13, 6, 30)))
      expect(TimeWindow.parseInstant("2026-12-13T06:30:00.1239", UtcNow, Utc)).toEqual(new Date(Date.UTC(2026, 11, 13, 6, 30, 0, 123)))
      expect(TimeWindow.parseInstant("2026-12-13t06:30z", UtcNow, Utc)).toEqual(new Date(Date.UTC(2026, 11, 13, 6, 30)))
    })

    it("reads each offset spelling, east and west of UTC", () => {
      expect(TimeWindow.parseInstant("2026-12-13T06:30-05:00", UtcNow, Utc)).toEqual(new Date(Date.UTC(2026, 11, 13, 11, 30)))
      expect(TimeWindow.parseInstant("2026-12-13T06:30+0530", UtcNow, Utc)).toEqual(new Date(Date.UTC(2026, 11, 13, 1, 0)))
      expect(TimeWindow.parseInstant("2026-12-13T06:30+02", UtcNow, Utc)).toEqual(new Date(Date.UTC(2026, 11, 13, 4, 30)))
      expect(TimeWindow.UtcDesignator).toBe("z")
      expect(TimeWindow.WestOffsetSign).toBe("-")
    })

    it("refuses an absolute spelling it cannot place in UTC, rather than read it in the host's zone", () => {
      ;["2026/12/13 06:30", "Dec 13 2026 06:30", "13 December 2026", "2026-12-13T0630", "2026-12-13T06:30+24:00", "2026-12-13T06:30+05:60"].forEach(text =>
        expect(() => TimeWindow.parseInstant(text, UtcNow, Utc)).toThrow(/is not an instant in UTC .*ISO 8601 with Z or an offset/)
      )
    })

    it("refuses a zoneless date or time that does not exist", () => {
      expect(() => TimeWindow.parseInstant("2026-02-30 06:30", UtcNow, Utc)).toThrow(/is not an instant/)
      expect(() => TimeWindow.parseInstant("2026-12-13 24:30", UtcNow, Utc)).toThrow(/is not an instant/)
      expect(() => TimeWindow.parseInstant("2026-12-13 06:61", UtcNow, Utc)).toThrow(/is not an instant/)
    })

    it("names its zones by identity", () => {
      expect(Object.values(TimeWindow.Zone)).toEqual(["local", "utc"])
    })
  })

  describe("resolve", () => {
    it("runs a duration alone from now, following new activity", () => {
      expect(TimeWindow.resolve({ duration: "5m" }, Now)).toEqual({
        from: Now,
        to: new Date(Now.getTime() + 5 * MinuteMs),
        follow: true
      })
    })

    it("bounds a past window by from and to, without following", () => {
      expect(TimeWindow.resolve({ from: "6:35pm", to: "18:38" }, Now)).toEqual({
        from: today(18, 35),
        to: today(18, 38),
        follow: false
      })
    })

    it("ends a window with a start and a duration after the duration", () => {
      expect(TimeWindow.resolve({ from: "18:35", duration: "10m" }, Now)).toEqual({
        from: today(18, 35),
        to: today(18, 45),
        follow: true
      })
    })

    it("starts a window with an end and a duration before the end", () => {
      expect(TimeWindow.resolve({ to: "18:30", duration: "10m" }, Now)).toEqual({
        from: today(18, 20),
        to: today(18, 30),
        follow: false
      })
    })

    it("runs a window with only a start until now", () => {
      expect(TimeWindow.resolve({ from: "-10m" }, Now)).toEqual({
        from: new Date(Now.getTime() - 10 * MinuteMs),
        to: Now,
        follow: false
      })
    })

    it("refuses all three bounds", () => {
      expect(() => TimeWindow.resolve({ from: "18:00", to: "18:10", duration: "5m" }, Now)).toThrow(
        /at most two/
      )
    })

    it("refuses a window with neither a start nor a duration", () => {
      expect(() => TimeWindow.resolve({ to: "18:10" }, Now)).toThrow(/a start \(from\) or a duration/)
    })

    it("refuses a window that ends before it starts", () => {
      expect(() => TimeWindow.resolve({ from: "18:30", to: "18:20" }, Now)).toThrow(
        /ends .* before it starts/
      )
    })
  })

  describe("contains", () => {
    const window = { from: today(18, 35), to: today(18, 45), follow: false }

    it("includes both bounds", () => {
      expect(TimeWindow.contains(window, today(18, 35))).toBe(true)
      expect(TimeWindow.contains(window, today(18, 45))).toBe(true)
      expect(TimeWindow.contains(window, today(18, 40))).toBe(true)
    })

    it("excludes instants outside", () => {
      expect(TimeWindow.contains(window, today(18, 34, 59))).toBe(false)
      expect(TimeWindow.contains(window, today(18, 45, 1))).toBe(false)
    })
  })

  describe("hasClosed", () => {
    const window = { from: today(18, 35), to: today(18, 45), follow: true },
      end = window.to.getTime()

    it("is true only past a followed window's end and grace", () => {
      expect(TimeWindow.hasClosed(window, 0, end)).toBe(false)
      expect(TimeWindow.hasClosed(window, 0, end + 1)).toBe(true)
      expect(TimeWindow.hasClosed(window, 12_000, end + 12_000)).toBe(false)
      expect(TimeWindow.hasClosed(window, 12_000, end + 12_001)).toBe(true)
    })

    it("is always true of a window that had ended when it was resolved", () => {
      expect(TimeWindow.hasClosed({ ...window, follow: false }, 12_000, end - 1)).toBe(true)
    })

    it("takes the current time when none is given", () => {
      const now = Date.now()
      expect(TimeWindow.hasClosed({ ...window, to: new Date(now - 1_000) })).toBe(true)
      expect(TimeWindow.hasClosed({ ...window, to: new Date(now + 60_000) })).toBe(false)
    })
  })

  describe("units", () => {
    it("knows the length of every duration unit", () => {
      expect(Object.keys(TimeWindow.DurationUnitMs).toSorted()).toEqual(
        Object.values(TimeWindow.DurationUnit).toSorted()
      )
    })

    it("spells every enum member as its value", () => {
      Object.entries(TimeWindow.DurationUnit).forEach(([key, value]) => expect(value).toBe(key))
      Object.entries(TimeWindow.Meridiem).forEach(([key, value]) => expect(value).toBe(key))
    })
  })
})
