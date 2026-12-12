import { OutputFormat, type ActivityOptions, type TimeWindow } from "@wireio/explorer-shared"
import {
  applyInspectArgs,
  createInspectCommand,
  ExplorerCommand,
  ExplorerExitCode,
  InspectCommandExamples,
  InspectCommandLine,
  runInspect,
  toInspectCommandOptions
} from "@wireio/explorer-tool-cli"
import { ChainKind } from "@wireio/opp-typescript-models"

import { createFakeInspector, createTestContext, createTransaction, Pool } from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

const Now = new Date(2026, 11, 4, 18, 40)

describe("InspectCommand", () => {
  it("registers the contract, state, window and output arguments with examples", () => {
    const { argv, options, examples } = createYargsRecorder()
    applyInspectArgs(argv)
    expect(options.get("contract")).toMatchObject({ type: "string" })
    expect(
      ["cluster-path", "call", "table", "limit", "empty-slots", "from", "for", "direct-only", "json"].every(flag => options.has(flag))
    ).toBe(true)
    ;(createInspectCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(examples).toEqual(InspectCommandExamples)
    expect(InspectCommandExamples.every(([line]) => line.startsWith("$0 inspect "))).toBe(true)
  })

  it("maps the arguments to a run, with a window only when one is given", () => {
    expect(toInspectCommandOptions({ clusterPath: "/tmp/cluster", contract: "Pool", call: "epoch()" }, false)).toEqual({
      clusterPath: "/tmp/cluster",
      contract: "Pool",
      output: { format: OutputFormat.text, render: { color: false, fullValues: false, pretty: false, emptySlots: false } },
      state: { call: "epoch()" },
      window: undefined,
      activity: { directOnly: undefined, includeOnblock: undefined, pollIntervalMs: undefined, concurrency: undefined }
    })
    expect(
      toInspectCommandOptions({ clusterPath: "/tmp/cluster", contract: "Pool", emptySlots: true }, false).output.render.emptySlots
    ).toBe(true)
    expect(toInspectCommandOptions({ clusterPath: "/tmp/cluster", contract: "Pool", for: "2m" }, false).window).toEqual({
      from: undefined,
      to: undefined,
      duration: "2m"
    })
  })

  it("writes the contract's state through its chain's node, alone without a window", async () => {
    const inspector = createFakeInspector(),
      { context, written, createInspector, registry } = createTestContext(inspector)
    await runInspect(context, toInspectCommandOptions({ clusterPath: "/tmp/cluster", contract: "PoolV2", limit: 2 }, false), Now)
    expect(createInspector).toHaveBeenCalledWith(ChainKind.EVM, { endpoint: "EVM", interfaces: registry.interfaces })
    expect(inspector.state).toHaveBeenCalledWith(Pool, { limit: 2 })
    expect(inspector.activity).not.toHaveBeenCalled()
    expect(written).toEqual([expect.stringMatching(/^EVM Pool 0x5FbD.*\n {2}view {2}epoch {2}9\n$/s)])
    expect(inspector.close).toHaveBeenCalledTimes(1)
  })

  it("follows the state with the contract's transactions in the window", async () => {
    const inspector = createFakeInspector(ChainKind.EVM, [createTransaction("0x7")]),
      { context, written } = createTestContext(inspector)
    await runInspect(
      context,
      toInspectCommandOptions({ clusterPath: "/tmp/cluster", contract: "Pool", from: "18:30", to: "18:35", json: true }, false),
      Now
    )
    const [window, activity] = inspector.activity.mock.calls[0] as unknown as [TimeWindow, ActivityOptions]
    expect(window.follow).toBe(false)
    expect(activity.targets).toEqual([Pool])
    expect(written.map(line => JSON.parse(line).chain)).toEqual(["EVM", "EVM"])
    expect(JSON.parse(written[1]).id).toBe("0x7")
  })

  it("runs as the inspect command, failing on a name the cluster does not have", async () => {
    const { context } = createTestContext(createFakeInspector()),
      command = createInspectCommand(context)
    expect(command.command).toBe(InspectCommandLine)
    expect(InspectCommandLine).toBe(`${ExplorerCommand.inspect} <contract>`)
    await command.handler({ clusterPath: "/tmp/cluster", contract: "Nothing", _: [], $0: "wex" })
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
  })
})
