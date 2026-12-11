import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { NetworkProfiles } from "@wireio/explorer-shared"

const Home = "/home/tester",
  Ethereum = {
    chainId: 560048,
    rpc: { url: "https://ethereum-hoodi-rpc.publicnode.com" },
    addressBook: "books/liqeth-addrs-hoodi-bdj5.json",
    deployBlock: 3_780_844
  }

describe("NetworkProfiles", () => {
  let directory: string

  beforeEach(() => {
    directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-profiles-"))
  })

  afterEach(() => {
    Fs.rmSync(directory, { recursive: true, force: true })
  })

  /** Write a profiles document and return its file. */
  function writeDocument(content: unknown): string {
    const file = Path.join(directory, "networks.json")
    Fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content))
    return file
  }

  it("reads the default document from $WEX_NETWORKS_FILE", () => {
    const file = writeDocument({ networks: { mainnet: { ethereum: { ...Ethereum, artifactsPath: "/repo" } } } }),
      profiles = NetworkProfiles.load(undefined, { environment: { WEX_NETWORKS_FILE: file }, homePath: Home })
    expect(profiles.file).toBe(file)
    expect(profiles.names).toEqual(["mainnet"])
  })

  it("says where it looked when the document is missing", () => {
    const missing = Path.join(directory, "absent.json")
    expect(() => NetworkProfiles.load(missing, { environment: {}, homePath: Home })).toThrow(`no network profiles at ${missing}`)
  })

  it("names the invalid member of an invalid document", () => {
    const file = writeDocument({ networks: { mainnet: { ethereum: { ...Ethereum, chainId: "one" } } } })
    expect(() => NetworkProfiles.load(file, { environment: {}, homePath: Home })).toThrow(
      expect.objectContaining({ message: expect.stringContaining(`invalid network profiles document ${file}`) })
    )
  })

  it("lists the profiles sorted", () => {
    const file = writeDocument({
      networks: { mainnet: { ethereum: Ethereum }, "hoodi-bdj5": { ethereum: Ethereum }, "hoodi-bdj3": { ethereum: Ethereum } }
    })
    expect(NetworkProfiles.load(file, { environment: {}, homePath: Home }).names).toEqual(["hoodi-bdj3", "hoodi-bdj5", "mainnet"])
  })

  it("resolves a profile's paths against the document and the home directory", () => {
    const file = writeDocument({ networks: { "hoodi-bdj5": { ethereum: { ...Ethereum, artifactsPath: "~/wire-ethereum" } } } }),
      { name, profile } = NetworkProfiles.load(file, { environment: {}, homePath: Home }).assert("hoodi-bdj5")
    expect(name).toBe("hoodi-bdj5")
    expect(profile.ethereum.addressBook).toBe(Path.join(directory, "books/liqeth-addrs-hoodi-bdj5.json"))
    expect(profile.ethereum.artifactsPath).toBe("/home/tester/wire-ethereum")
  })

  it("resolves a yield snapshot directory like the other paths, and leaves it out when the profile names none", () => {
    const file = writeDocument({
        networks: {
          "hoodi-bdj5": { ethereum: { ...Ethereum, artifactsPath: "/repo", yieldSnapshotsPath: "~/dev/testing/yield_snapshots-bdj5" } },
          relative: { ethereum: { ...Ethereum, artifactsPath: "/repo", yieldSnapshotsPath: "snapshots" } },
          mainnet: { ethereum: { ...Ethereum, artifactsPath: "/repo" } }
        }
      }),
      profiles = NetworkProfiles.load(file, { environment: {}, homePath: Home })
    expect(profiles.assert("hoodi-bdj5").profile.ethereum.yieldSnapshotsPath).toBe("/home/tester/dev/testing/yield_snapshots-bdj5")
    expect(profiles.assert("relative").profile.ethereum.yieldSnapshotsPath).toBe(Path.join(directory, "snapshots"))
    expect("yieldSnapshotsPath" in profiles.assert("mainnet").profile.ethereum).toBe(false)
  })

  it("takes the artifacts from $WIRE_ETH_PATH when the profile names none", () => {
    const file = writeDocument({ networks: { mainnet: { ethereum: Ethereum } } }),
      { profile } = NetworkProfiles.load(file, { environment: { WIRE_ETH_PATH: "/repos/wire-ethereum" }, homePath: Home }).assert(
        "mainnet"
      )
    expect(profile.ethereum.artifactsPath).toBe("/repos/wire-ethereum")
  })

  it("refuses a profile with no artifacts path when $WIRE_ETH_PATH is unset", () => {
    const file = writeDocument({ networks: { mainnet: { ethereum: Ethereum } } })
    expect(() => NetworkProfiles.load(file, { environment: {}, homePath: Home }).assert("mainnet")).toThrow(
      "network profile \"mainnet\" names no ethereum.artifactsPath and $WIRE_ETH_PATH is unset"
    )
  })

  it("lists the existing profiles for an unknown name", () => {
    const file = writeDocument({ networks: { mainnet: { ethereum: Ethereum } } })
    expect(() => NetworkProfiles.load(file, { environment: {}, homePath: Home }).assert("hoodi")).toThrow(
      `no network profile "hoodi" in ${file}; profiles: mainnet`
    )
  })
})
