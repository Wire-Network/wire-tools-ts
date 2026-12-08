import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { EthereumLogCache, type EthereumLog, type EthereumLogScanner } from "@wireio/explorer-shared"

import { createAddress, createLog } from "./eventFixtures.js"

/** One recorded scan. */
interface Scan {
  addresses: string[]
  from: number
  to: number
}

/** A scanner over fixed logs and the scans it made. */
interface ScannerFixture {
  scanner: EthereumLogScanner
  scans: Scan[]
}

/** A scanner over fixed logs, recording each scan. */
function createScanner(logs: EthereumLog[]): ScannerFixture {
  const scans: Scan[] = [],
    scanner = {
      scan: jest.fn(async (addresses: string[], from: number, to: number) => {
        scans.push({ addresses, from, to })
        return logs.filter(
          entry => addresses.includes(entry.address.toLowerCase()) && Number(entry.blockNumber) >= from && Number(entry.blockNumber) <= to
        )
      })
    } as unknown as EthereumLogScanner
  return { scanner, scans }
}

describe("EthereumLogCache", () => {
  const pool = createAddress(1),
    token = createAddress(2),
    logs = [createLog(pool, 105), createLog(token, 120), createLog(pool, 180), createLog(token, 230)]
  let directory: string, cache: EthereumLogCache

  beforeEach(() => {
    directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-logs-"))
    cache = new EthereumLogCache(Path.join(directory, EthereumLogCache.LogsSubpath))
  })

  afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

  it("caches finalized blocks and reads newer ones fresh", async () => {
    const { scanner, scans } = createScanner(logs),
      found = await cache.logs(scanner, [pool, token], 100, 250, 200)
    expect(found.map(entry => Number(entry.blockNumber))).toEqual([105, 120, 180, 230])
    expect(scans).toEqual([
      { addresses: [pool, token], from: 100, to: 200 },
      { addresses: [pool, token], from: 201, to: 250 }
    ])
    expect(cache.readState()).toEqual({ addresses: { [pool]: { fromBlock: 100, scannedTo: 200 }, [token]: { fromBlock: 100, scannedTo: 200 } } })
    expect(Fs.readFileSync(Path.join(cache.path, `${pool}.jsonl`), "utf8").trim().split("\n")).toHaveLength(2)
  })

  it("scans only what a later run has not cached, keeping each log once", async () => {
    await cache.logs(createScanner(logs).scanner, [pool, token], 100, 250, 200)
    const { scanner, scans } = createScanner(logs),
      found = await cache.logs(scanner, [pool, token], 100, 260, 240)
    expect(scans).toEqual([
      { addresses: [pool, token], from: 201, to: 240 },
      { addresses: [pool, token], from: 241, to: 260 }
    ])
    expect(found.map(entry => Number(entry.blockNumber))).toEqual([105, 120, 180, 230])
  })

  it("scans a newly added address from the start while the others continue, earliest first", async () => {
    await cache.logs(createScanner(logs).scanner, [pool], 100, 200, 200)
    const { scanner, scans } = createScanner(logs)
    await cache.logs(scanner, [pool, token], 100, 210, 210)
    expect(scans).toEqual([
      { addresses: [token], from: 100, to: 210 },
      { addresses: [pool], from: 201, to: 210 }
    ])
  })

  it("scans an address again when the cache starts after the requested block", async () => {
    await cache.logs(createScanner(logs).scanner, [pool], 150, 200, 200)
    const { scanner, scans } = createScanner(logs),
      found = await cache.logs(scanner, [pool], 100, 200, 200)
    expect(scans).toEqual([{ addresses: [pool], from: 100, to: 200 }])
    expect(found.map(entry => Number(entry.blockNumber))).toEqual([105, 180])
  })

  it("returns only the requested range from what it caches", async () => {
    await cache.logs(createScanner(logs).scanner, [pool, token], 100, 250, 250)
    const { scanner, scans } = createScanner(logs),
      found = await cache.logs(scanner, [pool, token], 100, 150, 250)
    expect(scans).toEqual([])
    expect(found.map(entry => Number(entry.blockNumber))).toEqual([105, 120])
  })

  it("forgets everything on clear", async () => {
    await cache.logs(createScanner(logs).scanner, [pool], 100, 200, 200)
    cache.clear()
    expect(Fs.existsSync(cache.path)).toBe(false)
    expect(cache.readState()).toEqual({ addresses: {} })
  })
})
