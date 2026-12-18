import Fs from "node:fs"

import {
  createStakingSubmittalCommand,
  ExplorerExitCode,
  ExplorerUsageError,
  InstantFlag,
  runStakingSubmittal,
  StakingCommand,
  StakingSubmittalCommandExamples,
  toStakingSubmittalCommandOptions
} from "@wireio/explorer-tool-cli"

import {
  createFakeInspector,
  createFakeStakingInspector,
  createNetworksFile,
  createTestContext,
  SubmittalResolveTransaction,
  TestNetworkName
} from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("StakingSubmittalCommand", () => {
  const now = new Date(Date.UTC(2026, 11, 14, 12, 0, 0))
  let directory: string, file: string, environment: NodeJS.ProcessEnv

  beforeEach(() => {
    ;({ directory, file } = createNetworksFile())
    environment = { WEX_NETWORKS_FILE: file, XDG_CACHE_HOME: directory }
  })
  afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

  it("registers the view flags with --at, with examples", () => {
    const { argv, options, examples } = createYargsRecorder()
    ;(createStakingSubmittalCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(["network", "json", "block", "refresh", "concurrency", "chain", InstantFlag.At].every(flag => options.has(flag))).toBe(true)
    expect(examples).toEqual(StakingSubmittalCommandExamples)
    expect(StakingSubmittalCommandExamples.every(([line]) => line.startsWith("$0 staking submittal "))).toBe(true)
  })

  it("chooses the round open now without --at", () => {
    expect(toStakingSubmittalCommandOptions({ network: TestNetworkName }, false, environment, now).select).toEqual({ at: now })
  })

  it("reads --at without a zone as UTC, and a relative --at back from now", () => {
    const at = (text: string) => toStakingSubmittalCommandOptions({ network: TestNetworkName, at: text }, false, environment, now).select.at
    expect(at("2026-12-13 06:30")).toEqual(new Date(Date.UTC(2026, 11, 13, 6, 30)))
    expect(at("06:30")).toEqual(new Date(Date.UTC(2026, 11, 14, 6, 30)))
    expect(at("-2h")).toEqual(new Date(Date.UTC(2026, 11, 14, 10, 0)))
    expect(at("now")).toEqual(now)
    expect(at("2026-12-13T06:30:00+02:00")).toEqual(new Date(Date.UTC(2026, 11, 13, 4, 30)))
  })

  it("refuses an --at that is not an instant, keeping the parse error as its cause", () => {
    const attempt = () => toStakingSubmittalCommandOptions({ network: TestNetworkName, at: "yesterday-ish" }, false, environment, now)
    expect(attempt).toThrow(ExplorerUsageError)
    expect(attempt).toThrow(/--at must be an instant/)
    expect(() => toStakingSubmittalCommandOptions({ network: "no-such-profile", at: "yesterday-ish" }, false, environment, now)).toThrow(
      ExplorerUsageError
    )
    try {
      attempt()
    } catch (error) {
      expect((error as Error).cause).toBeInstanceOf(Error)
    }
  })

  it("reads the round through the profile's staking inspector, closes it, and prints it in UTC", async () => {
    const staking = createFakeStakingInspector(),
      { context, written } = createTestContext(createFakeInspector(), undefined, undefined, staking),
      options = toStakingSubmittalCommandOptions({ network: TestNetworkName, at: "2026-12-13 06:30" }, false, environment, now)
    await runStakingSubmittal(context, options)
    expect(staking.submittal).toHaveBeenCalledWith({ at: new Date(Date.UTC(2026, 11, 13, 6, 30)) })
    expect(staking.close).toHaveBeenCalledTimes(1)
    expect(written[0]).toContain("round at 2026-12-13 06:30:00 UTC")
    expect(written[0]).toContain("target 2026-12-13 06:00:00 UTC (slot 4550000)")
    expect(written[0]).toContain("finalized")
  })

  it("prints the round as JSON", async () => {
    const staking = createFakeStakingInspector(),
      { context, written } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    await runStakingSubmittal(context, toStakingSubmittalCommandOptions({ network: TestNetworkName, json: true }, false, environment, now))
    expect(JSON.parse(written[0])).toMatchObject({
      chain: "EVM",
      rounds: 37,
      round: { number: "1", state: "finalized", endTransaction: SubmittalResolveTransaction }
    })
  })

  it("closes the inspector when reading fails", async () => {
    const staking = createFakeStakingInspector(),
      { context } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    staking.submittal.mockRejectedValue(new Error("node down"))
    await expect(runStakingSubmittal(context, toStakingSubmittalCommandOptions({ network: TestNetworkName }, false, environment, now))).rejects.toThrow(
      "node down"
    )
    expect(staking.close).toHaveBeenCalledTimes(1)
  })

  it("runs as staking submittal, failing usage without a network or with a bad --at, and refusing Solana before any read", async () => {
    const staking = createFakeStakingInspector(),
      { context } = createTestContext(createFakeInspector(), undefined, undefined, staking),
      command = createStakingSubmittalCommand(context)
    expect(command.command).toBe(StakingCommand.submittal)
    await command.handler({ _: [], $0: "wex" })
    expect(context.exitCode).toBe(ExplorerExitCode.usage)
    await command.handler({ _: [], $0: "wex", network: TestNetworkName, networksFile: file, at: "not a time" })
    expect(context.exitCode).toBe(ExplorerExitCode.usage)
    await command.handler({ _: [], $0: "wex", network: TestNetworkName, networksFile: file, chain: "SVM" })
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
    expect(staking.submittal).not.toHaveBeenCalled()
  })
})
