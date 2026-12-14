import {
  collectAsyncIterable,
  DefaultConcurrency,
  mapConcurrent,
  mapConcurrentIterable,
  MinimumConcurrency,
  UnlimitedConcurrency
} from "@wireio/explorer-shared"
import { Deferred } from "@wireio/shared"
import { range } from "lodash"

import { InFlightCounter } from "./InFlightCounter.js"

/** A promise resolved after `turns` turns of the event loop. */
function after<T>(turns: number, value: T): Promise<T> {
  return turns <= 0 ? Promise.resolve(value) : new Promise(resolve => setImmediate(() => resolve(after(turns - 1, value))))
}

describe("mapConcurrent", () => {
  it("starts items in order, keeps at most `concurrency` in flight, and returns results in the items' order", async () => {
    const started: number[] = []
    let inFlight = 0,
      most = 0
    const results = await mapConcurrent([5, 1, 4, 2, 3], 2, async (item, position) => {
      started.push(position)
      inFlight++
      most = Math.max(most, inFlight)
      const value = await after(item, item * 10)
      inFlight--
      return value
    })
    expect(started).toEqual([0, 1, 2, 3, 4])
    expect(most).toBe(2)
    expect(results).toEqual([50, 10, 40, 20, 30])
  })

  it.each([
    [MinimumConcurrency, 1],
    [DefaultConcurrency, 4],
    [UnlimitedConcurrency, 20]
  ])("keeps at most %i of twenty in flight", async (concurrency, peak) => {
    const counter = new InFlightCounter()
    await mapConcurrent(range(20), concurrency, counter.count(String))
    expect(counter.peak).toBe(peak)
  })

  it("maps an empty list, and fewer items than may be in flight", async () => {
    await expect(mapConcurrent([], 4, async item => String(item))).resolves.toEqual([])
    await expect(mapConcurrent([1, 2], 4, async item => item * 10)).resolves.toEqual([10, 20])
  })

  it.each([Number.NaN, undefined, 0, -1, 1.5, Infinity])("refuses a concurrency of %p, mapping nothing", async concurrency => {
    const mapper = jest.fn(async (item: number) => item * 10)
    await expect(mapConcurrent([1, 2, 3], concurrency, mapper)).rejects.toThrow(
      `concurrency must be a whole number of at least ${MinimumConcurrency}, got ${concurrency}`
    )
    await expect(mapConcurrent([], concurrency, mapper)).rejects.toThrow("concurrency must be")
    expect(mapper).not.toHaveBeenCalled()
  })

  it("rejects with the first failure, not that of the first item", async () => {
    const failing = mapConcurrent([3, 1, 2], 3, async item => {
      await after(item, item)
      throw new Error(`${item} failed`)
    })
    await expect(failing).rejects.toThrow("1 failed")
  })

  it("starts no item after a failure, and waits for those in flight", async () => {
    const started: number[] = [],
      finished: number[] = []
    let rejected = false
    const failing = mapConcurrent([1, 4, 2, 3, 5], 3, async item => {
      started.push(item)
      await after(item, item)
      if (item === 1) throw new Error("one failed")
      finished.push(item)
    })
    failing.catch(() => {
      rejected = true
    })
    await after(3, undefined)
    expect(rejected).toBe(false)
    await expect(failing).rejects.toThrow("one failed")
    expect(started).toEqual([1, 4, 2])
    expect(finished).toEqual([2, 4])
  })

  it("starts no item after one whose mapper throws before it returns a promise", async () => {
    const started: number[] = []
    await expect(
      mapConcurrent([1, 2, 3], 1, (item): Promise<number> => {
        started.push(item)
        throw new Error(`${item} failed`)
      })
    ).rejects.toThrow("1 failed")
    expect(started).toEqual([1])
  })
})

