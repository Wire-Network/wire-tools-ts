import Fs from "node:fs"

import {
  createStakingFlowsCommand,
  ExplorerExitCode,
  runStakingFlows,
  StakingCommand,
  StakingFlowsCommandExamples,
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

describe("StakingFlowsCommand", () => {
  let directory: string, file: string, environment: NodeJS.ProcessEnv

  beforeEach(() => {
    ;({ directory, file } = createNetworksFile())
    environment = { WEX_NETWORKS_FILE: file, XDG_CACHE_HOME: directory }
  })
  afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

  it("registers the view flags, with examples", () => {
    const { argv, options, examples } = createYargsRecorder()
    ;(createStakingFlowsCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(["network", "json", "block", "refresh", "concurrency", "chain"].every(flag => options.has(flag))).toBe(true)
    expect(examples).toEqual(StakingFlowsCommandExamples)
    expect(StakingFlowsCommandExamples.every(([line]) => line.startsWith("$0 staking flows "))).toBe(true)
  })

  it("reads the flows through the profile's staking inspector, closes it, and prints them", async () => {
    const staking = createFakeStakingInspector(),
      { context, written } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    await runStakingFlows(context, toStakingViewOptions({ network: TestNetworkName }, false, environment))
    expect(staking.flows).toHaveBeenCalledTimes(1)
    expect(staking.close).toHaveBeenCalledTimes(1)
    expect(written[0]).toContain("deposit reserve                 32.0000 ETH · 1 of 1 waiting key can be deposited now")
    expect(written[0]).toContain("0 unclaimed · 1 claimed")
  })

  it("prints the flows as JSON", async () => {
    const staking = createFakeStakingInspector(),
      { context, written } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    await runStakingFlows(context, toStakingViewOptions({ network: TestNetworkName, json: true }, false, environment))
    expect(JSON.parse(written[0])).toMatchObject({ chain: "EVM", incoming: { fundableKeys: 1 }, outgoing: { withdrawals: { claimed: 1 } } })
  })

  it("closes the inspector when reading fails", async () => {
    const staking = createFakeStakingInspector(),
      { context } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    staking.flows.mockRejectedValue(new Error("node down"))
    await expect(runStakingFlows(context, toStakingViewOptions({ network: TestNetworkName }, false, environment))).rejects.toThrow("node down")
    expect(staking.close).toHaveBeenCalledTimes(1)
  })

  it("runs as staking flows, failing usage without a network and refusing Solana before any read", async () => {
    const staking = createFakeStakingInspector(),
      { context } = createTestContext(createFakeInspector(), undefined, undefined, staking),
      command = createStakingFlowsCommand(context)
    expect(command.command).toBe(StakingCommand.flows)
    await command.handler({ _: [], $0: "wex" })
    expect(context.exitCode).toBe(ExplorerExitCode.usage)
    await command.handler({ _: [], $0: "wex", network: TestNetworkName, networksFile: file, chain: "SVM" })
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
    expect(staking.flows).not.toHaveBeenCalled()
  })
})
