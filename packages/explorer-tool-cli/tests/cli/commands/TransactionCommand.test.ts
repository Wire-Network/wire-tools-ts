import Fs from "node:fs"

import { OutputFormat } from "@wireio/explorer-shared"
import {
  applyTransactionArgs,
  createTransactionCommand,
  ExplorerExitCode,
  runTransaction,
  toTransactionCommandOptions,
  TransactionCommandExamples,
  TransactionCommandLine
} from "@wireio/explorer-tool-cli"
import { ChainKind } from "@wireio/opp-typescript-models"

import {
  createFakeInspector,
  createNetworksFile,
  createTestContext,
  TestNetworkName,
  type NetworksFileFixture
} from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("TransactionCommand", () => {
  it("registers the id positional with the connection and output flags", () => {
    const { argv, options } = createYargsRecorder()
    applyTransactionArgs(argv)
    expect(options.get("id")).toMatchObject({ type: "string" })
    expect(options.has("chain") && options.has("full")).toBe(true)
    expect(TransactionCommandLine).toBe("tx <id>")
  })

  it("adds its examples to the command's help", () => {
    const { argv, examples } = createYargsRecorder()
    ;(createTransactionCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(examples).toEqual(TransactionCommandExamples)
    expect(TransactionCommandExamples.every(([line]) => line.startsWith("$0 tx "))).toBe(true)
  })

  it("decodes the transaction and writes it", async () => {
    const inspector = createFakeInspector(),
      { context, written } = createTestContext(inspector)
    await runTransaction(
      context,
      toTransactionCommandOptions({ chain: "EVM", rpc: "http://anvil", id: "0xfeed", json: true }, false)
    )
    expect(inspector.transaction).toHaveBeenCalledWith("0xfeed")
    expect(JSON.parse(written[0])).toMatchObject({ chain: "EVM", id: "0xfeed", calls: [{ function: "epoch" }] })
    expect(inspector.close).toHaveBeenCalled()
  })

  it("maps the arguments to a run", () => {
    expect(toTransactionCommandOptions({ chain: "SVM", rpc: "http://validator", id: "5x" }, false)).toEqual({
      connection: { chain: ChainKind.SVM, endpoint: "http://validator", interfaceFiles: [] },
      output: { format: OutputFormat.text, render: { color: false, fullValues: false } },
      id: "5x"
    })
  })

  it("decodes a transaction through a network profile's node and deployment", async () => {
    const networks: NetworksFileFixture = createNetworksFile(),
      inspector = createFakeInspector(),
      { context, createInspector, networkRegistry } = createTestContext(inspector)
    try {
      await runTransaction(
        context,
        toTransactionCommandOptions({ network: TestNetworkName, id: "0xfeed" }, false, { WEX_NETWORKS_FILE: networks.file })
      )
      expect(createInspector).toHaveBeenCalledWith(ChainKind.EVM, { endpoint: "EVM", interfaces: networkRegistry.interfaces })
      expect(inspector.transaction).toHaveBeenCalledWith("0xfeed")
      expect(inspector.close).toHaveBeenCalled()
    } finally {
      Fs.rmSync(networks.directory, { recursive: true, force: true })
    }
  })

  it("runs as the tx command, failing on a missing transaction", async () => {
    const inspector = createFakeInspector(),
      { context } = createTestContext(inspector)
    inspector.transaction.mockRejectedValueOnce(new Error("no transaction"))
    await createTransactionCommand(context).handler({ chain: "EVM", rpc: "http://anvil", id: "0x0", _: [], $0: "wex" })
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
  })
})
