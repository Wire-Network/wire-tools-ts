import Fs from "node:fs"

import { StakingBalanceRecordOutcome, StakingBalanceRecordReason, type StakingBalanceRecord } from "@wireio/explorer-shared"
import {
  createStakingRecordCommand,
  ExplorerExitCode,
  runStakingRecord,
  StakingCommand,
  StakingRecordCommandExamples,
  toStakingViewOptions
} from "@wireio/explorer-tool-cli"

import {
  createFakeInspector,
  createFakeStakingInspector,
  createNetworksFile,
  createStakingSource,
  createTestContext,
  TestNetworkName
} from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

/** The finalized epoch's balances, stored. */
const Stored: StakingBalanceRecord = {
  slot: 4_546_112,
  time: new Date(2026, 11, 8, 14, 10, 0),
  reason: StakingBalanceRecordReason.finalizedEpoch,
  validators: 3,
  stored: 3,
  from: "beacon.example",
  outcome: StakingBalanceRecordOutcome.stored
}

describe("StakingRecordCommand", () => {
  let directory: string, file: string, environment: NodeJS.ProcessEnv

  beforeEach(() => {
    ;({ directory, file } = createNetworksFile())
    environment = { WEX_NETWORKS_FILE: file, XDG_CACHE_HOME: directory }
  })
  afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

  it("registers the view flags, with examples", () => {
    const { argv, options, examples } = createYargsRecorder()
    ;(createStakingRecordCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(["network", "json", "block", "refresh", "concurrency", "chain"].every(flag => options.has(flag))).toBe(true)
    expect(examples).toEqual(StakingRecordCommandExamples)
    expect(StakingRecordCommandExamples.every(([line]) => line.startsWith("$0 staking record "))).toBe(true)
  })

  it("records through the profile's staking inspector, closes it, and prints the run", async () => {
    const staking = createFakeStakingInspector([], [], [Stored]),
      { context, written } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    await runStakingRecord(context, toStakingViewOptions({ network: TestNetworkName }, false, environment))
    expect(staking.record).toHaveBeenCalledTimes(1)
    expect(staking.close).toHaveBeenCalledTimes(1)
    expect(written[0]).toContain("3 validators · 3 balance(s) stored")
    expect(written[0]).toContain("4546112  2026-12-08 14:10  finalized epoch  stored      3/3")
  })

  it("prints the run as JSON", async () => {
    const staking = createFakeStakingInspector([], [], [Stored]),
      { context, written } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    await runStakingRecord(context, toStakingViewOptions({ network: TestNetworkName, json: true }, false, environment))
    expect(JSON.parse(written[0])).toMatchObject({ chain: "EVM", validators: 3, records: [{ slot: 4_546_112, outcome: "stored" }] })
  })

  it("prints a run that did not keep the finalized epoch's balances, then fails with why", async () => {
    const error = "beacon unavailable: no node answered /eth/v1/beacon/states/4546112/validator_balances (beacon.example)",
      staking = createFakeStakingInspector(),
      { context, written } = createTestContext(createFakeInspector(), undefined, undefined, staking),
      unread = { ...createStakingSource(), validators: 3, records: [] as StakingBalanceRecord[], beacon: { nodes: ["beacon.example"], read: false, error } }
    staking.record.mockResolvedValue(unread)
    await expect(runStakingRecord(context, toStakingViewOptions({ network: TestNetworkName }, false, environment))).rejects.toThrow(
      `the finalized epoch's balances were not recorded: ${error}`
    )
    expect(written[0]).toContain("3 validators · 0 balance(s) stored")
    await createStakingRecordCommand(context).handler({ _: [], $0: "wex", network: TestNetworkName, networksFile: file })
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
  })

  it("closes the inspector when recording fails", async () => {
    const staking = createFakeStakingInspector(),
      { context } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    staking.record.mockRejectedValue(new Error("node down"))
    await expect(runStakingRecord(context, toStakingViewOptions({ network: TestNetworkName }, false, environment))).rejects.toThrow("node down")
    expect(staking.close).toHaveBeenCalledTimes(1)
  })

  it("runs as staking record, failing usage without a network and refusing Solana before any read", async () => {
    const staking = createFakeStakingInspector(),
      { context } = createTestContext(createFakeInspector(), undefined, undefined, staking),
      command = createStakingRecordCommand(context)
    expect(command.command).toBe(StakingCommand.record)
    await command.handler({ _: [], $0: "wex" })
    expect(context.exitCode).toBe(ExplorerExitCode.usage)
    await command.handler({ _: [], $0: "wex", network: TestNetworkName, networksFile: file, chain: "SVM" })
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
    expect(staking.record).not.toHaveBeenCalled()
  })
})
