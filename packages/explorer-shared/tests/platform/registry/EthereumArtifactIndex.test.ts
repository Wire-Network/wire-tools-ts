import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { EthereumArtifactIndex, type EthereumArtifact } from "@wireio/explorer-shared"
import { ethers } from "ethers"

import { writeArtifact } from "./registryFixtures.js"

const OwnerFunction = "owner()",
  MintFunction = "mint(uint256)",
  BurnFunction = "burn(uint256)"

/** An artifact with a name, code, and an ABI of functions. */
function artifact(contractName: string, deployedBytecode: string, functions: string[] = []): EthereumArtifact {
  return { contractName, file: `${contractName}.json`, abi: functions.map(signature => `function ${signature}`), deployedBytecode }
}

/** Code whose dispatcher names functions, as no artifact's bytecode does. */
function dispatcher(...functions: string[]): string {
  return `0x6080${functions.map(signature => `8063${ethers.id(signature).slice(2, 10)}14`).join("")}`
}

describe("EthereumArtifactIndex", () => {
  let ethereumPath: string
  beforeEach(() => {
    ethereumPath = Fs.mkdtempSync(Path.join(Os.tmpdir(), "explorer-artifacts-"))
  })
  afterEach(() => Fs.rmSync(ethereumPath, { recursive: true, force: true }))

  it("indexes artifacts by contract name, skipping debug files and preferring non-test copies", () => {
    const file = writeArtifact(ethereumPath, "outpost", "Pool", "0x01")
    writeArtifact(ethereumPath, "test", "Pool", "0x02")
    Fs.writeFileSync(file.replace(".json", EthereumArtifactIndex.DebugSuffix), "{}")
    const index = EthereumArtifactIndex.load(ethereumPath)
    expect(index.size).toBe(1)
    expect(index.has("Pool")).toBe(true)
    expect(index.get("Pool")).toMatchObject({ contractName: "Pool", file, deployedBytecode: "0x01" })
    expect(index.get("Pool")).toBe(index.get("Pool"))
    expect(index.get("Missing")).toBeUndefined()
  })

  it("lists every compiled version of a contract, newest first, leaving test contracts and other names out", () => {
    writeArtifact(ethereumPath, "liqEth/v1", "Vault", "0x01")
    writeArtifact(ethereumPath, "liqEth/v2", "VaultV2", "0x02")
    writeArtifact(ethereumPath, "liqEth", "VaultV3", "0x03")
    writeArtifact(ethereumPath, "test", "VaultV9", "0x09")
    writeArtifact(ethereumPath, "liqEth", "IVault", "0x04")
    const index = EthereumArtifactIndex.load(ethereumPath)
    expect(index.versions("VaultV2").map(({ contractName }) => contractName)).toEqual(["VaultV3", "VaultV2", "Vault"])
    expect(index.versions("Vault").map(({ contractName }) => contractName)).toEqual(["VaultV3", "VaultV2", "Vault"])
    expect(index.versions("IVault").map(({ contractName }) => contractName)).toEqual(["IVault"])
    expect(index.versions("Missing")).toEqual([])
  })

  it("is empty for a checkout that was never compiled", () => {
    expect(EthereumArtifactIndex.load(ethereumPath).size).toBe(0)
  })

  it("splits contract names into a base name and an upgrade version", () => {
    expect(EthereumArtifactIndex.baseName("LiqEthTokenV4")).toBe("LiqEthToken")
    expect(EthereumArtifactIndex.version("LiqEthTokenV4")).toBe(4)
    expect(EthereumArtifactIndex.baseName("OPPInbound")).toBe("OPPInbound")
    expect(EthereumArtifactIndex.version("OPPInbound")).toBe(0)
    expect(EthereumArtifactIndex.nameOf("/a/Pool.sol/Pool.json")).toBe("Pool")
    expect(EthereumArtifactIndex.preference(`/a${EthereumArtifactIndex.TestSegment}Pool.json`)).toBeGreaterThan(
      EthereumArtifactIndex.preference("/a/outpost/Pool.json")
    )
  })

  it("scores code by the share of equal bytes at equal length", () => {
    expect(EthereumArtifactIndex.similarity("0x0102", "0x0102")).toBe(1)
    expect(EthereumArtifactIndex.similarity("0x0102", "0x0103")).toBe(0.5)
    expect(EthereumArtifactIndex.similarity("0x0102", "0x010203")).toBe(0)
    expect(EthereumArtifactIndex.similarity("0x", "0x")).toBe(0)
  })

  describe("readStorageLayout", () => {
    const layout = { storage: [{ label: "owner", slot: "0", offset: 0, type: "t_address" }], types: {} }

    /** Write `KeyBondManagerV4`'s artifact, its debug file and a build info holding `storageLayout`. */
    function writeCompiled(storageLayout?: object): string {
      const directory = Path.join(ethereumPath, "artifacts", "contracts", "liqEth", "KeyBondManager.sol"),
        buildInfo = Path.join(ethereumPath, "artifacts", "build-info", "abc.json"),
        file = Path.join(directory, "KeyBondManagerV4.json")
      Fs.mkdirSync(directory, { recursive: true })
      Fs.mkdirSync(Path.dirname(buildInfo), { recursive: true })
      Fs.writeFileSync(
        file,
        JSON.stringify({ contractName: "KeyBondManagerV4", sourceName: "contracts/liqEth/KeyBondManager.sol", abi: [], deployedBytecode: "0x" })
      )
      Fs.writeFileSync(
        Path.join(directory, `KeyBondManagerV4${EthereumArtifactIndex.DebugSuffix}`),
        JSON.stringify({ _format: "hh-sol-dbg-1", buildInfo: "../../../build-info/abc.json" })
      )
      Fs.writeFileSync(
        buildInfo,
        JSON.stringify({ output: { contracts: { "contracts/liqEth/KeyBondManager.sol": { KeyBondManagerV4: { storageLayout } } } } })
      )
      return file
    }

    it("reads a contract's storage layout from the build info its debug file names", () => {
      expect(EthereumArtifactIndex.readStorageLayout(writeCompiled(layout))).toEqual(layout)
    })

    it("refuses a build info without the contract's layout, naming the file", () => {
      expect(() => EthereumArtifactIndex.readStorageLayout(writeCompiled())).toThrow(/no storage layout for KeyBondManagerV4 in .*abc\.json/)
    })

    it("fails when the debug file is missing", () => {
      const file = writeCompiled(layout)
      Fs.rmSync(file.replace(".json", EthereumArtifactIndex.DebugSuffix))
      expect(() => EthereumArtifactIndex.readStorageLayout(file)).toThrow(/ENOENT/)
    })
  })

  it("chooses the artifact whose code matches, else the highest version", () => {
    const v3 = artifact("TokenV3", `0x${"aa".repeat(20)}`),
      v4 = artifact("TokenV4", `0x${"bb".repeat(20)}`),
      nearlyV3 = `0x${"aa".repeat(19)}cc`
    expect(EthereumArtifactIndex.choose([v3, v4], nearlyV3)).toBe(v3)
    expect(EthereumArtifactIndex.choose([v3, v4])).toBe(v4)
    expect(EthereumArtifactIndex.choose([v3, v4], `0x${"dd".repeat(20)}`)).toBe(v4)
  })

  it("lists the selectors of an artifact's functions, without those no call can encode", () => {
    const unencodable = { type: "function", name: "check", inputs: [{ name: "pool", type: "IPool" }] },
      pool = { ...artifact("Pool", "0x01"), abi: ["function owner() view returns (address)", "event Minted()", unencodable] },
      printed = jest.spyOn(console, "log").mockImplementation()
    expect(EthereumArtifactIndex.functionSelectors(pool as EthereumArtifact)).toEqual(["8da5cb5b"])
    // ethers prints each fragment it cannot read.
    expect(printed).not.toHaveBeenCalled()
    printed.mockRestore()
  })

  it("chooses by functions when the code is no artifact's bytecode: the version whose functions are nearest the code's", () => {
    const v1 = artifact("Token", "0x01", [OwnerFunction, MintFunction]),
      v2 = artifact("TokenV2", "0x02", [OwnerFunction, MintFunction, BurnFunction]),
      v3 = artifact("TokenV3", "0x03", [OwnerFunction, BurnFunction]),
      choose = (code: string) => EthereumArtifactIndex.choose([v1, v2, v3], code)
    expect(choose(dispatcher(OwnerFunction, MintFunction))).toBe(v1)
    expect(choose(dispatcher(OwnerFunction, MintFunction, BurnFunction))).toBe(v2)
    expect(choose(dispatcher(OwnerFunction, BurnFunction).toUpperCase())).toBe(v3)
    expect(choose(dispatcher("absent()"))).toBe(v3)
  })

  it("chooses by bytecode before functions, and the newest of versions with the same functions", () => {
    const functions = [OwnerFunction, MintFunction],
      code = dispatcher(...functions),
      v1 = artifact("Token", code, functions),
      v2 = artifact("TokenV2", "0x02", functions)
    expect(EthereumArtifactIndex.choose([v1, v2], code)).toBe(v1)
    expect(EthereumArtifactIndex.choose([v1, v2], `${code}00`)).toBe(v2)
  })

  it("chooses another version its code is, the named one of two as close, and the named one when it is neither", () => {
    const functions = [OwnerFunction, MintFunction],
      named = artifact("Token", dispatcher(OwnerFunction), [OwnerFunction]),
      v2 = artifact("TokenV2", dispatcher(...functions), functions),
      twin = artifact("TokenV3", named.deployedBytecode, [OwnerFunction]),
      versions = [twin, v2, named]
    expect(EthereumArtifactIndex.choose([named], v2.deployedBytecode, versions)).toBe(v2)
    expect(EthereumArtifactIndex.choose([named], `${v2.deployedBytecode}00`, versions)).toBe(v2)
    expect(EthereumArtifactIndex.choose([named], named.deployedBytecode, versions)).toBe(named)
    expect(EthereumArtifactIndex.choose([named], dispatcher("absent()"), versions)).toBe(named)
    expect(EthereumArtifactIndex.choose([named], undefined, versions)).toBe(named)
    expect(EthereumArtifactIndex.choose([], v2.deployedBytecode, versions)).toBe(v2)
    expect(EthereumArtifactIndex.choose([], dispatcher("absent()"), versions)).toBeUndefined()
  })

  it("chooses nothing for an address without code, or without candidates", () => {
    const named = artifact("Token", "0x60")
    expect(EthereumArtifactIndex.choose([named], EthereumArtifactIndex.NoCode, [named])).toBeUndefined()
    expect(EthereumArtifactIndex.choose([], "0x60")).toBeUndefined()
    expect(EthereumArtifactIndex.choose([])).toBeUndefined()
  })
})
