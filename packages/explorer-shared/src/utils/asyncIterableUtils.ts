import { Deferred, getLogger } from "@wireio/shared"

const log = getLogger(__filename)

/** What one read of one of several iterators came to. */
interface IteratorStep<T> {
  /** The iterator's position in the merged list. */
  index: number
  /** Its result, unless it failed. */
  result?: IteratorResult<T>
  /** Why it failed, if it did. */
  failure?: IteratorFailure
}

/** A failed read; what it threw may be any value, so it is held in a member of its own. */
interface IteratorFailure {
  /** What the read threw. */
  error: unknown
}

/**
 * Each value of an async iterable, transformed.
 *
 * @param iterable - The values.
 * @param transform - Applied to each.
 * @returns The transformed values, in order.
 */
export async function* mapAsyncIterable<T, U>(
  iterable: AsyncIterable<T>,
  transform: (value: T) => U
): AsyncGenerator<U> {
  for await (const value of iterable) yield transform(value)
}

/**
 * Every value of an async iterable.
 *
 * @param iterable - The values; must end.
 * @returns The values, in order.
 */
export async function collectAsyncIterable<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = []
  for await (const value of iterable) values.push(value)
  return values
}

/**
 * The values of several async iterables, each as soon as it arrives. Ends when
 * every iterable has ended; an error from one ends the merge with that error,
 * which a consumer busy with a value meets when it reads on. None is kept
 * waiting by one that always has a value: of those ready, the one ready longest
 * is next. Each read is waited for once, however many values the others yield
 * meanwhile, so merging a quiet iterable with a busy one takes no more memory
 * as it goes on.
 * When the merge stops early (an error, or the consumer stops reading), every
 * iterable still running is asked to close without waiting for it: one busy
 * in an `await` closes only when that await settles, so a producer that waits
 * on a timer should also take an abort signal.
 *
 * @param iterables - The iterables.
 * @returns Their values in arrival order.
 */
export async function* mergeAsyncIterables<T>(iterables: AsyncIterable<T>[]): AsyncGenerator<T> {
  const iterators = iterables.map(iterable => iterable[Symbol.asyncIterator]()),
    running = new Set(iterators.keys()),
    ready: IteratorStep<T>[] = []
  let arrival = new Deferred<void>()
  const arrive = (step: IteratorStep<T>): void => {
      ready.push(step)
      arrival.resolve()
    },
    read = (index: number): void => {
      iterators[index].next().then(
        result => arrive({ index, result }),
        error => {
          // The merge may have stopped, and then no consumer meets it.
          log.debug(`[explorer] merged iterable ${index} failed: ${error}`)
          arrive({ index, failure: { error } })
        }
      )
    }
  try {
    running.forEach(read)
    while (running.size > 0) {
      if (ready.length === 0) {
        arrival = new Deferred()
        await arrival.promise
      }
      const { index, result, failure } = ready.shift()
      if (failure != null || result.done) running.delete(index)
      if (failure != null) throw failure.error
      if (!result.done) {
        read(index)
        yield result.value
      }
    }
  } finally {
    running.forEach(index => {
      iterators[index]
        .return?.()
        .catch(error => log.debug(`[explorer] merged iterable ${index} did not close: ${error}`))
    })
  }
}
