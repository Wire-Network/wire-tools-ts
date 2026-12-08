import Fs from "node:fs"
import Path from "node:path"

import { withFileLock } from "@wireio/cluster-tool"
import { SchemaCodec } from "@wireio/cluster-tool-shared"
import { getLogger } from "@wireio/shared"
import { groupBy } from "lodash"
import { z } from "zod"

import { EthereumLog, EthereumLogCodec } from "./EthereumLog.js"
import type { EthereumLogScanner } from "./EthereumLogScanner.js"

const log = getLogger(__filename)

/** How far one address's logs are cached. */
export const EthereumLogCacheEntrySchema = z.strictObject({
  /** The first block cached. */
  fromBlock: z.number().int().nonnegative(),
  /** The last block cached (always finalized when written). */
  scannedTo: z.number().int().nonnegative()
})

/** The cache's record of what it holds: per address (lower case), how far it is cached. */
export const EthereumLogCacheStateSchema = z.strictObject({
  /** Per address. */
  addresses: z.record(z.string(), EthereumLogCacheEntrySchema)
})

/** The cache's record of what it holds. */
export type EthereumLogCacheState = z.infer<typeof EthereumLogCacheStateSchema>

/** Validating codec for {@link EthereumLogCacheStateSchema}. */
export const EthereumLogCacheStateCodec = SchemaCodec.create<EthereumLogCacheState>(EthereumLogCacheStateSchema)

/**
 * A network profile's event logs on disk, so a view scans only the blocks it
 * has not seen: one JSON-lines file of raw logs per contract, and a state file
 * saying how far each is cached. Only finalized blocks are cached; newer ones
 * are read again on every run, so a reorganization never leaves a stale log.
 * Writes happen under the cache's file lock, so two runs scanning at once
 * never store a log twice.
 */
export class EthereumLogCache {
  /**
   * @param path - The cache directory (`<profile cache>/logs`).
   */
  constructor(readonly path: string) {}

  /**
   * The logs the addresses emitted from `fromBlock` to `toBlock`: blocks up to
   * `finalizedBlock` from the cache (scanning and storing those it lacks), and
   * the blocks after it scanned now. What the cache lacks is stored one
   * answered request at a time, so a scan that fails part way keeps every
   * window before the failure and the next run continues after it.
   *
   * @param scanner - Reads what the cache lacks.
   * @param addresses - The emitting contracts.
   * @param fromBlock - The first block (the deployment's).
   * @param toBlock - The last block.
   * @param finalizedBlock - The node's finalized block.
   * @returns The logs, in chain order.
   */
  async logs(
    scanner: EthereumLogScanner,
    addresses: string[],
    fromBlock: number,
    toBlock: number,
    finalizedBlock: number
  ): Promise<EthereumLog[]> {
    const keys = [...new Set(addresses.map(address => address.toLowerCase()))],
      state = await this.forgetLateStarts(keys, fromBlock),
      cacheTo = Math.min(toBlock, finalizedBlock),
      behind = keys
        .map(address => ({ address, next: (state.addresses[address]?.scannedTo ?? fromBlock - 1) + 1 }))
        .filter(({ next }) => next <= cacheTo),
      byNext = groupBy(behind, ({ next }) => next)
    for (const [next, group] of Object.entries(byNext)) {
      for await (const window of scanner.windows(group.map(({ address }) => address), Number(next), cacheTo)) {
        await this.store(window, fromBlock)
      }
    }
    const recent = toBlock > finalizedBlock ? await scanner.scan(keys, Math.max(finalizedBlock + 1, fromBlock), toBlock) : [],
      cached = keys.flatMap(address => this.read(address))
    return EthereumLog.ordered([...cached, ...recent]).filter(
      entry => EthereumLog.blockOf(entry) >= fromBlock && EthereumLog.blockOf(entry) <= toBlock
    )
  }

  /**
   * Under the cache's lock, forget each address whose cached logs start after
   * `fromBlock` (its logs are scanned again from there), and return the state.
   */
  private async forgetLateStarts(addresses: string[], fromBlock: number): Promise<EthereumLogCacheState> {
    return withFileLock(Path.join(this.path, EthereumLogCache.LockName), async () => {
      const state = this.readState(),
        late = addresses.filter(address => state.addresses[address] != null && state.addresses[address].fromBlock > fromBlock)
      late.forEach(address => {
        log.debug(`[explorer] cached logs of ${address} start after block ${fromBlock}; scanning it again`)
        Fs.rmSync(this.logsFile(address), { force: true })
        delete state.addresses[address]
      })
      if (late.length > 0) this.writeState(state)
      return state
    })
  }

  /** Delete everything cached (`--refresh`). */
  clear(): void {
    Fs.rmSync(this.path, { recursive: true, force: true })
  }

  /** The cache's state; empty when none is written. */
  readState(): EthereumLogCacheState {
    const file = Path.join(this.path, EthereumLogCache.StateFilename)
    return Fs.existsSync(file) ? EthereumLogCacheStateCodec.deserialize(Fs.readFileSync(file, "utf8")) : { addresses: {} }
  }

  /**
   * Keep one answered window, under the cache's lock: per address, the logs
   * after the block the cache already reaches appended (another run may have
   * stored part of the window meanwhile), and the window's last block recorded
   * as cached.
   */
  private async store(window: EthereumLogScanner.Window, fromBlock: number): Promise<void> {
    await withFileLock(Path.join(this.path, EthereumLogCache.LockName), async () => {
      const state = this.readState(),
        byAddress = groupBy(window.logs, entry => entry.address.toLowerCase())
      window.addresses
        .map(address => ({ address, cachedTo: state.addresses[address]?.scannedTo ?? fromBlock - 1 }))
        .filter(({ cachedTo }) => cachedTo < window.toBlock)
        .forEach(({ address, cachedTo }) => {
          this.append(address, (byAddress[address] ?? []).filter(entry => EthereumLog.blockOf(entry) > cachedTo))
          state.addresses[address] = { fromBlock: state.addresses[address]?.fromBlock ?? fromBlock, scannedTo: window.toBlock }
        })
      this.writeState(state)
    })
  }

  /** Write the cache's state. */
  private writeState(state: EthereumLogCacheState): void {
    Fs.mkdirSync(this.path, { recursive: true })
    Fs.writeFileSync(Path.join(this.path, EthereumLogCache.StateFilename), EthereumLogCacheStateCodec.serialize(state))
  }

  /** One address's logs file. */
  private logsFile(address: string): string {
    return Path.join(this.path, `${address}${EthereumLogCache.LogsExtension}`)
  }

  /** Append logs to an address's file. */
  private append(address: string, logs: EthereumLog[]): void {
    if (logs.length === 0) return
    Fs.mkdirSync(this.path, { recursive: true })
    Fs.appendFileSync(this.logsFile(address), logs.map(entry => `${EthereumLogCodec.serializeCompact(entry)}\n`).join(""))
  }

  /** An address's cached logs. */
  private read(address: string): EthereumLog[] {
    const file = this.logsFile(address)
    return Fs.existsSync(file)
      ? Fs.readFileSync(file, "utf8")
          .split("\n")
          .filter(line => line.length > 0)
          .map(line => EthereumLogCodec.deserialize(line))
      : []
  }
}

export namespace EthereumLogCache {
  /** The state file, in the cache directory. */
  export const StateFilename = "state.json"
  /** The extension of an address's logs file. */
  export const LogsExtension = ".jsonl"
  /** The cache directory under a profile's cache directory. */
  export const LogsSubpath = "logs"
  /** The name, in the cache directory, whose `.lock` sibling guards every write. */
  export const LockName = "cache"
}
