import { range } from "lodash"

/**
 * Map items through an async function, at most `concurrency` at once, starting
 * them in the items' order — so a mapper that records what it starts records
 * in that order too.
 *
 * @param items - The items.
 * @param concurrency - The most mappers in flight (at least 1).
 * @param mapper - The async function.
 * @returns The results, in the items' order.
 */
export async function mapConcurrent<T, R>(items: T[], concurrency: number, mapper: (item: T, position: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length),
    queue = items.map((item, position) => ({ item, position })),
    worker = async (): Promise<void> => {
      for (let next = queue.shift(); next != null; next = queue.shift()) results[next.position] = await mapper(next.item, next.position)
    }
  await Promise.all(range(Math.max(1, Math.min(concurrency, items.length))).map(worker))
  return results
}
