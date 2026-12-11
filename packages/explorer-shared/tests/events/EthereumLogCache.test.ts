import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { EthereumLogCache, type EthereumLog, type EthereumLogScanner } from "@wireio/explorer-shared"
import { range } from "lodash"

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

/** How a fake scanner answers: windows of `windowSize` blocks, failing after `failAfter` of them. */
interface ScannerBehaviour {
  windowSize?: number
  failAfter?: number
}

/** A scanner over fixed logs, recording each scan (whole, or window by window). */
function createScanner(logs: EthereumLog[], behaviour: ScannerBehaviour = {}): ScannerFixture {
  const scans: Scan[] = [],
    { windowSize = Number.MAX_SAFE_INTEGER, failAfter = Number.POSITIVE_INFINITY } = behaviour,
    select = (addresses: string[], from: number, to: number) =>
      logs.filter(
        entry => addresses.includes(entry.address.toLowerCase()) && Number(entry.blockNumber) >= from && Number(entry.blockNumber) <= to
      ),
    scanner = {
      scan: jest.fn(async (addresses: string[], from: number, to: number) => {
        scans.push({ addresses, from, to })
        return select(addresses, from, to)
      }),
      windows: jest.fn(async function* (addresses: string[], from: number, to: number) {
        scans.push({ addresses, from, to })
        for (const [answered, start] of range(from, to + 1, Math.min(windowSize, to - from + 1)).entries()) {
          if (answered >= failAfter) throw new Error("node down")
          const end = Math.min(start + windowSize - 1, to)
          yield { addresses, fromBlock: start, toBlock: end, logs: select(addresses, start, end) }
        }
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

  afterEach(() => {
    jest.restoreAllMocks()
    Fs.rmSync(directory, { recursive: true, force: true })
  })

  it("has no addresses before a state is written, and fails on one that is not a state", () => {
    expect(cache.readState()).toEqual({ addresses: {} })
    Fs.mkdirSync(cache.path, { recursive: true })
    Fs.writeFileSync(Path.join(cache.path, EthereumLogCache.StateFilename), "")
    expect(() => cache.readState()).toThrow()
  })

  it("does not take a state it cannot read for none, nor scan again over it", async () => {
    Fs.mkdirSync(Path.join(cache.path, EthereumLogCache.StateFilename), { recursive: true })
    const { scanner, scans } = createScanner(logs)
    expect(() => cache.readState()).toThrow(expect.objectContaining({ code: "EISDIR" }))
    await expect(cache.logs(scanner, [pool], 100, 200, 200)).rejects.toThrow(expect.objectContaining({ code: "EISDIR" }))
    expect(scans).toEqual([])
  })

  it("stores no log again when a check says its files are not there", async () => {
    const { scanner, scans } = createScanner(logs)
    await cache.logs(scanner, [pool], 100, 200, 200)
    jest.spyOn(Fs, "existsSync").mockReturnValue(false)
    expect((await cache.logs(scanner, [pool], 100, 200, 200)).map(entry => Number(entry.blockNumber))).toEqual([105, 180])
    expect(scans).toHaveLength(1)
  })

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
    await cache.clear()
    expect(Fs.readdirSync(cache.path)).toEqual([EthereumLogCache.StateFilename])
    expect(cache.readState()).toEqual({ addresses: {} })
    const { scanner, scans } = createScanner(logs)
    await cache.logs(scanner, [pool], 100, 200, 200)
    expect(scans).toEqual([{ addresses: [pool], from: 100, to: 200 }])
  })

  it("clears a cache that holds nothing yet", async () => {
    await cache.clear()
    expect(cache.readState()).toEqual({ addresses: {} })
  })

  it("scans again from the start when another run empties the cache while it is filled", async () => {
    await cache.logs(createScanner(logs).scanner, [pool], 100, 150, 150)
    const { scanner, scans } = createScanner(logs),
      windows = jest.mocked(scanner.windows),
      answer = windows.getMockImplementation()
    windows.mockImplementationOnce(async function* (...args) {
      await new EthereumLogCache(cache.path).clear()
      yield* answer.apply(scanner, args)
    })
    const found = await cache.logs(scanner, [pool], 100, 200, 200)
    expect(found.map(entry => Number(entry.blockNumber))).toEqual([105, 180])
    expect(scans).toEqual([
      { addresses: [pool], from: 151, to: 200 },
      { addresses: [pool], from: 100, to: 200 }
    ])
    expect(cache.readState()).toEqual({ addresses: { [pool]: { fromBlock: 100, scannedTo: 200 } } })
  })

  it("fails, rather than leave logs out, when the cache keeps being emptied while it is filled", async () => {
    await cache.logs(createScanner(logs).scanner, [pool], 100, 150, 150)
    const { scanner } = createScanner(logs),
      windows = jest.mocked(scanner.windows),
      answer = windows.getMockImplementation()
    windows.mockImplementation(async function* (...args) {
      yield* answer.apply(scanner, args)
      await cache.clear()
    })
    await expect(cache.logs(scanner, [pool], 100, 200, 200)).rejects.toThrow("emptied again and again")
    expect(windows).toHaveBeenCalledTimes(EthereumLogCache.MaxScans)
  })

  it("goes on after a run that died while it appended a log", async () => {
    await cache.logs(createScanner(logs).scanner, [pool], 100, 150, 150)
    Fs.appendFileSync(Path.join(cache.path, `${pool}.jsonl`), JSON.stringify(createLog(pool, 180)).slice(0, 40))
    expect((await cache.logs(createScanner(logs).scanner, [pool], 100, 150, 150)).map(entry => Number(entry.blockNumber))).toEqual([105])
    expect((await cache.logs(createScanner(logs).scanner, [pool], 100, 200, 200)).map(entry => Number(entry.blockNumber))).toEqual([105, 180])
  })

  it("gives each log once after a run that died between appending logs and recording them", async () => {
    await cache.logs(createScanner(logs).scanner, [pool], 100, 150, 150)
    const state = cache.readState()
    await cache.logs(createScanner(logs).scanner, [pool], 100, 200, 200)
    Fs.writeFileSync(Path.join(cache.path, EthereumLogCache.StateFilename), JSON.stringify(state))
    expect((await cache.logs(createScanner(logs).scanner, [pool], 100, 200, 200)).map(entry => Number(entry.blockNumber))).toEqual([105, 180])
  })

  it("keeps the windows answered before a scan fails, and continues after them on the next run", async () => {
    const failing = createScanner(logs, { windowSize: 50, failAfter: 1 })
    await expect(cache.logs(failing.scanner, [pool, token], 100, 250, 200)).rejects.toThrow("node down")
    expect(cache.readState()).toEqual({ addresses: { [pool]: { fromBlock: 100, scannedTo: 149 }, [token]: { fromBlock: 100, scannedTo: 149 } } })
    const { scanner, scans } = createScanner(logs, { windowSize: 50 }),
      found = await cache.logs(scanner, [pool, token], 100, 250, 200)
    expect(scans).toEqual([
      { addresses: [pool, token], from: 150, to: 200 },
      { addresses: [pool, token], from: 201, to: 250 }
    ])
    expect(found.map(entry => Number(entry.blockNumber))).toEqual([105, 120, 180, 230])
    expect(Fs.readFileSync(Path.join(cache.path, `${pool}.jsonl`), "utf8").trim().split("\n")).toHaveLength(2)
  })

  it("stores each log once when two runs scan the same windows at the same time", async () => {
    const other = new EthereumLogCache(cache.path),
      [first, second] = await Promise.all([
        cache.logs(createScanner(logs, { windowSize: 50 }).scanner, [pool, token], 100, 250, 250),
        other.logs(createScanner(logs, { windowSize: 50 }).scanner, [pool, token], 100, 250, 250)
      ])
    expect(first.map(entry => Number(entry.blockNumber))).toEqual([105, 120, 180, 230])
    expect(second).toEqual(first)
    expect(Fs.readFileSync(Path.join(cache.path, `${pool}.jsonl`), "utf8").trim().split("\n")).toHaveLength(2)
    expect(Fs.readFileSync(Path.join(cache.path, `${token}.jsonl`), "utf8").trim().split("\n")).toHaveLength(2)
    expect(cache.readState()).toEqual({ addresses: { [pool]: { fromBlock: 100, scannedTo: 250 }, [token]: { fromBlock: 100, scannedTo: 250 } } })
  })

  it("appends only the logs after the block another run has already cached", async () => {
    await new EthereumLogCache(cache.path).logs(createScanner(logs).scanner, [pool], 100, 150, 150)
    const stale = { addresses: {} },
      readState = jest.spyOn(cache, "readState").mockReturnValueOnce(stale)
    await cache.logs(createScanner(logs).scanner, [pool], 100, 200, 200)
    expect(readState).toHaveBeenCalled()
    expect(Fs.readFileSync(Path.join(cache.path, `${pool}.jsonl`), "utf8").trim().split("\n")).toHaveLength(2)
    expect(cache.readState().addresses[pool]).toEqual({ fromBlock: 100, scannedTo: 200 })
  })

  it("records each window's last block as it arrives", async () => {
    const { scanner } = createScanner(logs, { windowSize: 40 })
    await cache.logs(scanner, [pool], 100, 200, 200)
    expect(cache.readState().addresses[pool]).toEqual({ fromBlock: 100, scannedTo: 200 })
    expect(cache.readState()).toEqual({ addresses: { [pool]: { fromBlock: 100, scannedTo: 200 } } })
  })
})
