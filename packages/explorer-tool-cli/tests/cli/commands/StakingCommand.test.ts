import { createStakingCommand, ExplorerCommand, StakingCommand, StakingCommandUsage } from "@wireio/explorer-tool-cli"
import type { Argv, CommandModule } from "yargs"

import { createFakeInspector, createTestContext } from "../../common/fixtures.js"

describe("StakingCommand", () => {
  it("names each view by itself", () => {
    expect(Object.entries(StakingCommand).every(([key, value]) => key === value)).toBe(true)
    expect(Object.values(StakingCommand)).toEqual(["validators", "operators", "flows", "rounds", "yield", "capture", "record"])
  })

  it("is the staking group, which requires one of its views", () => {
    const command = createStakingCommand(createTestContext(createFakeInspector()).context),
      registered: CommandModule[] = [],
      demanded: number[] = [],
      builder = {
        command(module: CommandModule) {
          registered.push(module)
          return builder
        },
        demandCommand(count: number) {
          demanded.push(count)
          return builder
        }
      }
    expect(command.command).toBe(StakingCommandUsage)
    expect(StakingCommandUsage).toBe(`${ExplorerCommand.staking} <view>`)
    ;(command.builder as (argv: Argv) => unknown)(builder as unknown as Argv)
    expect(registered.map(module => module.command)).toEqual([
      StakingCommand.validators,
      StakingCommand.operators,
      StakingCommand.flows,
      StakingCommand.rounds,
      StakingCommand.yield,
      StakingCommand.capture,
      StakingCommand.record
    ])
    expect(demanded).toEqual([1])
  })
})
