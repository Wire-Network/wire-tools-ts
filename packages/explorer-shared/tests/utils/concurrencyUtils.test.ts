import { mapConcurrent } from "@wireio/explorer-shared"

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

  it("maps an empty list, and runs one at a time below a concurrency of one", async () => {
    await expect(mapConcurrent([], 4, async item => String(item))).resolves.toEqual([])
    let inFlight = 0,
      most = 0
    await mapConcurrent([1, 2, 3], 0, async item => {
      inFlight++
      most = Math.max(most, inFlight)
      await after(1, item)
      inFlight--
    })
    expect(most).toBe(1)
  })

  it("rejects with the first failure", async () => {
    await expect(
      mapConcurrent([1, 2], 2, async item => {
        if (item === 2) throw new Error("two failed")
        return item
      })
    ).rejects.toThrow("two failed")
  })
})
