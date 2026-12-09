import Fs from "node:fs"

import {
  createStakingYieldCommand,
  ExplorerExitCode,
  runStakingYield,
  StakingCommand,
  StakingYieldCommandExamples,
  toStakingViewOptions
} from "@wireio/explorer-tool-cli"

import {
  createFakeInspector,
  createFakeStakingInspector,
  createNetworksFile,
  createTestContext,
  TestNetworkName
} from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("StakingYieldCommand", () => {
  let directory: string, file: string, environment: NodeJS.ProcessEnv

  beforeEach(() => {
    ;({ directory, file } = createNetworksFile())
    environment = { WEX_NETWORKS_FILE: file, XDG_CACHE_HOME: directory }
  })
  afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

  it("registers the view flags, with examples", () => {
    const { argv, options, examples } = createYargsRecorder()
    ;(createStakingYieldCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(["network", "json", "block", "refresh", "concurrency", "chain"].every(flag => options.has(flag))).toBe(true)
    expect(examples).toEqual(StakingYieldCommandExamples)
    expect(StakingYieldCommandExamples.every(([line]) => line.startsWith("$0 staking yield "))).toBe(true)
  })

  it("reads the yield through the profile's staking inspector, closes it, and prints it", async () => {
    const staking = createFakeStakingInspector(),
      { context, written } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    await runStakingYield(context, toStakingViewOptions({ network: TestNetworkName }, false, environment))
    expect(staking.yield).toHaveBeenCalledTimes(1)
    expect(staking.close).toHaveBeenCalledTimes(1)
    expect(written[0]).toContain("validator yield  0.198000 ETH over 13 rounds · average 0.015231 ETH a round")
    expect(written[0]).toContain("subsidy rate     3.00% a year (configured)")
    expect(written[0]).toMatch(/last round .* 2\.51% +1\.73%/)
  })

  it("prints the yield as JSON", async () => {
    const staking = createFakeStakingInspector(),
      { context, written } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    await runStakingYield(context, toStakingViewOptions({ network: TestNetworkName, json: true }, false, environment))
    expect(JSON.parse(written[0])).toMatchObject({ chain: "EVM", rounds: 13, windows: [{ window: "lastRound" }, { window: "month", rounds: 3 }] })
  })

  it("closes the inspector when reading fails", async () => {
    const staking = createFakeStakingInspector(),
      { context } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    staking.yield.mockRejectedValue(new Error("node down"))
    await expect(runStakingYield(context, toStakingViewOptions({ network: TestNetworkName }, false, environment))).rejects.toThrow("node down")
    expect(staking.close).toHaveBeenCalledTimes(1)
  })

  it("runs as staking yield, failing usage without a network and refusing Solana before any read", async () => {
    const staking = createFakeStakingInspector(),
      { context } = createTestContext(createFakeInspector(), undefined, undefined, staking),
      command = createStakingYieldCommand(context)
    expect(command.command).toBe(StakingCommand.yield)
    await command.handler({ _: [], $0: "wex" })
    expect(context.exitCode).toBe(ExplorerExitCode.usage)
    await command.handler({ _: [], $0: "wex", network: TestNetworkName, networksFile: file, chain: "SVM" })
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
    expect(staking.yield).not.toHaveBeenCalled()
  })
})
