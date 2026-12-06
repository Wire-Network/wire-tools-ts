import { getLogger } from "@wireio/shared"

const log = getLogger(__filename)

/** The next result of one of several iterators, tagged with which. */
interface IteratorStep<T> {
  /** The iterator's position in the merged list. */
  index: number
  /** Its result. */
  result: IteratorResult<T>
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
 * every iterable has ended; an error from one ends the merge with that error.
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
    step = (index: number): Promise<IteratorStep<T>> =>
      iterators[index].next().then(result => ({ index, result })),
    pending = new Map(iterators.map((_iterator, index) => [index, step(index)]))
  try {
    while (pending.size > 0) {
      const { index, result } = await Promise.race(pending.values())
      if (result.done) {
        pending.delete(index)
      } else {
        pending.set(index, step(index))
        yield result.value
      }
    }
  } finally {
    pending.forEach((next, index) => {
      next.catch(error => log.debug(`[explorer] merged iterable ${index} failed after the merge stopped: ${error}`))
      iterators[index]
        .return?.()
        .catch(error => log.debug(`[explorer] merged iterable ${index} did not close: ${error}`))
    })
  }
}
