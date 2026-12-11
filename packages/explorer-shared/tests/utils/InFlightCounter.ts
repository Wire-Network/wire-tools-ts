import { setImmediate as nextTurn } from "node:timers/promises"

/** Counts the reads that run at once. */
export class InFlightCounter {
  /** The most that ran at once. */
  peak = 0
  /** How many are running. */
  private running = 0

  /**
   * A read that is counted while it runs: a turn of the event loop at least,
   * so that those started together are seen together.
   *
   * @param read - The read.
   * @returns The counted read.
   */
  count<A extends unknown[], T>(read: (...callArguments: A) => T | Promise<T>): (...callArguments: A) => Promise<T> {
    return async (...callArguments) => {
      this.running++
      this.peak = Math.max(this.peak, this.running)
      try {
        await nextTurn()
        return await read(...callArguments)
      } finally {
        this.running--
      }
    }
  }
}
