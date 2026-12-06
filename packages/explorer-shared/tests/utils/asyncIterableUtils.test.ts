import { setImmediate as nextTurn } from "node:timers/promises"

import { collectAsyncIterable, mapAsyncIterable, mergeAsyncIterables } from "@wireio/explorer-shared"
import { Deferred } from "@wireio/shared"

/** Yield `values`, in order. */
async function* yieldAll<T>(values: T[]): AsyncGenerator<T> {
  yield* values
}

/** Yield `values` once `gate` opens. */
async function* yieldWhenOpen<T>(gate: Promise<void>, values: T[]): AsyncGenerator<T> {
  await gate
  yield* values
}

/** Yield `values`, then open `gate`. */
async function* yieldThenOpen<T>(values: T[], gate: Deferred<void>): AsyncGenerator<T> {
  yield* values
  gate.resolve()
}

/** Fail on the next turn without a value. */
async function* failSoon(message: string): AsyncGenerator<string> {
  await Promise.resolve()
  yield* []
  throw new Error(message)
}

/** Yield `value`, then wait forever; `onClose` runs if it is ever closed. */
async function* yieldThenWait(value: string, onClose: () => void): AsyncGenerator<string> {
  try {
    yield value
    await new Deferred<void>().promise
  } finally {
    onClose()
  }
}

/** Yield `name` forever, recording it in `closed` when closed. */
async function* yieldForever(name: string, closed: string[]): AsyncGenerator<string> {
  try {
    while (true) yield name
  } finally {
    closed.push(name)
  }
}

describe("asyncIterableUtils", () => {
  it("maps and collects", async () => {
    expect(await collectAsyncIterable(mapAsyncIterable(yieldAll([1, 2, 3]), value => value * 10))).toEqual([10, 20, 30])
    expect(await collectAsyncIterable(yieldAll([]))).toEqual([])
  })

  describe("mergeAsyncIterables", () => {
    it("yields each value as it arrives and ends when every iterable has", async () => {
      const gate = new Deferred<void>()
      expect(
        await collectAsyncIterable(mergeAsyncIterables([yieldWhenOpen(gate.promise, ["slow"]), yieldThenOpen(["fast-1", "fast-2"], gate)]))
      ).toEqual(["fast-1", "fast-2", "slow"])
    })

    it("ends at once without iterables", async () => {
      expect(await collectAsyncIterable(mergeAsyncIterables([]))).toEqual([])
    })

    it("stops with the first error without waiting for an iterable that is busy", async () => {
      const onClose = jest.fn()
      await expect(collectAsyncIterable(mergeAsyncIterables([yieldThenWait("first", onClose), failSoon("node down")]))).rejects.toThrow(
        "node down"
      )
      expect(onClose).not.toHaveBeenCalled()
    })

    it("closes every iterable when the consumer stops early", async () => {
      const closed: string[] = [],
        seen: string[] = []
      for await (const value of mergeAsyncIterables([yieldForever("a", closed), yieldForever("b", closed)])) {
        seen.push(value)
        break
      }
      await nextTurn()
      expect(seen).toHaveLength(1)
      expect(closed.sort()).toEqual(["a", "b"])
    })
  })
})
