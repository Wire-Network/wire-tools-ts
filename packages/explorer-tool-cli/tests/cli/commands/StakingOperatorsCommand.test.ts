import Fs from "node:fs"

import { StakingOperatorVerdict, type StakingOperator } from "@wireio/explorer-shared"
import {
  applyStakingOperatorsArgs,
  createStakingOperatorsCommand,
  ExplorerExitCode,
  runStakingOperators,
  StakingCommand,
  StakingOperatorsCommandExamples,
  toStakingOperatorsCommandOptions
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

const Ether = 10n ** 18n,
  liqEth = (value: bigint) => ({ value, symbol: "liqETH", decimals: 18 })

/** An operator with one spare key. */
const Operator: StakingOperator = {
  chain: ChainKind.EVM,
  operator: { address: "0x22AbC0DA6dd4A6B36c7007eC06FDF8f89552A2E8", label: "X" },
  bond: liqEth(64n * Ether),
  reserved: liqEth(32n * Ether),
  spareKeys: 1,
  penalties: liqEth(0n),
  depositFees: liqEth(0n),
  keys: {},
  canAddKey: true,
  verdict: StakingOperatorVerdict.spare
}

describe("StakingOperatorsCommand", () => {
  let directory: string, file: string, environment: NodeJS.ProcessEnv

  beforeEach(() => {
    ;({ directory, file } = createNetworksFile())
    environment = { WEX_NETWORKS_FILE: file, XDG_CACHE_HOME: directory }
  })
  afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

  it("registers the view flags and --can-add, with examples", () => {
    const { argv, options, examples } = createYargsRecorder()
    applyStakingOperatorsArgs(argv)
    expect(["network", "json", "block", "refresh", "concurrency", "chain"].every(flag => options.has(flag))).toBe(true)
    expect(options.get("can-add")).toMatchObject({ type: "boolean" })
    ;(createStakingOperatorsCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(examples).toEqual(StakingOperatorsCommandExamples)
    expect(StakingOperatorsCommandExamples.every(([line]) => line.startsWith("$0 staking operators "))).toBe(true)
  })

  it("maps --can-add to the selection", () => {
    expect(toStakingOperatorsCommandOptions({ network: TestNetworkName, canAdd: true }, false, environment).select).toEqual({ canAddOnly: true })
    expect(toStakingOperatorsCommandOptions({ network: TestNetworkName }, false, environment).select).toEqual({ canAddOnly: false })
  })

  it("reads the operators through the profile's staking inspector, closes it, and prints the table", async () => {
    const staking = createFakeStakingInspector([], [Operator]),
      { context, written } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    await runStakingOperators(context, toStakingOperatorsCommandOptions({ network: TestNetworkName, canAdd: true }, false, environment))
    expect(staking.operators).toHaveBeenCalledWith({ canAddOnly: true })
    expect(staking.close).toHaveBeenCalledTimes(1)
    expect(written[0]).toContain("1 operator · 1 can add a key")
    expect(written[0]).toContain("yes: 1 key")
  })

  it("closes the inspector when the read fails", async () => {
    const staking = createFakeStakingInspector(),
      { context } = createTestContext(createFakeInspector(), undefined, undefined, staking)
    staking.operators.mockRejectedValue(new Error("node down"))
    await expect(runStakingOperators(context, toStakingOperatorsCommandOptions({ network: TestNetworkName }, false, environment))).rejects.toThrow(
      "node down"
    )
    expect(staking.close).toHaveBeenCalledTimes(1)
  })

  it("runs as staking operators, failing usage without a network", async () => {
    const { context } = createTestContext(createFakeInspector()),
      command = createStakingOperatorsCommand(context)
    expect(command.command).toBe(StakingCommand.operators)
    await command.handler({ _: [], $0: "wex" })
    expect(context.exitCode).toBe(ExplorerExitCode.usage)
  })
})
