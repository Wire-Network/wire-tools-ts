import { DefaultConcurrency, mapConcurrent, MinimumConcurrency, UnlimitedConcurrency } from "@wireio/explorer-shared"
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
