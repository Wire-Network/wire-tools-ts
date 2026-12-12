import Fs from "node:fs"
import Path from "node:path"

import { DefaultConcurrency, NetworkContractRegistry, type NetworkProfile } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { NestedError } from "@wireio/shared"
import { ethers } from "ethers"
import { identity, range } from "lodash"

import { InFlightCounter } from "../../utils/InFlightCounter.js"
import {
  createRegistryFixture,
  LatestBlock,
  PoolAddress,
  PoolFirstImplementation,
  PoolImplementation,
  PoolUpgradeBlock,
  PoolV1Code,
  PoolV2Code,
  stubEthereumNode,
  TokenAddress,
  writeArtifact,
  type RegistryFixture
} from "./registryFixtures.js"

const ChainId = 560_048,
  KeyedRpc = "https://ethereum-hoodi.blockpi.network/v1/rpc/0123456789abcdef",
  Wallet = ethers.getAddress("0x70997970c51812dc3a010c7d01b50e0d17dc79c8")

/** Stub `fetch` so the node answers `eth_chainId` with `chainId`. */
function stubChainId(chainId: number): jest.SpyInstance {
  return jest
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: ethers.toQuantity(chainId) })))
}

describe("NetworkContractRegistry", () => {
  let fixture: RegistryFixture, network: NetworkProfile.Named

  beforeEach(async () => {
    fixture = await createRegistryFixture()
    const addressBook = Path.join(fixture.config.clusterPath, "liqeth-addrs-hoodi-test.json")
    Fs.writeFileSync(addressBook, JSON.stringify({ Pool: PoolAddress, PoolV2: PoolAddress, Token: TokenAddress }))
    network = {
      name: "hoodi-test",
      profile: {
        ethereum: {
          chainId: ChainId,
          rpc: { env: "WEX_TEST_RPC" },
          beacon: [],
          addressBook,
          deployBlock: 1,
          artifactsPath: fixture.config.ethereumPath,
          labels: { [Wallet]: "deployer", [PoolAddress]: "not the pool" }
        }
      }
    }
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fixture.cleanup()
  })

  it("reads the address book's contracts, matched to artifacts by code, with the profile's wallet names", async () => {
    stubChainId(ChainId)
    stubEthereumNode()
    const registry = await NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc }),
      pool = registry.find("Pool")[0],
      { addressBook } = registry.interfaces
    expect(registry.network).toBe(network)
    expect(registry.block).toBe(LatestBlock - NetworkContractRegistry.PinDepth)
    expect(registry.contracts).toHaveLength(2)
    expect(pool).toMatchObject({ label: "Pool", aliases: ["PoolV2"], interfaceName: "PoolV2", implementation: PoolImplementation })
    expect(registry.interfaces.forAddress(ChainKind.EVM, PoolImplementation)).toBeDefined()
    expect(addressBook.label(ChainKind.EVM, Wallet)).toBe("deployer")
    expect(addressBook.label(ChainKind.EVM, PoolAddress)).toBe("Pool")
    expect(registry.assertEndpoint(ChainKind.EVM)).toBe(KeyedRpc)
  })

  it("is on Ethereum", async () => {
    stubChainId(ChainId)
    stubEthereumNode()
    expect(NetworkContractRegistry.Chain).toBe(ChainKind.EVM)
    expect((await NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc })).ofChain(ChainKind.EVM)).toHaveLength(2)
  })

  it("names the addresses of a contract by name, alias or address, and an address the book does not record as itself", async () => {
    stubChainId(ChainId)
    stubEthereumNode()
    const registry = await NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc })
    expect(registry.assertAddresses("Pool")).toEqual([PoolAddress])
    expect(registry.assertAddresses("poolv2")).toEqual([PoolAddress])
    expect(registry.assertAddresses(TokenAddress.toLowerCase())).toEqual([TokenAddress])
    expect(registry.assertAddresses(Wallet)).toEqual([Wallet])
  })

  it("names the addresses of an address in any spelling ethers accepts, checksummed", async () => {
    stubChainId(ChainId)
    stubEthereumNode()
    const registry = await NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc })
    expect(registry.assertAddresses(TokenAddress.slice(2))).toEqual([TokenAddress])
    expect(registry.assertAddresses(ethers.getIcapAddress(TokenAddress))).toEqual([TokenAddress])
    expect(registry.assertAddresses(Wallet.slice(2).toLowerCase())).toEqual([Wallet])
    expect(registry.assertAddresses(ethers.getIcapAddress(Wallet))).toEqual([Wallet])
    expect(registry.assertInterface(PoolAddress.slice(2))).toBe(registry.interfaces.forAddress(ChainKind.EVM, PoolAddress))
  })

  it("refuses a query that is neither a contract nor an address, listing the contracts", async () => {
    stubChainId(ChainId)
    stubEthereumNode()
    const registry = await NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc })
    expect(() => registry.assertAddresses("Nope")).toThrow('network "hoodi-test" has no contract named "Nope" (contracts: Pool, Token)')
  })

  it("names a contract's label the interface its code was matched to, before an artifact of that name", async () => {
    stubChainId(ChainId)
    stubEthereumNode()
    const registry = await NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc }),
      contract = registry.assertInterface("pool")
    expect(contract).toBe(registry.interfaces.forAddress(ChainKind.EVM, PoolAddress))
    expect(contract.source).toMatch(/PoolV2\.json$/)
  })

  it("names a compiled artifact by contract name, before a contract the address book also calls by it", async () => {
    stubChainId(ChainId)
    stubEthereumNode()
    const registry = await NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc }),
      aliased = registry.assertInterface("PoolV2"),
      artifact = registry.assertInterface("PoolV1")
    expect(aliased).not.toBe(registry.interfaces.forAddress(ChainKind.EVM, PoolAddress))
    expect(aliased).toMatchObject({ chain: ChainKind.EVM, name: "PoolV2", address: undefined })
    expect(aliased.source).toMatch(/PoolV2\.json$/)
    expect(artifact).toMatchObject({ chain: ChainKind.EVM, name: "PoolV1", address: undefined })
    expect(artifact.source).toMatch(/PoolV1\.json$/)
    expect(artifact.abi.getFunction("owner")).not.toBeNull()
    expect(registry.assertInterface("Lib").name).toBe("Lib")
  })

  it("names the artifact of another name however it is cased, never the deployed version it differs from", async () => {
    stubChainId(ChainId)
    stubEthereumNode()
    writeArtifact(fixture.config.ethereumPath, "outpost", "PoolV2", PoolV1Code)
    writeArtifact(fixture.config.ethereumPath, "outpost", "PoolV3", PoolV2Code)
    const registry = await NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc }),
      deployed = registry.interfaces.forAddress(ChainKind.EVM, PoolAddress)
    expect(registry.find("Pool")[0]).toMatchObject({ aliases: ["PoolV2"], interfaceName: "PoolV3" })
    ;["PoolV2", "poolv2", "POOLV2"].forEach(spelling => {
      const named = registry.assertInterface(spelling)
      expect(named).not.toBe(deployed)
      expect(named).toMatchObject({ name: "PoolV2", address: undefined })
      expect(named.source).toMatch(/PoolV2\.json$/)
    })
    expect(registry.assertInterface("pool")).toBe(deployed)
  })

  it("names a contract's other name with no artifact of its own the interface its code was matched to", async () => {
    stubChainId(ChainId)
    stubEthereumNode()
    Fs.writeFileSync(network.profile.ethereum.addressBook, JSON.stringify({ Pool: PoolAddress, PoolProxy: PoolAddress }))
    const registry = await NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc })
    expect(registry.assertInterface("PoolProxy")).toBe(registry.interfaces.forAddress(ChainKind.EVM, PoolAddress))
    expect(registry.assertInterface(PoolAddress)).toBe(registry.interfaces.forAddress(ChainKind.EVM, PoolAddress))
  })

  it("refuses a name with neither a decoded contract nor a compiled artifact", async () => {
    stubChainId(ChainId)
    stubEthereumNode()
    const registry = await NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc })
    expect(() => registry.assertInterface("Token")).toThrow(
      `network "hoodi-test" has no contract or compiled artifact named "Token" (contracts: Pool, Token; artifacts in ${fixture.config.ethereumPath})`
    )
  })

  it("matches its contracts to the code they ran at a block", async () => {
    stubChainId(ChainId)
    stubEthereumNode()
    const registry = await NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc }, PoolUpgradeBlock - 1),
      { interfaces } = registry
    expect(registry.block).toBe(PoolUpgradeBlock - 1)
    expect(registry.find("Pool")[0]).toMatchObject({ interfaceName: "Pool", implementation: PoolFirstImplementation })
    expect(interfaces.forAddress(ChainKind.EVM, PoolFirstImplementation)).toBeDefined()
    expect(interfaces.forAddress(ChainKind.EVM, PoolImplementation)).toBeUndefined()
  })

  it("is as of one block, a few below the latest, when none is named: an upgrade after it is not seen", async () => {
    stubChainId(ChainId)
    const { getBlockNumber, getStorage, getCode } = stubEthereumNode()
    getBlockNumber.mockResolvedValueOnce(PoolUpgradeBlock + NetworkContractRegistry.PinDepth - 1).mockResolvedValue(LatestBlock)
    const registry = await NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc })
    expect(registry.block).toBe(PoolUpgradeBlock - 1)
    expect(registry.find("Pool")[0]).toMatchObject({ interfaceName: "Pool", implementation: PoolFirstImplementation })
    expect(getBlockNumber).toHaveBeenCalledTimes(1)
    expect(new Set(getStorage.mock.calls.map(([, , block]) => block))).toEqual(new Set([registry.block]))
    expect(new Set(getCode.mock.calls.map(([, block]) => block))).toEqual(new Set([registry.block]))
  })

  it.each([0, 2, NetworkContractRegistry.PinDepth])("is as of the first block when the latest is %i", async latest => {
    stubChainId(ChainId)
    const { getBlockNumber, getStorage } = stubEthereumNode()
    getBlockNumber.mockResolvedValue(latest)
    const registry = await NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc })
    expect(registry.block).toBe(NetworkContractRegistry.GenesisBlock)
    expect(new Set(getStorage.mock.calls.map(([, , block]) => block))).toEqual(new Set([NetworkContractRegistry.GenesisBlock]))
  })

  it.each([
    [undefined, DefaultConcurrency],
    [1, 1],
    [3, 3]
  ])("reads the address book's contracts, at most %s at once", async (concurrency, peak) => {
    const counter = new InFlightCounter(),
      { getStorage, getCode } = stubEthereumNode()
    stubChainId(ChainId)
    getStorage.mockImplementation(counter.count(getStorage.getMockImplementation()))
    getCode.mockImplementation(counter.count(getCode.getMockImplementation()))
    Fs.writeFileSync(
      network.profile.ethereum.addressBook,
      JSON.stringify(Object.fromEntries(range(8).map(index => [`Contract${index}`, ethers.toBeHex(index + 1, 20)])))
    )
    const registry = await NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc }, undefined, concurrency)
    expect(registry.contracts).toHaveLength(8)
    expect(counter.peak).toBe(peak)
  })

  it("is as of the first block when it is named", async () => {
    stubChainId(ChainId)
    const { getBlockNumber } = stubEthereumNode()
    expect((await NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc }, 0)).block).toBe(0)
    expect(getBlockNumber).not.toHaveBeenCalled()
  })

  it.each([-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("refuses block %d before dialling anything", async block => {
    const fetchSpy = jest.spyOn(globalThis, "fetch")
    await expect(NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc }, block)).rejects.toThrow(
      `a block must be a whole number of at least 0, got ${block}`
    )
    expect(NetworkContractRegistry.isBlock(block)).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("takes a whole number from the first block up as a block", () => {
    expect([0, 1, Number.MAX_SAFE_INTEGER].every(NetworkContractRegistry.isBlock)).toBe(true)
  })

  it("names its node by the profile and the endpoint's variable, never the URL", async () => {
    stubChainId(ChainId)
    stubEthereumNode()
    const registry = await NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc })
    expect(registry.describeNode(ChainKind.EVM)).toBe(`network "hoodi-test"'s EVM node ($WEX_TEST_RPC)`)
    expect(() => registry.assertEndpoint(ChainKind.SVM)).toThrow(`network "hoodi-test"'s SVM node ($WEX_TEST_RPC) does not answer`)
  })

  it("names a written URL's host only", () => {
    const written = { ...network, profile: { ethereum: { ...network.profile.ethereum, rpc: { url: KeyedRpc } } } }
    expect(NetworkContractRegistry.describeEthereumNode(written)).toBe(`network "hoodi-test"'s EVM node (ethereum-hoodi.blockpi.network)`)
  })

  it("refuses a node that reports another chain", async () => {
    stubChainId(1)
    await expect(NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc })).rejects.toThrow(
      `network "hoodi-test"'s EVM node ($WEX_TEST_RPC) reports chain id 1, but the profile names ${ChainId}`
    )
  })

  it("refuses a node that does not answer, keeping the reason as the cause", async () => {
    jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("connect ECONNREFUSED"))
    await expect(NetworkContractRegistry.create(network, { WEX_TEST_RPC: KeyedRpc })).rejects.toMatchObject({
      message: expect.stringContaining(`network "hoodi-test"'s EVM node ($WEX_TEST_RPC) does not answer`),
      cause: expect.objectContaining({ message: "connect ECONNREFUSED" })
    })
  })

  it("refuses an unset RPC variable before dialling anything", async () => {
    const fetchSpy = jest.spyOn(globalThis, "fetch")
    await expect(NetworkContractRegistry.create(network, {})).rejects.toThrow("the endpoint $WEX_TEST_RPC is not set")
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("refuses an address book it cannot read", async () => {
    stubChainId(ChainId)
    const missing = { ...network, profile: { ethereum: { ...network.profile.ethereum, addressBook: "/absent/book.json" } } }
    await expect(NetworkContractRegistry.create(missing, { WEX_TEST_RPC: KeyedRpc })).rejects.toThrow(
      `network profile "hoodi-test": address book /absent/book.json is not readable`
    )
  })

  describe("readChainId", () => {
    it("reads the node's chain id", async () => {
      stubChainId(ChainId)
      await expect(NetworkContractRegistry.readChainId(KeyedRpc)).resolves.toBe(ChainId)
    })

    it("asks again after a transient HTTP failure", async () => {
      const fetchSpy = stubChainId(ChainId)
        .mockResolvedValueOnce(new Response("", { status: 504, statusText: "Gateway Timeout" }))
        .mockResolvedValueOnce(new Response("", { status: 429, statusText: "Too Many Requests" }))
      await expect(NetworkContractRegistry.readChainId(KeyedRpc, { transientDelayMs: 0 })).resolves.toBe(ChainId)
      expect(fetchSpy).toHaveBeenCalledTimes(3)
    })

    it("fails after its tries, and at once when the node cannot be reached", async () => {
      const fetchSpy = jest.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("", { status: 504, statusText: "Gateway Timeout" })),
        retries = { transientAttempts: 2, transientDelayMs: 0 }
      await expect(NetworkContractRegistry.readChainId(KeyedRpc, retries)).rejects.toThrow("HTTP 504 Gateway Timeout")
      expect(fetchSpy).toHaveBeenCalledTimes(2)
      fetchSpy.mockRejectedValue(new TypeError("fetch failed"))
      await expect(NetworkContractRegistry.readChainId(KeyedRpc, retries)).rejects.toThrow("fetch failed")
      expect(fetchSpy).toHaveBeenCalledTimes(3)
    })

    it("refuses a URL holding a password without showing it, in its message or its causes", async () => {
      const endpoint = "https://someone:secret@node.example/v1",
        failure = (await NetworkContractRegistry.assertChainId(endpoint, ChainId, "the node").catch(identity<unknown>)) as NestedError
      expect(failure.message).toContain("the node does not answer")
      expect(failure.stack).toContain("node.example: its URL holds a user or a password")
      expect(failure.stack).not.toContain("secret")
    })

    it("fails on an HTTP error and on a JSON-RPC error", async () => {
      jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("", { status: 403, statusText: "Forbidden" }))
      await expect(NetworkContractRegistry.readChainId(KeyedRpc)).rejects.toThrow("HTTP 403 Forbidden")
      jest
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "rate limited" } })))
      await expect(NetworkContractRegistry.readChainId(KeyedRpc)).rejects.toThrow("rate limited")
    })
  })
})
