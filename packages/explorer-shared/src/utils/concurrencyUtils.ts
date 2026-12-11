import Assert from "node:assert"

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
  Assert.ok(
    Number.isSafeInteger(concurrency) && concurrency >= MinimumConcurrency,
    `concurrency must be a whole number of at least ${MinimumConcurrency}, got ${concurrency}`
  )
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
