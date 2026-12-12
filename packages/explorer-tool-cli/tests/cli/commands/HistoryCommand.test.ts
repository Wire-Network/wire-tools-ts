import Fs from "node:fs"

import { OutputFormat, type ActivityOptions, type TimeWindow } from "@wireio/explorer-shared"
import {
  applyHistoryArgs,
  createHistoryCommand,
  ExplorerCommand,
  ExplorerExitCode,
  HistoryCommandExamples,
  runHistory,
  toHistoryCommandOptions
} from "@wireio/explorer-tool-cli"
import { ChainKind } from "@wireio/opp-typescript-models"
import { Logger } from "@wireio/shared"

import {
  createFakeInspector,
  createFakeNetworkRegistry,
  createNetworksFile,
  createTestContext,
  createTransaction,
  Other,
  Pool,
  TestNetworkName,
  type NetworksFileFixture
} from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

const Now = new Date(2026, 11, 4, 18, 40)

describe("HistoryCommand", () => {
  it("registers the window and scan flags", () => {
    const { argv, options } = createYargsRecorder()
    applyHistoryArgs(argv)
    expect(options.get("address")).toMatchObject({ type: "string", array: true })
    expect(["from", "to", "for", "direct-only", "include-onblock", "poll-ms", "rpc", "json"].every(flag => options.has(flag))).toBe(
      true
    )
  })

  it("adds its examples to the command's help", () => {
    const { argv, examples } = createYargsRecorder()
    ;(createHistoryCommand(createTestContext(createFakeInspector()).context).builder as (builder: typeof argv) => unknown)(argv)
    expect(examples).toEqual(HistoryCommandExamples)
    expect(HistoryCommandExamples.every(([line]) => line.startsWith("$0 history "))).toBe(true)
  })

  it("maps the flags to a run that prints JSON one document per line", () => {
    expect(
      toHistoryCommandOptions(
        { chain: "EVM", rpc: "http://anvil", address: [Pool], from: "18:35", for: "10m", directOnly: true, pollMs: 500, json: true },
        false
      )
    ).toEqual({
      connection: { chain: ChainKind.EVM, endpoint: "http://anvil", interfaceFiles: [] },
      output: { format: OutputFormat.json, render: { color: false, fullValues: false, pretty: false } },
      window: { from: "18:35", to: undefined, duration: "10m" },
      activity: { targets: [Pool], directOnly: true, includeOnblock: undefined, pollIntervalMs: 500, concurrency: undefined }
    })
  })

  it("writes each transaction of the resolved window as it arrives", async () => {
    const inspector = createFakeInspector(ChainKind.EVM, [createTransaction("0x1"), createTransaction("0x2")]),
      { context, written } = createTestContext(inspector),
      options = toHistoryCommandOptions({ chain: "EVM", rpc: "http://anvil", from: "18:35", to: "18:45", address: [Pool] }, false)
    await runHistory(context, options, Now)
    const [window, activity] = inspector.activity.mock.calls[0] as unknown as [TimeWindow, ActivityOptions]
    expect(window).toEqual({ from: new Date(2026, 11, 4, 18, 35), to: new Date(2026, 11, 4, 18, 45), follow: true })
    expect(activity.targets).toEqual([Pool])
    expect(activity.signal).toBe(context.signal)
    expect(written).toHaveLength(2)
    expect(written[0]).toMatch(/^EVM 0x1 .*\n$/s)
    expect(inspector.close).toHaveBeenCalled()
  })

  it("writes JSON Lines with --json", async () => {
    const inspector = createFakeInspector(ChainKind.EVM, [createTransaction("0x1")]),
      { context, written } = createTestContext(inspector)
    await runHistory(context, toHistoryCommandOptions({ chain: "EVM", rpc: "http://anvil", for: "1m", json: true }, false), Now)
    expect(written).toHaveLength(1)
    expect(written[0].split("\n")).toHaveLength(1)
    expect(JSON.parse(written[0]).id).toBe("0x1")
  })

  describe("through a network profile", () => {
    let networks: NetworksFileFixture, environment: NodeJS.ProcessEnv

    beforeEach(() => {
      networks = createNetworksFile()
      environment = { WEX_NETWORKS_FILE: networks.file }
    })
    afterEach(() => Fs.rmSync(networks.directory, { recursive: true, force: true }))

    /** What a history of the test profile read: its targets, its endpoint, and what it wrote. */
    interface ProfileHistory {
      targets: string[]
      endpoint: string
      written: string[]
    }

    /** The history of the test profile, with `address` the flag's values. */
    async function readTargets(address?: string[]): Promise<ProfileHistory> {
      const inspector = createFakeInspector(ChainKind.EVM, [createTransaction("0x1")]),
        { context, written, createInspector, networkRegistry } = createTestContext(inspector)
      await runHistory(
        context,
        toHistoryCommandOptions({ network: TestNetworkName, address, from: "18:35", to: "18:45" }, false, environment),
        Now
      )
      const [, activity] = inspector.activity.mock.calls[0] as unknown as [TimeWindow, ActivityOptions],
        [[, { endpoint, interfaces }]] = createInspector.mock.calls
      expect(interfaces).toBe(networkRegistry.interfaces)
      expect(inspector.close).toHaveBeenCalled()
      return { targets: activity.targets, endpoint, written }
    }

    it("reads every contract of the profile's deployment when no address is named", async () => {
      const { targets, endpoint, written } = await readTargets()
      expect(targets).toEqual([Pool])
      expect(endpoint).toBe("EVM")
      expect(written).toHaveLength(1)
    })

    it("reads the contracts named, by name or by address", async () => {
      expect((await readTargets(["PoolV2", Other])).targets).toEqual([Pool, Other])
    })

    it("shows nothing, reading no transaction, when the profile's deployment lists no contracts", async () => {
      const record = jest.spyOn(Logger.prototype, "log"),
        inspector = createFakeInspector(ChainKind.EVM, [createTransaction("0x1")]),
        { context, written } = createTestContext(inspector, undefined, createFakeNetworkRegistry([]))
      try {
        await runHistory(context, toHistoryCommandOptions({ network: TestNetworkName, from: "18:35", to: "18:45" }, false, environment), Now)
        expect(inspector.activity).not.toHaveBeenCalled()
        expect(written).toEqual([])
        expect(inspector.close).toHaveBeenCalled()
        expect(
          record.mock.calls.filter(([level, message]) => level === "warn" && String(message).includes(`${TestNetworkName}'s deployment lists no contracts`))
        ).toHaveLength(1)
      } finally {
        record.mockRestore()
      }
    })
  })

  it("runs as the history command, failing on a window it cannot resolve", async () => {
    const { context } = createTestContext(createFakeInspector()),
      command = createHistoryCommand(context)
    expect(command.command).toBe(ExplorerCommand.history)
    await command.handler({ chain: "EVM", rpc: "http://anvil", to: "18:45", _: [], $0: "wex" })
    expect(context.exitCode).toBe(ExplorerExitCode.failure)
  })
})
