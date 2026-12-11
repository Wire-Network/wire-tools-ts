import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { EthereumLogCache, LiqEthCapture, OutputFormat } from "@wireio/explorer-shared"
import {
  applyStakingCaptureArgs,
  createStakingCaptureCommand,
  ExplorerExitCode,
  runStakingCapture,
  StakingCaptureCommandExamples,
  StakingCommand,
  toStakingCaptureCommandOptions
} from "@wireio/explorer-tool-cli"

import { cachedLogsFile, createFakeInspector, createNetworksFile, createTestContext, TestChainId, TestNetworkName, writeCachedLogs } from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

/** A manifest the capture returns. */
const Manifest: LiqEthCapture.Manifest = {
  network: TestNetworkName,
  chainId: 560_048,
  rpc: "rpc.example",
  beacon: ["beacon.example"],
  block: 777,
  blockTime: "2026-12-08T18:00:00.000Z",
  finalizedBlock: 770,
  deployBlock: 100,
  capturedAt: "2026-12-08T18:00:05.000Z",
  contracts: [],
  counts: {
    views: 1,
    viewErrors: 0,
    calls: 2,
    callErrors: 0,
    events: 3,
    unknownEvents: 0,
    transactions: 3,
    transactionErrors: 0,
    pendingKeys: 0,
    validators: 0,
    keys: 0,
    operators: 0,
    beaconRecords: 0
  },
  skippedCalls: [],
  beaconErrors: [],
  files: []
}

describe("StakingCaptureCommand", () => {
  let directory: string, file: string, cachePath: string, environment: NodeJS.ProcessEnv, run: jest.SpyInstance

  beforeEach(() => {
    ;({ directory, file } = createNetworksFile())
    cachePath = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-cache-"))
    environment = { WEX_NETWORKS_FILE: file, XDG_CACHE_HOME: cachePath }
    run = jest.spyOn(LiqEthCapture, "run").mockResolvedValue(Manifest)
  })

  afterEach(() => {
    run.mockRestore()
    ;[directory, cachePath].forEach(path => Fs.rmSync(path, { recursive: true, force: true }))
  })

  it("registers the network, output and capture flags with examples", () => {
    const { argv, options, examples } = createYargsRecorder()
    applyStakingCaptureArgs(argv)
    expect(["network", "networks-file", "json", "out", "block", "refresh", "concurrency"].every(flag => options.has(flag))).toBe(true)
    ;(createStakingCaptureCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(examples).toEqual(StakingCaptureCommandExamples)
    expect(StakingCaptureCommandExamples.every(([line]) => line.startsWith("$0 staking capture "))).toBe(true)
  })

  it("maps the flags to a run", () => {
    const options = toStakingCaptureCommandOptions(
      { network: TestNetworkName, out: "relative/out", block: "777", concurrency: 2, json: true },
      false,
      environment
    )
    expect(options).toMatchObject({
      outputPath: Path.resolve("relative/out"),
      block: 777,
      capture: { concurrency: 2 },
      refresh: false,
      output: { format: OutputFormat.json },
      environment
    })
    expect(options.network.name).toBe(TestNetworkName)
  })

  it("is a usage error without an output directory, or with a block or a concurrency that is none", () => {
    expect(() => toStakingCaptureCommandOptions({ network: TestNetworkName }, false, environment)).toThrow("--out <dir>")
    expect(() => toStakingCaptureCommandOptions({ network: TestNetworkName, out: directory, block: "-1" }, false, environment)).toThrow("--block must be")
    expect(() => toStakingCaptureCommandOptions({ network: TestNetworkName, out: directory, concurrency: Number.NaN }, false, environment)).toThrow(
      "--concurrency must be"
    )
  })

  it("captures through the profile's registry, beacon nodes and event cache, and prints what was written", async () => {
    const { context, written, createNetworkRegistry, networkRegistry } = createTestContext(createFakeInspector()),
      options = toStakingCaptureCommandOptions({ network: TestNetworkName, out: Path.join(directory, "out") }, false, environment)
    await runStakingCapture(context, options)
    expect(createNetworkRegistry).toHaveBeenCalledWith(options.network, environment, undefined, undefined)
    const [captureContext, outputPath, captureOptions] = run.mock.calls[0]
    expect(captureContext).toMatchObject({ network: options.network, registry: networkRegistry, environment })
    expect(captureContext.beacon.configured).toBe(true)
    expect(captureContext.logs.path).toBe(Path.join(cachePath, "wex", TestNetworkName, String(TestChainId), EthereumLogCache.LogsSubpath))
    expect(outputPath).toBe(Path.join(directory, "out"))
    expect(captureOptions).toEqual({ concurrency: undefined })
    expect(written).toHaveLength(1)
    expect(written[0]).toContain(`${TestNetworkName}  block 777`)
  })

  it("resolves the profile's contracts at the block it captures, reading as many at once as it captures with", async () => {
    const { context, createNetworkRegistry } = createTestContext(createFakeInspector()),
      options = toStakingCaptureCommandOptions({ network: TestNetworkName, out: directory, block: "777", concurrency: 1 }, false, environment)
    await runStakingCapture(context, options)
    expect(createNetworkRegistry).toHaveBeenCalledWith(options.network, environment, 777, 1)
  })

  it("clears the profile's event cache first with --refresh", async () => {
    const logsPath = Path.join(cachePath, "wex", TestNetworkName, String(TestChainId), EthereumLogCache.LogsSubpath),
      cache = writeCachedLogs(logsPath),
      { context } = createTestContext(createFakeInspector())
    await runStakingCapture(
      context,
      toStakingCaptureCommandOptions({ network: TestNetworkName, out: directory, refresh: true }, false, environment)
    )
    expect(cache.readState()).toEqual({ addresses: {} })
    expect(Fs.existsSync(cachedLogsFile(logsPath))).toBe(false)
  })

  it("runs as staking capture, failing usage without a network", async () => {
    const { context } = createTestContext(createFakeInspector()),
      command = createStakingCaptureCommand(context)
    expect(command.command).toBe(StakingCommand.capture)
    await command.handler({ _: [], $0: "wex", out: directory })
    expect(context.exitCode).toBe(ExplorerExitCode.usage)
    expect(run).not.toHaveBeenCalled()
  })
})
