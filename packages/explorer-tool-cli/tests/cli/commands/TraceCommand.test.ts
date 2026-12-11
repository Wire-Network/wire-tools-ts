import { OppFollower, OutputFormat } from "@wireio/explorer-shared"
import {
  applyTraceArgs,
  createTraceCommand,
  ExplorerCommand,
  ExplorerExitCode,
  ExplorerUsageError,
  runTrace,
  toTraceCommandOptions,
  TraceCommandExamples,
  TraceCommandLine
} from "@wireio/explorer-tool-cli"
import { ChainKind } from "@wireio/opp-typescript-models"

import { createFakeInspector, createTestContext } from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

const EthereumHash = `0x${"ab".repeat(32)}`

describe("TraceCommand", () => {
  it("registers the id, chain, cluster and output arguments with examples", () => {
    const { argv, options, examples } = createYargsRecorder()
    applyTraceArgs(argv)
    expect(options.get("id")).toMatchObject({ type: "string" })
    expect(options.get("chain")).toMatchObject({ type: "string", choices: ["EVM", "SVM", "WIRE"] })
    expect(options.get("follow")).toMatchObject({ type: "boolean" })
    expect(options.get("hops")).toMatchObject({ type: "number", implies: "follow" })
    expect(options.has("cluster-path") && options.has("json")).toBe(true)
    ;(createTraceCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(examples).toEqual(TraceCommandExamples)
    expect(TraceCommandExamples.every(([line]) => line.startsWith("$0 trace "))).toBe(true)
  })

  it("maps the arguments to a run", () => {
    expect(toTraceCommandOptions({ clusterPath: "/tmp/cluster", id: "abc", chain: "SVM" }, false)).toEqual({
      clusterPath: "/tmp/cluster",
      id: "abc",
      chain: ChainKind.SVM,
      follow: false,
      maxHops: OppFollower.DefaultMaxHops,
      output: { format: OutputFormat.text, render: { color: false, fullValues: false } }
    })
    expect(toTraceCommandOptions({ clusterPath: "/tmp/cluster", id: EthereumHash }, false).chain).toBeUndefined()
    expect(toTraceCommandOptions({ clusterPath: "/tmp/cluster", id: EthereumHash, follow: true, hops: 3 }, false)).toMatchObject({
      follow: true,
      maxHops: 3
    })
  })

  it("refuses a hop count that is not a whole number of at least 1", () => {
    ;[0, -1, 1.5].forEach(hops =>
      expect(() => toTraceCommandOptions({ clusterPath: "/tmp/cluster", id: EthereumHash, follow: true, hops }, false)).toThrow(
        ExplorerUsageError
      )
    )
  })

  it("follows the transaction through OPP when asked, and writes the whole trace", async () => {
    const { context, written, registry } = createTestContext(createFakeInspector()),
      follow = jest.spyOn(OppFollower, "follow")
    await runTrace(
      context,
      toTraceCommandOptions({ clusterPath: "/tmp/cluster", id: EthereumHash, follow: true, hops: 2, json: true }, false)
    )
    expect(follow).toHaveBeenCalledWith(
      registry,
      expect.objectContaining({ id: EthereumHash }),
      expect.objectContaining({ maxHops: 2, signal: context.signal })
    )
    expect(JSON.parse(written[0])).toMatchObject({ origin: { id: EthereumHash, chain: "EVM" }, hops: [], unresolved: [] })
    follow.mockRestore()
  })

  it("decodes the transaction on the chain its id belongs to", async () => {
    const inspector = createFakeInspector(),
      { context, written, createInspector, registry } = createTestContext(inspector)
    await runTrace(context, toTraceCommandOptions({ clusterPath: "/tmp/cluster", id: EthereumHash }, false))
    expect(createInspector).toHaveBeenCalledWith(ChainKind.EVM, { endpoint: "EVM", interfaces: registry.interfaces })
    expect(inspector.transaction).toHaveBeenCalledWith(EthereumHash)
    expect(written).toEqual([expect.stringMatching(new RegExp(`^EVM ${EthereumHash} `))])
    expect(inspector.close).toHaveBeenCalled()
  })

  it("writes the transaction alone unless asked to follow", async () => {
    const { context } = createTestContext(createFakeInspector()),
      follow = jest.spyOn(OppFollower, "follow")
    await runTrace(context, toTraceCommandOptions({ clusterPath: "/tmp/cluster", id: EthereumHash }, false))
    expect(follow).not.toHaveBeenCalled()
    follow.mockRestore()
  })

  it("runs as the trace command, failing on an id of no known form", async () => {
    const { context } = createTestContext(createFakeInspector()),
      command = createTraceCommand(context)
    expect(command.command).toBe(TraceCommandLine)
    expect(TraceCommandLine).toBe(`${ExplorerCommand.trace} <id>`)
    await command.handler({ clusterPath: "/tmp/cluster", id: "0x12", _: [], $0: "wex" })
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
  })
})
