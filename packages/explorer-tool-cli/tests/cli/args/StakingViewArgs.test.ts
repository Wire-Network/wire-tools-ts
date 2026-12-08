import Fs from "node:fs"

import { OutputFormat } from "@wireio/explorer-shared"
import { applyStakingViewArgs, ExplorerUsageError, StakingChainKinds, toStakingViewOptions } from "@wireio/explorer-tool-cli"
import { ChainKind } from "@wireio/opp-typescript-models"

import { createNetworksFile, TestNetworkName } from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("StakingViewArgs", () => {
  let directory: string, file: string, environment: NodeJS.ProcessEnv

  beforeEach(() => {
    ;({ directory, file } = createNetworksFile())
    environment = { WEX_NETWORKS_FILE: file }
  })
  afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

  it("takes Ethereum and Solana pools", () => {
    expect(StakingChainKinds).toEqual([ChainKind.EVM, ChainKind.SVM])
  })

  it("registers the network, output, read and --chain flags, the chains by name", () => {
    const { argv, options } = createYargsRecorder()
    applyStakingViewArgs(argv)
    expect(["network", "networks-file", "json", "block", "refresh", "concurrency"].every(flag => options.has(flag))).toBe(true)
    expect(options.get("chain")).toMatchObject({ type: "string", choices: ["EVM", "SVM"] })
    expect(options.get("chain").describe).toContain("SVM is not supported yet")
  })

  it("maps the flags to a view of the named profile, on Ethereum by default", () => {
    const view = toStakingViewOptions({ network: TestNetworkName, block: 5, json: true }, false, environment)
    expect(view).toMatchObject({
      chain: ChainKind.EVM,
      read: { block: 5 },
      refresh: false,
      output: { format: OutputFormat.json },
      environment
    })
    expect(view.network.name).toBe(TestNetworkName)
  })

  it("takes the chain by name", () => {
    expect(toStakingViewOptions({ network: TestNetworkName, chain: "SVM" }, true, environment).chain).toBe(ChainKind.SVM)
  })

  it("is a usage error without a profile", () => {
    expect(() => toStakingViewOptions({}, false, environment)).toThrow(ExplorerUsageError)
  })
})
