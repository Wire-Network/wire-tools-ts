import Fs from "node:fs"

import { StakingValidatorDetail } from "@wireio/explorer-shared"
import {
  createStakingValidatorCommand,
  ExplorerExitCode,
  ExplorerUsageError,
  runStakingValidator,
  StakingCommand,
  StakingValidatorCommandExamples,
  StakingValidatorIdPositional,
  toStakingValidatorCommandOptions
} from "@wireio/explorer-tool-cli"

import {
  createFakeInspector,
  createFakeStakingInspector,
  createNetworksFile,
  createTestContext,
  TestNetworkName
} from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("StakingValidatorCommand", () => {
  let directory: string, file: string, environment: NodeJS.ProcessEnv

  beforeEach(() => {
    ;({ directory, file } = createNetworksFile())
    environment = { WEX_NETWORKS_FILE: file, XDG_CACHE_HOME: directory }
  })
  afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

  it("registers the id, --readings and the view flags, with examples", () => {
    const { argv, options, examples } = createYargsRecorder()
    ;(createStakingValidatorCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(["readings", "network", "json", "block", "refresh", "concurrency", "chain"].every(flag => options.has(flag))).toBe(true)
    expect(examples).toEqual(StakingValidatorCommandExamples)
    expect(StakingValidatorCommandExamples.every(([line]) => line.startsWith("$0 staking validator "))).toBe(true)
  })

  describe("toStakingValidatorCommandOptions", () => {
    it("takes the id, trimmed, and lists the default number of readings unless asked for another", () => {
      expect(toStakingValidatorCommandOptions({ network: TestNetworkName, id: " 1657046 " }, false, environment)).toMatchObject({
        id: "1657046",
        detail: { readings: StakingValidatorDetail.DefaultReadings },
        view: { network: { name: TestNetworkName } }
      })
      expect(toStakingValidatorCommandOptions({ network: TestNetworkName, id: "1657046", readings: 0 }, false, environment).detail).toEqual({
        readings: 0
      })
    })

    it("refuses a missing id and a --readings that is negative or not whole", () => {
      expect(() => toStakingValidatorCommandOptions({ network: TestNetworkName, id: "  " }, false, environment)).toThrow(ExplorerUsageError)
      expect(() => toStakingValidatorCommandOptions({ network: TestNetworkName, id: "1", readings: -1 }, false, environment)).toThrow(
        "--readings must be a whole number of at least 0, got -1"
      )
      expect(() => toStakingValidatorCommandOptions({ network: TestNetworkName, id: "1", readings: 1.5 }, false, environment)).toThrow(
        ExplorerUsageError
      )
    })
  })

  it("reads the validator through the profile's staking inspector, closes it, and prints it", async () => {
    const staking = createFakeStakingInspector(),
      { context, written } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    await runStakingValidator(context, toStakingValidatorCommandOptions({ network: TestNetworkName, id: "1657045", readings: 5 }, false, environment))
    expect(staking.validator).toHaveBeenCalledWith("1657045", { readings: 5 })
    expect(staking.close).toHaveBeenCalledTimes(1)
    expect(written[0]).toContain("  validator 1657045  active")
    expect(written[0]).toContain("  1 event")
    expect(written[0]).toContain("  earnings in 1 round · 0.082800 ETH earned in all")
  })

  it("prints the validator as JSON", async () => {
    const staking = createFakeStakingInspector(),
      { context, written } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    await runStakingValidator(context, toStakingValidatorCommandOptions({ network: TestNetworkName, id: "1657045", json: true }, false, environment))
    expect(JSON.parse(written[0])).toMatchObject({ chain: "EVM", validator: { index: "1657045" }, lifecycle: [{ name: "Deposited" }] })
  })

  it("closes the inspector when reading fails", async () => {
    const staking = createFakeStakingInspector(),
      { context } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    staking.validator.mockRejectedValue(new Error("test-net has no validator 9"))
    await expect(
      runStakingValidator(context, toStakingValidatorCommandOptions({ network: TestNetworkName, id: "9" }, false, environment))
    ).rejects.toThrow("test-net has no validator 9")
    expect(staking.close).toHaveBeenCalledTimes(1)
  })

  it("runs as staking validator <id>, failing usage without a network and refusing Solana before any read", async () => {
    const staking = createFakeStakingInspector(),
      { context } = createTestContext(createFakeInspector(), undefined, undefined, staking),
      command = createStakingValidatorCommand(context)
    expect(command.command).toBe(`${StakingCommand.validator} ${StakingValidatorIdPositional}`)
    await command.handler({ _: [], $0: "wex", id: "1" })
    expect(context.exitCode).toBe(ExplorerExitCode.usage)
    await command.handler({ _: [], $0: "wex", id: "1", network: TestNetworkName, networksFile: file, chain: "SVM" })
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
    expect(staking.validator).not.toHaveBeenCalled()
  })
})
