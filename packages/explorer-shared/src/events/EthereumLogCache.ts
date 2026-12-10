import Assert from "node:assert"
import Fs from "node:fs"
import Path from "node:path"

import { withFileLock } from "@wireio/cluster-tool"
import { SchemaCodec } from "@wireio/cluster-tool-shared"
import { getLogger } from "@wireio/shared"
import { groupBy, omit } from "lodash"
import { z } from "zod"

import { fileUtils } from "../utils/index.js"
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
 * never store a log twice, and a run whose cache another one empties
 * ({@link EthereumLogCache.clear}) scans again what it needs.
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
   * @throws When the cache keeps being emptied while it is filled.
   */
  async logs(
    scanner: EthereumLogScanner,
    addresses: string[],
    fromBlock: number,
    toBlock: number,
    finalizedBlock: number
  ): Promise<EthereumLog[]> {
    const keys = [...new Set(addresses.map(address => address.toLowerCase()))],
      cached = await this.cachedLogs(scanner, keys, fromBlock, Math.min(toBlock, finalizedBlock)),
      recent = toBlock > finalizedBlock ? await scanner.scan(keys, Math.max(finalizedBlock + 1, fromBlock), toBlock) : []
    return EthereumLog.ordered([...cached, ...recent]).filter(
      entry => EthereumLog.blockOf(entry) >= fromBlock && EthereumLog.blockOf(entry) <= toBlock
    )
  }

  /**
   * The addresses' cached logs, once the cache reaches `cacheTo` for each:
   * what it lacks is scanned and stored first. Another run may empty the cache
   * meanwhile, so it is looked up again after every scan.
   */
  private async cachedLogs(
    scanner: EthereumLogScanner,
    addresses: string[],
    fromBlock: number,
    cacheTo: number,
    scansLeft = EthereumLogCache.MaxScans
  ): Promise<EthereumLog[]> {
    const { behind, logs } = await this.lookUp(addresses, fromBlock, cacheTo)
    if (behind.length === 0) return logs
    Assert.ok(scansLeft > 0, `EthereumLogCache: ${this.path} was emptied again and again while it was filled`)
    for (const [next, group] of Object.entries(groupBy(behind, ({ next }) => next))) {
      for await (const window of scanner.windows(group.map(({ address }) => address), Number(next), cacheTo)) {
        await this.store(window, fromBlock)
      }
    }
    return this.cachedLogs(scanner, addresses, fromBlock, cacheTo, scansLeft - 1)
  }

  /**
   * In one hold of the cache's lock: the addresses not cached as far as
   * `cacheTo` and, when there are none, every address's cached logs.
   */
  private async lookUp(addresses: string[], fromBlock: number, cacheTo: number): Promise<EthereumLogCache.Lookup> {
    return this.locked(async () => {
      const state = this.forgetLateStarts(addresses, fromBlock),
        behind = addresses
          .map(address => ({ address, next: (state.addresses[address]?.scannedTo ?? fromBlock - 1) + 1 }))
          .filter(({ next }) => next <= cacheTo)
      return { behind, logs: behind.length > 0 ? [] : addresses.flatMap(address => this.read(address)) }
    })
  }

  /**
   * Forget each address whose cached logs start after `fromBlock` (its logs
   * are scanned again from there), and return the state; under the lock.
   */
  private forgetLateStarts(addresses: string[], fromBlock: number): EthereumLogCacheState {
    const state = this.readState(),
      late = addresses.filter(address => state.addresses[address] != null && state.addresses[address].fromBlock > fromBlock),
      kept = { addresses: omit(state.addresses, late) }
    if (late.length > 0) this.writeState(kept)
    late.forEach(address => {
      log.debug(`[explorer] cached logs of ${address} start after block ${fromBlock}; scanning it again`)
      Fs.rmSync(this.logsFile(address), { force: true })
    })
    return kept
  }

  /** Delete everything cached (`--refresh`); a run reading the cache meanwhile scans again. */
  async clear(): Promise<void> {
    await this.locked(async () => {
      this.writeState({ addresses: {} })
      Fs.readdirSync(this.path)
        .filter(name => name.endsWith(EthereumLogCache.LogsExtension))
        .forEach(name => Fs.rmSync(Path.join(this.path, name), { force: true }))
    })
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
   * as cached. An address whose cache does not reach the window (another run
   * emptied it meanwhile) is left alone: storing it would hide the gap.
   */
  private async store(window: EthereumLogScanner.Window, fromBlock: number): Promise<void> {
    await this.locked(async () => {
      const state = this.readState(),
        byAddress = groupBy(window.logs, entry => entry.address.toLowerCase())
      window.addresses
        .map(address => ({ address, cachedTo: state.addresses[address]?.scannedTo ?? fromBlock - 1 }))
        .filter(({ cachedTo }) => cachedTo < window.toBlock && cachedTo >= window.fromBlock - 1)
        .forEach(({ address, cachedTo }) => {
          this.append(address, (byAddress[address] ?? []).filter(entry => EthereumLog.blockOf(entry) > cachedTo))
          state.addresses[address] = { fromBlock: state.addresses[address]?.fromBlock ?? fromBlock, scannedTo: window.toBlock }
        })
      this.writeState(state)
    })
  }

  /** Write the cache's state. */
  private writeState(state: EthereumLogCacheState): void {
    fileUtils.replace(Path.join(this.path, EthereumLogCache.StateFilename), EthereumLogCacheStateCodec.serialize(state))
  }

  /** Run something while holding the cache's lock. */
  private locked<T>(section: () => Promise<T>): Promise<T> {
    return withFileLock(Path.join(this.path, EthereumLogCache.LockName), section)
  }

  /** One address's logs file. */
  private logsFile(address: string): string {
    return Path.join(this.path, `${address}${EthereumLogCache.LogsExtension}`)
  }

  /** Append logs to an address's file. */
  private append(address: string, logs: EthereumLog[]): void {
    fileUtils.appendLines(
      this.logsFile(address),
      logs.map(entry => EthereumLogCodec.serializeCompact(entry))
    )
  }

  /** An address's cached logs. */
  private read(address: string): EthereumLog[] {
    return fileUtils.readLines(this.logsFile(address)).map(line => EthereumLogCodec.deserialize(line))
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
  /** The most times one read scans what the cache lacks: more than once only when another run empties it meanwhile. */
  export const MaxScans = 5

  /** An address not cached far enough. */
  export interface Behind {
    /** The address, in lower case. */
    address: string
    /** The first block its cache lacks. */
    next: number
  }

  /** What the cache holds for some addresses. */
  export interface Lookup {
    /** The addresses not cached far enough. */
    behind: Behind[]
    /** Every address's cached logs, when none is behind. */
    logs: EthereumLog[]
  }
}
