import Fs from "node:fs"

import {
  createStakingSummaryCommand,
  DefaultCommandName,
  ExplorerExitCode,
  runStakingSummary,
  StakingCommand,
  StakingSummaryCommandExamples,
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

describe("StakingSummaryCommand", () => {
  let directory: string, file: string, environment: NodeJS.ProcessEnv

  beforeEach(() => {
    ;({ directory, file } = createNetworksFile())
    environment = { WEX_NETWORKS_FILE: file, XDG_CACHE_HOME: directory }
  })
  afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

  it("registers the view flags, with examples, one of them the group run without a view", () => {
    const { argv, options, examples } = createYargsRecorder()
    ;(createStakingSummaryCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(["network", "json", "block", "refresh", "concurrency", "chain"].every(flag => options.has(flag))).toBe(true)
    expect(examples).toEqual(StakingSummaryCommandExamples)
    expect(StakingSummaryCommandExamples.map(([line]) => line)).toContain("$0 staking -n hoodi-bdj5")
  })

  it("reads the summary through the profile's staking inspector, closes it, and prints it", async () => {
    const staking = createFakeStakingInspector(),
      { context, written } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    await runStakingSummary(context, toStakingViewOptions({ network: TestNetworkName }, false, environment))
    expect(staking.summary).toHaveBeenCalledTimes(1)
    expect(staking.close).toHaveBeenCalledTimes(1)
    expect(written[0]).toContain("  validators  5 · 2 deposited · 3 active")
    expect(written[0]).toContain("    validator yield  0.198000 ETH over 13 rounds")
  })

  it("prints the summary as JSON", async () => {
    const staking = createFakeStakingInspector(),
      { context, written } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    await runStakingSummary(context, toStakingViewOptions({ network: TestNetworkName, json: true }, false, environment))
    expect(JSON.parse(written[0])).toMatchObject({ chain: "EVM", validators: { total: 5 }, yield: { rounds: 13 } })
  })

  it("closes the inspector when reading fails", async () => {
    const staking = createFakeStakingInspector(),
      { context } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    staking.summary.mockRejectedValue(new Error("node down"))
    await expect(runStakingSummary(context, toStakingViewOptions({ network: TestNetworkName }, false, environment))).rejects.toThrow("node down")
    expect(staking.close).toHaveBeenCalledTimes(1)
  })

  it("runs as staking summary and as the group's default, failing usage without a network and refusing Solana before any read", async () => {
    const staking = createFakeStakingInspector(),
      { context } = createTestContext(createFakeInspector(), undefined, undefined, staking),
      command = createStakingSummaryCommand(context)
    expect(command.command).toEqual([StakingCommand.summary, DefaultCommandName])
    await command.handler({ _: [], $0: "wex" })
    expect(context.exitCode).toBe(ExplorerExitCode.usage)
    await command.handler({ _: [], $0: "wex", network: TestNetworkName, networksFile: file, chain: "SVM" })
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
    expect(staking.summary).not.toHaveBeenCalled()
  })
})
