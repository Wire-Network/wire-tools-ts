import Assert from "node:assert"

import { Either } from "@3fv/prelude-ts"
import { range } from "lodash"

/** The fewest mappers {@link mapConcurrent} runs at once. */
export const MinimumConcurrency = 1
/** Reads in flight at once by default, where the node is one that may limit request rates (a public one). */
export const DefaultConcurrency = 4
/** No limit on the reads in flight, where the node is a cluster's own. */
export const UnlimitedConcurrency = Number.MAX_SAFE_INTEGER

/**
 * Map items through an async function, at most `concurrency` at once, starting
 * them in the items' order — so a mapper that records what it starts records
 * in that order too. Once one fails no other is started, and those in flight
 * are waited for: when this settles, no mapper is still running.
 *
 * @param items - The items.
 * @param concurrency - The most mappers in flight (a whole number, at least {@link MinimumConcurrency}).
 * @param mapper - The async function.
 * @returns The results, in the items' order.
 * @throws The first failure, or when the concurrency is not such a number:
 *   with none in flight no item would be mapped.
 */
export async function mapConcurrent<T, R>(items: T[], concurrency: number, mapper: (item: T, position: number) => Promise<R>): Promise<R[]> {
  assertConcurrency(concurrency)
  const results = new Array<R>(items.length),
    queue = items.map((item, position) => ({ item, position })),
    worker = async (): Promise<void> => {
      for (let next = queue.shift(); next != null; next = queue.shift()) {
        try {
          results[next.position] = await mapper(next.item, next.position)
        } catch (error) {
          queue.length = 0
          throw error
        }
      }
    },
    workers = range(Math.min(concurrency, items.length)).map(worker)
  await Promise.all(workers).finally(() => Promise.allSettled(workers))
  return results
}

/**
 * {@link mapConcurrent}, yielding each result as soon as it and every earlier
 * one are ready, so a slow item holds back only the results after it. Mappers
 * start in the items' order, at most `concurrency` at once; one starts only as
 * an earlier result is yielded, so at most `concurrency` results are ever
 * waiting (the lookahead is bounded however slow an item is). Once one fails
 * (its promise rejects, or the mapper throws before returning one) no other is
 * started; every result before it is still yielded, then its failure is
 * thrown. However the iteration ends (all yielded, a failure, or the
 * consumer stopping early), the mappers in flight are waited for: when it ends,
 * no mapper is still running.
 *
 * @param items - The items.
 * @param concurrency - The most mappers in flight (a whole number, at least {@link MinimumConcurrency}).
 * @param mapper - The async function.
 * @returns The results, in the items' order.
 * @throws The first failure in the items' order, or when the concurrency is not such a number (before any item is mapped).
 */
export async function* mapConcurrentIterable<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T, position: number) => Promise<R>
): AsyncGenerator<R> {
  assertConcurrency(concurrency)
  const running: Promise<Either<unknown, R>>[] = []
  let next = 0,
    failed = false
  const fail = (error: unknown): Either<unknown, R> => {
      failed = true
      return Either.left<unknown, R>(error)
    },
    start = (): void => {
      if (failed || next >= items.length) return
      const position = next++
      running.push(
        Either.try(() => mapper(items[position], position)).match({
          Left: error => Promise.resolve(fail(error)),
          Right: pending => pending.then(value => Either.right<unknown, R>(value), fail)
        })
      )
    }
  try {
    range(Math.min(concurrency, items.length)).forEach(start)
    while (running.length > 0) {
      const result = (await running.shift())
        .ifLeft(error => {
          throw error
        })
        .getOrThrow()
      start()
      yield result
    }
  } finally {
    await Promise.allSettled(running)
  }
}

/**
 * Assert that `concurrency` is a whole number of at least {@link MinimumConcurrency}:
 * with none in flight no item would be mapped.
 */
function assertConcurrency(concurrency: number): void {
  Assert.ok(
    Number.isSafeInteger(concurrency) && concurrency >= MinimumConcurrency,
    `concurrency must be a whole number of at least ${MinimumConcurrency}, got ${concurrency}`
  )
}
