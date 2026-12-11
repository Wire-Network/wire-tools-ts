import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises"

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

/** Read at most `most` values into `seen`, busy with each until `work` is done. */
async function readBusily<T>(iterable: AsyncIterable<T>, seen: T[], work: () => Promise<unknown>, most: number): Promise<void> {
  for await (const value of iterable) {
    seen.push(value)
    if (seen.length === most) break
    await work()
  }
}

/** Yield `values`, then fail. */
async function* yieldThenFail<T>(values: T[], message: string): AsyncGenerator<T> {
  yield* values
  throw new Error(message)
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
  /** How long a consumer is busy with a value, in milliseconds. */
  const BusyMs = 15,
    /** The most values a consumer reads, of iterables that are to fail sooner. */
    MostValues = 4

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

    it("delivers an error met while the consumer is busy when it reads on, leaving no rejection unhandled", async () => {
      const unhandled = jest.fn(),
        seen: string[] = []
      process.on("unhandledRejection", unhandled)
      try {
        const merged = mergeAsyncIterables([yieldThenFail(["first"], "node down")])
        await expect(readBusily(merged, seen, () => delay(BusyMs), MostValues)).rejects.toThrow("node down")
      } finally {
        process.off("unhandledRejection", unhandled)
      }
      expect(seen).toEqual(["first"])
      expect(unhandled).not.toHaveBeenCalled()
    })

    it.each([0, 1])("stops with an iterable's error, though one that always has a value is at position %i", async position => {
      const iterables = [failSoon("node down")]
      iterables.splice(position, 0, yieldForever("value", []))
      await expect(readBusily(mergeAsyncIterables(iterables), [], nextTurn, MostValues)).rejects.toThrow("node down")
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
