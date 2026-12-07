import Fs from "node:fs"
import Path from "node:path"

import { OutputFormat, type ChainInspector } from "@wireio/explorer-shared"
import {
  applyStateArgs,
  createStateCommand,
  ExplorerCommand,
  ExplorerExitCode,
  runState,
  StateCommandExamples,
  StateOptionKeys,
  toStateCommandOptions
} from "@wireio/explorer-tool-cli"
import { ChainKind } from "@wireio/opp-typescript-models"

import { createFakeInspector, createInterfaceDirectory, createTestContext, Pool, PoolAbi } from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("StateCommand", () => {
  let directory: string

  beforeAll(() => {
    directory = createInterfaceDirectory({ "Pool.json": PoolAbi })
  })

  afterAll(() => {
    Fs.rmSync(directory, { recursive: true, force: true })
  })

  it("registers the connection, output and state flags", () => {
    const { argv, options } = createYargsRecorder()
    applyStateArgs(argv)
    expect(options.get("address")).toMatchObject({ type: "string", demandOption: true })
    expect([...StateOptionKeys, "empty-slots"].every(key => options.has(key))).toBe(true)
    expect(options.has("rpc") && options.has("json")).toBe(true)
  })

  it("adds its examples to the command's help", () => {
    const { argv, examples } = createYargsRecorder()
    ;(createStateCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(examples).toEqual(StateCommandExamples)
    expect(StateCommandExamples.every(([line]) => line.startsWith("$0 state "))).toBe(true)
  })

  it("maps the flags to a run", () => {
    expect(
      toStateCommandOptions(
        { chain: "EVM", rpc: "http://anvil", abi: ["Pool.json"], address: Pool, call: "epoch()", json: true },
        true
      )
    ).toEqual({
      connection: { chain: ChainKind.EVM, endpoint: "http://anvil", interfaceFiles: [{ file: "Pool.json" }] },
      output: { format: OutputFormat.json, render: { color: false, fullValues: false, emptySlots: false } },
      target: Pool,
      state: { call: "epoch()" }
    })
    expect(
      toStateCommandOptions({ chain: "EVM", rpc: "http://anvil", address: Pool, emptySlots: true }, false).output.render.emptySlots
    ).toBe(true)
  })

  it("reads the target with its ABI bound, writes the state and closes the inspector", async () => {
    const inspector = createFakeInspector(),
      { context, written, createInspector } = createTestContext(inspector),
      file = Path.join(directory, "Pool.json")
    await runState(
      context,
      toStateCommandOptions({ chain: "EVM", rpc: "http://anvil", abi: [file], address: Pool, limit: 3 }, false)
    )
    const [chain, { endpoint, interfaces }] = createInspector.mock.calls[0] as unknown as [
      ChainKind,
      ChainInspector.Context
    ]
    expect([chain, endpoint]).toEqual([ChainKind.EVM, "http://anvil"])
    expect(interfaces.forAddress(ChainKind.EVM, Pool)?.name).toBe("Pool")
    expect(inspector.state).toHaveBeenCalledWith(Pool, { limit: 3 })
    expect(written).toEqual([`EVM Pool ${Pool}  block 40\n  view  epoch  9`])
    expect(inspector.close).toHaveBeenCalled()
  })

  it("closes the inspector when the read fails", async () => {
    const inspector = createFakeInspector(),
      { context } = createTestContext(inspector)
    inspector.state.mockRejectedValueOnce(new Error("refused"))
    await expect(
      runState(context, toStateCommandOptions({ chain: "EVM", rpc: "http://anvil", address: Pool }, false))
    ).rejects.toThrow("refused")
    expect(inspector.close).toHaveBeenCalled()
  })

  it("runs as the state command, turning a failure into the exit code", async () => {
    const inspector = createFakeInspector(),
      { context } = createTestContext(inspector),
      command = createStateCommand(context)
    inspector.state.mockRejectedValueOnce(new Error("refused"))
    expect(command.command).toBe(ExplorerCommand.state)
    await command.handler({ chain: "EVM", rpc: "http://anvil", address: Pool, _: [], $0: "wex" })
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
  })
})
