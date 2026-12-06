import { OutputFormat } from "@wireio/explorer-shared"
import {
  applyContractsArgs,
  ContractsCommandExamples,
  createContractsCommand,
  ExplorerCommand,
  ExplorerExitCode,
  runContracts,
  toContractsCommandOptions
} from "@wireio/explorer-tool-cli"
import { ChainKind } from "@wireio/opp-typescript-models"

import { createFakeInspector, createTestContext, Pool } from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("ContractsCommand", () => {
  it("registers the cluster, chain and output flags with examples", () => {
    const { argv, options, examples } = createYargsRecorder()
    applyContractsArgs(argv)
    expect(["cluster-path", "chain", "json"].every(flag => options.has(flag))).toBe(true)
    ;(createContractsCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(examples).toEqual(ContractsCommandExamples)
    expect(ContractsCommandExamples.every(([line]) => line.startsWith("$0 contracts "))).toBe(true)
  })

  it("maps the flags to a run", () => {
    expect(toContractsCommandOptions({ clusterPath: "/tmp/cluster", chain: ["SVM"], json: true }, true)).toEqual({
      clusterPath: "/tmp/cluster",
      chains: [ChainKind.SVM],
      output: { format: OutputFormat.json, render: { color: false, fullValues: false } }
    })
  })

  it("lists the selected chains' contracts of the cluster", async () => {
    const { context, written, createRegistry } = createTestContext(createFakeInspector())
    await runContracts(context, toContractsCommandOptions({ clusterPath: "/tmp/cluster", chain: ["EVM", "WIRE"] }, false))
    expect(createRegistry).toHaveBeenCalledWith("/tmp/cluster")
    expect(written).toHaveLength(1)
    expect(written[0]).toContain(`Pool  ${Pool}  PoolV2  proxy of ${Pool}`)
    expect(written[0]).toContain("WIRE  1 contracts")
    expect(written[0]).not.toContain("liqsol_core")
  })

  it("runs as the contracts command, failing usage without a cluster", async () => {
    const { context } = createTestContext(createFakeInspector()),
      command = createContractsCommand(context),
      environment = process.env.WIRE_CLUSTER_PATH
    delete process.env.WIRE_CLUSTER_PATH
    try {
      expect(command.command).toBe(ExplorerCommand.contracts)
      await command.handler({ _: [], $0: "wex" })
      expect(context.exitCode).toBe(ExplorerExitCode.usage)
    } finally {
      if (environment != null) process.env.WIRE_CLUSTER_PATH = environment
    }
  })
})
