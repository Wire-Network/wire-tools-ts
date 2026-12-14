import { OutputFormat, type ActivityOptions, type TimeWindow } from "@wireio/explorer-shared"
import {
  ActivityCommandExamples,
  applyActivityArgs,
  createActivityCommand,
  ExplorerCommand,
  ExplorerExitCode,
  runActivity,
  toActivityCommandOptions
} from "@wireio/explorer-tool-cli"
import { ChainKind } from "@wireio/opp-typescript-models"

import { createFakeInspector, createTestContext, createTransaction, Pool } from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

const Now = new Date(2026, 11, 4, 18, 40)

describe("ActivityCommand", () => {
  it("registers the cluster, chain, contract, window, scan and output flags with examples", () => {
    const { argv, options, examples } = createYargsRecorder()
    applyActivityArgs(argv)
    expect(options.get("contract")).toMatchObject({ type: "string", array: true })
    expect(["cluster-path", "chain", "from", "to", "for", "direct-only", "poll-ms", "json"].every(flag => options.has(flag))).toBe(
      true
    )
    ;(createActivityCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(examples).toEqual(ActivityCommandExamples)
    expect(ActivityCommandExamples.every(([line]) => line.startsWith("$0 activity "))).toBe(true)
  })

  it("maps the flags to a run that prints JSON one document per line", () => {
    expect(
      toActivityCommandOptions(
        { clusterPath: "/tmp/cluster", chain: ["EVM"], contract: ["Pool"], for: "5m", directOnly: true, json: true },
        false
      )
    ).toEqual({
      clusterPath: "/tmp/cluster",
      chains: [ChainKind.EVM],
      contracts: ["Pool"],
      output: { format: OutputFormat.json, render: { color: false, fullValues: false, pretty: false } },
      window: { from: undefined, to: undefined, duration: "5m" },
      activity: { directOnly: true, includeOnblock: undefined, pollIntervalMs: undefined, concurrency: undefined }
    })
  })

  it("writes each transaction of the chosen contracts in the resolved window", async () => {
    const inspector = createFakeInspector(ChainKind.EVM, [createTransaction("0x1"), createTransaction("0x2")]),
      { context, written, createInspector, registry } = createTestContext(inspector)
    await runActivity(
      context,
      toActivityCommandOptions({ clusterPath: "/tmp/cluster", contract: ["Pool"], from: "18:35", to: "18:39" }, false),
      Now
    )
    const [window, activity] = inspector.activity.mock.calls[0] as unknown as [TimeWindow, ActivityOptions]
    expect(window).toEqual({ from: new Date(2026, 11, 4, 18, 35), to: new Date(2026, 11, 4, 18, 39), follow: false })
    expect(activity.targets).toEqual([Pool])
    expect(activity.signal.aborted).toBe(true)
    expect(createInspector).toHaveBeenCalledTimes(1)
    expect(createInspector).toHaveBeenCalledWith(ChainKind.EVM, { endpoint: "EVM", interfaces: registry.interfaces })
    expect(written).toHaveLength(2)
    expect(written[0]).toMatch(/^EVM 0x1 .*\n$/s)
    expect(inspector.close).toHaveBeenCalled()
  })

  it("reads every chain of the cluster when no contract is named", async () => {
    const inspector = createFakeInspector(),
      { context, createInspector } = createTestContext(inspector)
    await runActivity(context, toActivityCommandOptions({ clusterPath: "/tmp/cluster", from: "18:35", to: "18:39", json: true }, false), Now)
    expect(createInspector.mock.calls.map(([chain]) => chain)).toEqual([ChainKind.EVM, ChainKind.SVM, ChainKind.WIRE])
  })

  it("runs as the activity command, failing on a contract the cluster does not have", async () => {
    const { context } = createTestContext(createFakeInspector()),
      command = createActivityCommand(context)
    expect(command.command).toBe(ExplorerCommand.activity)
    await command.handler({ clusterPath: "/tmp/cluster", contract: ["Nothing"], for: "1m", _: [], $0: "wex" })
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
  })
})