describe("mapConcurrentIterable", () => {
  /** Items mapped by a mapper that waits for each item's release, and what it started and finished. */
  function heldMapper(count: number) {
    const releases = range(count).map(() => new Deferred<void>()),
      started: number[] = [],
      finished: number[] = [],
      mapper = async (item: number) => {
        started.push(item)
        await releases[item].promise
        finished.push(item)
        return item * 10
      }
    return { releases, started, finished, mapper }
  }

  it("yields the results in the items' order, starting items in order with at most `concurrency` in flight", async () => {
    const started: number[] = []
    let inFlight = 0,
      most = 0
    const results = await collectAsyncIterable(
      mapConcurrentIterable([5, 1, 4, 2, 3], 2, async (item, position) => {
        started.push(position)
        inFlight++
        most = Math.max(most, inFlight)
        const value = await after(item, item * 10)
        inFlight--
        return value
      })
    )
    expect(started).toEqual([0, 1, 2, 3, 4])
    expect(most).toBe(2)
    expect(results).toEqual([50, 10, 40, 20, 30])
  })

  it.each([
    [MinimumConcurrency, 1],
    [DefaultConcurrency, 4],
    [UnlimitedConcurrency, 20]
  ])("keeps at most %i of twenty in flight", async (concurrency, peak) => {
    const counter = new InFlightCounter()
    await collectAsyncIterable(mapConcurrentIterable(range(20), concurrency, counter.count(String)))
    expect(counter.peak).toBe(peak)
  })

  it("yields a result while a later item is still running", async () => {
    const { releases, finished, mapper } = heldMapper(3),
      results = mapConcurrentIterable([0, 1, 2], 3, mapper)
    releases[0].resolve()
    await expect(results.next()).resolves.toEqual({ value: 0, done: false })
    expect(finished).toEqual([0])
    releases[2].resolve()
    releases[1].resolve()
    await expect(collectAsyncIterable(results)).resolves.toEqual([10, 20])
  })

  it("starts an item only as an earlier result is yielded, so a slow first item bounds the lookahead", async () => {
    const { releases, started, mapper } = heldMapper(6),
      results = mapConcurrentIterable(range(6), 2, mapper),
      first = results.next()
    releases[1].resolve()
    await after(5, undefined)
    expect(started).toEqual([0, 1])
    releases[0].resolve()
    await expect(first).resolves.toEqual({ value: 0, done: false })
    expect(started).toEqual([0, 1, 2])
    range(2, 6).forEach(item => releases[item].resolve())
    await expect(collectAsyncIterable(results)).resolves.toEqual([10, 20, 30, 40, 50])
  })

  it("yields every result before a failure, then throws it, starting no item once it failed", async () => {
    const started: number[] = [],
      yielded: number[] = [],
      consume = async (): Promise<void> => {
        for await (const value of mapConcurrentIterable([1, 2, 3, 4, 5, 6], 3, async item => {
          started.push(item)
          await after(item === 2 ? 1 : 4, undefined)
          if (item === 2) throw new Error("two failed")
          return item
        })) {
          yielded.push(value)
        }
      }
    await expect(consume()).rejects.toThrow("two failed")
    expect(yielded).toEqual([1])
    expect(started).toEqual([1, 2, 3])
  })

  it.each([
    ["rejects", (item: number) => (item === 2 ? Promise.reject(new Error("two failed")) : Promise.resolve(item))],
    [
      "throws before returning a promise",
      (item: number) => {
        if (item === 2) throw new Error("two failed")
        return Promise.resolve(item)
      }
    ]
  ])("yields the results before an item whose mapper %s, then throws its failure, starting no item after it", async (_how, map) => {
    const started: number[] = [],
      yielded: number[] = [],
      consume = async (): Promise<void> => {
        for await (const value of mapConcurrentIterable([1, 2, 3], 1, (item: number) => {
          started.push(item)
          return map(item)
        })) {
          yielded.push(value)
        }
      }
    await expect(consume()).rejects.toThrow("two failed")
    expect(yielded).toEqual([1])
    expect(started).toEqual([1, 2])
  })

  it("waits for the items in flight when the consumer stops early, starting no other", async () => {
    const { releases, started, finished, mapper } = heldMapper(5),
      results = mapConcurrentIterable(range(5), 3, mapper)
    releases[0].resolve()
    await expect(results.next()).resolves.toEqual({ value: 0, done: false })
    let closed = false
    const closing = results.return(undefined).then(() => {
      closed = true
    })
    await after(5, undefined)
    expect(closed).toBe(false)
    range(1, 5).forEach(item => releases[item].resolve())
    await closing
    expect(started).toEqual([0, 1, 2, 3])
    expect(finished).toEqual([0, 1, 2, 3])
  })

  it("maps an empty list", async () => {
    await expect(collectAsyncIterable(mapConcurrentIterable([], 4, async item => String(item)))).resolves.toEqual([])
  })

  it.each([Number.NaN, undefined, 0, -1, 1.5, Infinity])("refuses a concurrency of %p, mapping nothing", async concurrency => {
    const mapper = jest.fn(async (item: number) => item * 10)
    await expect(collectAsyncIterable(mapConcurrentIterable([1, 2, 3], concurrency, mapper))).rejects.toThrow(
      `concurrency must be a whole number of at least ${MinimumConcurrency}, got ${concurrency}`
    )
    expect(mapper).not.toHaveBeenCalled()
  })
})
