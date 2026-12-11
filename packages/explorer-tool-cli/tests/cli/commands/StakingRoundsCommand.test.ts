import Fs from "node:fs"

import { LiqEthRounds } from "@wireio/explorer-shared"
import {
  createStakingRoundsCommand,
  ExplorerExitCode,
  ExplorerUsageError,
  runStakingRounds,
  StakingCommand,
  StakingRoundsCommandExamples,
  toStakingRoundsCommandOptions
} from "@wireio/explorer-tool-cli"

import {
  createFakeInspector,
  createFakeStakingInspector,
  createNetworksFile,
  createTestContext,
  TestNetworkName
} from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("StakingRoundsCommand", () => {
  let directory: string, file: string, environment: NodeJS.ProcessEnv

  beforeEach(() => {
    ;({ directory, file } = createNetworksFile())
    environment = { WEX_NETWORKS_FILE: file, XDG_CACHE_HOME: directory }
  })
  afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

  it("registers the view flags with --last and --earnings, with examples", () => {
    const { argv, options, examples } = createYargsRecorder()
    ;(createStakingRoundsCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(["network", "json", "block", "refresh", "concurrency", "chain", "last", "earnings"].every(flag => options.has(flag))).toBe(true)
    expect(examples).toEqual(StakingRoundsCommandExamples)
    expect(StakingRoundsCommandExamples.every(([line]) => line.startsWith("$0 staking rounds "))).toBe(true)
  })

  it("lists the latest rounds and only the latest round's earnings by default", () => {
    expect(toStakingRoundsCommandOptions({ network: TestNetworkName }, false, environment).select).toEqual({
      last: LiqEthRounds.DefaultLast,
      allEarnings: false
    })
    expect(toStakingRoundsCommandOptions({ network: TestNetworkName, last: 3, earnings: true }, false, environment).select).toEqual({
      last: 3,
      allEarnings: true
    })
  })

  it("refuses a --last that is not a whole number of at least 1", () => {
    ;[0, -2, 1.5].forEach(last =>
      expect(() => toStakingRoundsCommandOptions({ network: TestNetworkName, last }, false, environment)).toThrow(ExplorerUsageError)
    )
  })

  it("reads the rounds through the profile's staking inspector, closes it, and prints them", async () => {
    const staking = createFakeStakingInspector(),
      { context, written } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    await runStakingRounds(context, toStakingRoundsCommandOptions({ network: TestNetworkName, last: 2 }, false, environment))
    expect(staking.rounds).toHaveBeenCalledWith({ last: 2, allEarnings: false })
    expect(staking.close).toHaveBeenCalledTimes(1)
    expect(written[0]).toContain("13 rounds finalized · showing 1")
    expect(written[0]).toContain("earnings in the round of 2026-12-08 12:04 (slot 4545470)")
  })

  it("prints the rounds as JSON", async () => {
    const staking = createFakeStakingInspector(),
      { context, written } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    await runStakingRounds(context, toStakingRoundsCommandOptions({ network: TestNetworkName, json: true }, false, environment))
    expect(JSON.parse(written[0])).toMatchObject({ chain: "EVM", finalized: 13, rounds: [{ slot: "4545470", state: "finalized" }] })
  })

  it("closes the inspector when reading fails", async () => {
    const staking = createFakeStakingInspector(),
      { context } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    staking.rounds.mockRejectedValue(new Error("node down"))
    await expect(
      runStakingRounds(context, toStakingRoundsCommandOptions({ network: TestNetworkName }, false, environment))
    ).rejects.toThrow("node down")
    expect(staking.close).toHaveBeenCalledTimes(1)
  })

  it("runs as staking rounds, failing usage without a network or with a bad --last, and refusing Solana before any read", async () => {
    const staking = createFakeStakingInspector(),
      { context } = createTestContext(createFakeInspector(), undefined, undefined, staking),
      command = createStakingRoundsCommand(context)
    expect(command.command).toBe(StakingCommand.rounds)
    await command.handler({ _: [], $0: "wex" })
    expect(context.exitCode).toBe(ExplorerExitCode.usage)
    await command.handler({ _: [], $0: "wex", network: TestNetworkName, networksFile: file, last: 0 })
    expect(context.exitCode).toBe(ExplorerExitCode.usage)
    await command.handler({ _: [], $0: "wex", network: TestNetworkName, networksFile: file, chain: "SVM" })
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
    expect(staking.rounds).not.toHaveBeenCalled()
  })
})
