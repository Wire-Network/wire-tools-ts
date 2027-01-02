import {
  createStakingCommand,
  DefaultCommandName,
  ExplorerCommand,
  StakingCommand,
  StakingCommandUsage,
  StakingValidatorIdPositional
} from "@wireio/explorer-tool-cli"
import type { Argv, CommandModule } from "yargs"

import { createFakeInspector, createTestContext } from "../../common/fixtures.js"

describe("StakingCommand", () => {
  it("names each view by itself", () => {
    expect(Object.entries(StakingCommand).every(([key, value]) => key === value)).toBe(true)
    expect(Object.values(StakingCommand)).toEqual(["summary", "validators", "validator", "operators", "flows", "rounds", "submittal", "yield", "capture", "record"])
  })

  it("is the staking group, whose default view is the summary, so it demands none", () => {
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
    expect(StakingCommandUsage).toBe(`${ExplorerCommand.staking} [view]`)
    ;(command.builder as (argv: Argv) => unknown)(builder as unknown as Argv)
    expect(registered.map(module => module.command)).toEqual([
      [StakingCommand.summary, DefaultCommandName],
      StakingCommand.validators,
      `${StakingCommand.validator} ${StakingValidatorIdPositional}`,
      StakingCommand.operators,
      StakingCommand.flows,
      StakingCommand.rounds,
      StakingCommand.submittal,
      StakingCommand.yield,
      StakingCommand.capture,
      StakingCommand.record
    ])
    expect(demanded).toEqual([])
  })
})
