import { range } from "lodash"

/**
 * Map items through an async function, at most `concurrency` at once, starting
 * them in the items' order — so a mapper that records what it starts records
 * in that order too. Once one fails no other is started, and those in flight
 * are waited for: when this settles, no mapper is still running.
 *
 * @param items - The items.
 * @param concurrency - The most mappers in flight (at least 1).
 * @param mapper - The async function.
 * @returns The results, in the items' order.
 * @throws The first failure.
 */
export async function mapConcurrent<T, R>(items: T[], concurrency: number, mapper: (item: T, position: number) => Promise<R>): Promise<R[]> {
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
    workers = range(Math.max(1, Math.min(concurrency, items.length))).map(worker)
  await Promise.all(workers).finally(() => Promise.allSettled(workers))
  return results
}
