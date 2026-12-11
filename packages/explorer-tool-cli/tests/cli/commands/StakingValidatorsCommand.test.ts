import Fs from "node:fs"

import { StakingInspector, StakingValidatorStage, type StakingValidator } from "@wireio/explorer-shared"
import {
  applyStakingValidatorsArgs,
  createStakingValidatorsCommand,
  ExplorerExitCode,
  runStakingValidators,
  StakingCommand,
  StakingValidatorsCommandExamples,
  toStakingValidatorsCommandOptions
} from "@wireio/explorer-tool-cli"
import { ChainKind } from "@wireio/opp-typescript-models"

import {
  createFakeInspector,
  createFakeStakingInspector,
  createNetworksFile,
  createTestContext,
  TestNetworkName
} from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

/** One active validator. */
const Validator: StakingValidator = {
  chain: ChainKind.EVM,
  stage: StakingValidatorStage.active,
  id: "0x01",
  pubkey: `0x${"aa".repeat(48)}`,
  operator: { address: "0x8950f8c02FC146068F05C795B6Bc313A90290800", label: "deployer" },
  index: 1_657_045n,
  indexRecorded: true
}

describe("StakingValidatorsCommand", () => {
  let directory: string, file: string, environment: NodeJS.ProcessEnv

  beforeEach(() => {
    ;({ directory, file } = createNetworksFile())
    environment = { WEX_NETWORKS_FILE: file, XDG_CACHE_HOME: directory }
  })
  afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

  it("registers the view flags, --state with the stages as choices and --operator, with examples", () => {
    const { argv, options, examples } = createYargsRecorder()
    applyStakingValidatorsArgs(argv)
    expect(["network", "json", "block", "refresh", "concurrency", "chain"].every(flag => options.has(flag))).toBe(true)
    expect(options.get("state")).toMatchObject({ array: true, choices: Object.values(StakingValidatorStage) })
    expect(options.get("operator")).toMatchObject({ array: true, type: "string" })
    ;(createStakingValidatorsCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(examples).toEqual(StakingValidatorsCommandExamples)
    expect(StakingValidatorsCommandExamples.every(([line]) => line.startsWith("$0 staking validators "))).toBe(true)
  })

  it("maps the flags to a view and a selection", () => {
    const options = toStakingValidatorsCommandOptions(
      { network: TestNetworkName, state: [StakingValidatorStage.registered], operator: ["X"] },
      false,
      environment
    )
    expect(options.select).toEqual({ stages: [StakingValidatorStage.registered], operators: ["X"] })
    expect(options.view.network.name).toBe(TestNetworkName)
    expect(toStakingValidatorsCommandOptions({ network: TestNetworkName }, false, environment).select).toEqual({ stages: [], operators: [] })
  })

  it("reads the selection through the profile's staking inspector, closes it, and prints the table", async () => {
    const staking = createFakeStakingInspector([Validator]),
      { context, written, createNetworkRegistry, createStakingInspector } = createTestContext(createFakeInspector(), undefined, undefined, staking),
      options = toStakingValidatorsCommandOptions({ network: TestNetworkName, block: "777", state: [StakingValidatorStage.active] }, false, environment)
    await runStakingValidators(context, options)
    expect(createNetworkRegistry).toHaveBeenCalledWith(options.view.network, environment, 777, undefined)
    expect(createStakingInspector).toHaveBeenCalledWith(ChainKind.EVM, expect.objectContaining({ network: options.view.network }), {
      concurrency: undefined
    })
    expect(staking.validators).toHaveBeenCalledWith({ stages: [StakingValidatorStage.active], operators: [] })
    expect(staking.close).toHaveBeenCalledTimes(1)
    expect(written).toHaveLength(1)
    expect(written[0]).toContain(`${TestNetworkName}  block 777`)
    expect(written[0]).toContain("1 validator: 1 active")
    expect(written[0]).toContain("1657045")
  })

  it("prints JSON with --json", async () => {
    const { context, written } = createTestContext(createFakeInspector(), undefined, undefined, createFakeStakingInspector([Validator]))
    await runStakingValidators(context, toStakingValidatorsCommandOptions({ network: TestNetworkName, json: true }, false, environment))
    expect(JSON.parse(written[0])).toMatchObject({ network: TestNetworkName, validators: [{ stage: "active", index: "1657045" }] })
  })

  it("runs as staking validators, refusing Solana before anything is read", async () => {
    const { context, createNetworkRegistry, createStakingInspector, written } = createTestContext(createFakeInspector()),
      command = createStakingValidatorsCommand(context)
    expect(command.command).toBe(StakingCommand.validators)
    await command.handler({ _: [], $0: "wex", network: TestNetworkName, networksFile: file, chain: "SVM" })
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
    expect(createNetworkRegistry).not.toHaveBeenCalled()
    expect(createStakingInspector).not.toHaveBeenCalled()
    expect(written).toEqual([])
    expect(StakingInspector.SolanaNotSupported).toBe("Solana staking is not supported yet")
  })

  it("fails usage without a network", async () => {
    const { context } = createTestContext(createFakeInspector())
    await createStakingValidatorsCommand(context).handler({ _: [], $0: "wex" })
    expect(context.exitCode).toBe(ExplorerExitCode.usage)
  })
})
