import Fs from "node:fs"
import Path from "node:path"

import { applyNetworkArgs, ExplorerUsageError, toNetwork } from "@wireio/explorer-tool-cli"

import { createNetworksFile, TestNetworkName } from "../../common/fixtures.js"
import { createYargsRecorder } from "../../common/yargsRecorder.js"

describe("NetworkArgs", () => {
  let directory: string, file: string

  beforeEach(() => ({ directory, file } = createNetworksFile()))
  afterEach(() => Fs.rmSync(directory, { recursive: true, force: true }))

  it("registers -n/--network and --networks-file", () => {
    const { argv, options } = createYargsRecorder()
    applyNetworkArgs(argv)
    expect(options.get("network")).toMatchObject({ alias: "n", type: "string" })
    expect(options.get("networks-file")).toMatchObject({ type: "string" })
    expect(options.get("networks-file").describe).toContain("$WEX_NETWORKS_FILE")
  })

  it("loads the named profile from the named file, its paths made absolute", () => {
    const network = toNetwork({ network: TestNetworkName, networksFile: file }, {})
    expect(network.name).toBe(TestNetworkName)
    expect(network.profile.ethereum.addressBook).toBe(Path.join(directory, "book.json"))
    expect(network.profile.ethereum.artifactsPath).toBe(Path.join(directory, "artifacts"))
  })

  it("finds the profiles file through $WEX_NETWORKS_FILE", () => {
    expect(toNetwork({ network: TestNetworkName }, { WEX_NETWORKS_FILE: file }).name).toBe(TestNetworkName)
  })

  it("is a usage error when no profile is named", () => {
    expect(() => toNetwork({}, { WEX_NETWORKS_FILE: file })).toThrow(ExplorerUsageError)
    expect(() => toNetwork({ network: "" }, { WEX_NETWORKS_FILE: file })).toThrow("-n <profile>")
  })

  it("names the profiles it has when the named one is missing", () => {
    expect(() => toNetwork({ network: "mainnet", networksFile: file }, {})).toThrow(`profiles: ${TestNetworkName}`)
  })

  it("says where it looked when the profiles file is missing", () => {
    expect(() => toNetwork({ network: TestNetworkName, networksFile: Path.join(directory, "none.json") }, {})).toThrow(
      `no network profiles at ${Path.join(directory, "none.json")}`
    )
  })
})
