import Fs from "node:fs"
import Http from "node:http"
import Os from "node:os"
import Path from "node:path"

import { BindConfigProvider, Localhost, toURL } from "@wireio/cluster-tool"
import { ClusterContractRegistry } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"

import {
  createEthereumLink,
  createLink,
  createRegistryFixture,
  PoolAddress,
  PoolImplementation,
  stubEthereumNode,
  stubWireNode,
  type RegistryFixture
} from "./registryFixtures.js"

/** Declare which chains' nodes answer the registry's probe. */
function stubAnsweringNodes(chains: readonly ChainKind[]): jest.SpyInstance {
  return jest.spyOn(ClusterContractRegistry, "probeNodes").mockResolvedValue(new Set(chains))
}

describe("ClusterContractRegistry", () => {
  const operator = createEthereumLink()
  let fixture: RegistryFixture, registry: ClusterContractRegistry
  beforeEach(async () => {
    fixture = await createRegistryFixture()
    stubEthereumNode()
    stubWireNode([createLink(1, "batchop.a", operator.pubKey)])
    stubAnsweringNodes(ClusterContractRegistry.Chains)
    registry = await ClusterContractRegistry.createFromConfig(fixture.config)
  })
  afterEach(() => {
    jest.restoreAllMocks()
    fixture.cleanup()
  })

  it("lists Ethereum, then Solana, then WIRE contracts", () => {
    const chains = registry.contracts.map(({ chain }) => chain)
    expect(chains.indexOf(ChainKind.SVM)).toBeGreaterThan(chains.lastIndexOf(ChainKind.EVM))
    expect(chains.indexOf(ChainKind.WIRE)).toBeGreaterThan(chains.lastIndexOf(ChainKind.SVM))
    expect(registry.ofChain(ChainKind.SVM)).toHaveLength(1)
  })

  it("derives each chain's endpoint from the cluster's bind configuration", () => {
    const { bind } = fixture.config
    expect(registry.assertEndpoint(ChainKind.EVM)).toBe(toURL(bind.anvil.port, Localhost))
    expect(registry.assertEndpoint(ChainKind.SVM)).toBe(toURL(bind.solana.ports.http, Localhost))
    expect(registry.assertEndpoint(ChainKind.WIRE)).toBe(toURL(bind.nodeop.ports.producers[0].http, Localhost))
  })

  it("refuses a cluster none of whose nodes answers, before reading anything", async () => {
    jest.restoreAllMocks()
    const { getStorage } = stubEthereumNode(),
      links = stubWireNode()
    stubAnsweringNodes([])
    const { clusterPath, bind } = fixture.config
    await expect(ClusterContractRegistry.createFromConfig(fixture.config)).rejects.toThrow(
      `cluster ${clusterPath} is not running: no node answers (` +
        `EVM ${Localhost}:${bind.anvil.port}, ` +
        `SVM ${Localhost}:${bind.solana.ports.http}, ` +
        `WIRE ${Localhost}:${bind.nodeop.ports.producers[0].http})`
    )
    expect(getStorage).not.toHaveBeenCalled()
    expect(links).not.toHaveBeenCalled()
  })

  it("reads nothing from a node that does not answer, and refuses to read its chain", async () => {
    jest.restoreAllMocks()
    const { getStorage, getCode } = stubEthereumNode(),
      links = stubWireNode([createLink(1, "batchop.a", operator.pubKey)])
    stubAnsweringNodes([ChainKind.SVM])
    const partial = await ClusterContractRegistry.createFromConfig(fixture.config),
      pool = partial.find("Pool")[0]
    expect(getStorage).not.toHaveBeenCalled()
    expect(getCode).not.toHaveBeenCalled()
    expect(links).not.toHaveBeenCalled()
    expect(pool).toMatchObject({ interfaceName: "PoolV2" })
    expect(pool.implementation).toBeUndefined()
    expect(partial.interfaces.addressBook.label(ChainKind.EVM, operator.address)).toBeUndefined()
    expect(partial.assertEndpoint(ChainKind.SVM)).toBe(toURL(fixture.config.bind.solana.ports.http, Localhost))
    expect(() => partial.assertEndpoint(ChainKind.EVM)).toThrow(
      `the cluster's EVM node (${Localhost}:${fixture.config.bind.anvil.port}) does not answer`
    )
    expect(() => partial.assertEndpoint(ChainKind.WIRE)).toThrow("the cluster's WIRE node")
  })

  it("describes a chain's node by its chain and host, without an external node's access key", () => {
    expect(ClusterContractRegistry.describeNode(ChainKind.SVM, "https://user:pass@validator.example/v2/secret")).toBe(
      "the cluster's SVM node (validator.example)"
    )
  })

  it("labels contracts and other well-known addresses, and binds their interfaces", () => {
    const { addressBook } = registry.interfaces
    expect(addressBook.label(ChainKind.EVM, PoolAddress.toLowerCase())).toBe("Pool")
    expect(addressBook.label(ChainKind.SVM, fixture.mint)).toBe("mint:LIQSOL")
    expect(registry.interfaces.forAddress(ChainKind.EVM, PoolAddress)?.name).toBe("Pool")
    expect(registry.interfaces.forAddress(ChainKind.SVM, fixture.programId)?.chain).toBe(ChainKind.SVM)
  })

  it("labels a proxy's implementation and decodes it with the proxy's interface", () => {
    const { addressBook } = registry.interfaces
    expect(addressBook.label(ChainKind.EVM, PoolImplementation)).toBe("Pool:implementation")
    expect(registry.interfaces.forAddress(ChainKind.EVM, PoolImplementation)).toBe(
      registry.interfaces.forAddress(ChainKind.EVM, PoolAddress)
    )
  })

  it("labels linked wallets with their WIRE accounts", () => {
    expect(registry.interfaces.addressBook.label(ChainKind.EVM, operator.address)).toBe("batchop.a")
  })

  it("finds contracts by address, label or alias, without case", () => {
    expect(registry.find(PoolAddress.toLowerCase()).map(({ label }) => label)).toEqual(["Pool"])
    expect(registry.find("pool").map(({ address }) => address)).toEqual([PoolAddress])
    expect(registry.find("POOLV2").map(({ address }) => address)).toEqual([PoolAddress])
    expect(registry.find("msgch").map(({ address }) => address)).toEqual(["sysio.msgch"])
    expect(registry.find("nothing")).toEqual([])
  })

  it("reads a cluster directory's configuration, and rejects a directory without one", async () => {
    const empty = Fs.mkdtempSync(Path.join(Os.tmpdir(), "explorer-empty-"))
    try {
      await expect(ClusterContractRegistry.create(empty)).rejects.toThrow()
    } finally {
      Fs.rmSync(empty, { recursive: true, force: true })
    }
  })
})

describe("ClusterContractRegistry.probeNodes", () => {
  let server: Http.Server
  afterEach(async () => {
    await new Promise<void>(resolve => (server == null ? resolve() : server.close(() => resolve())))
    server = undefined
  })

  it("finds the chains whose node answers HTTP, and not one whose port nothing listens on", async () => {
    const answering = await BindConfigProvider.findAvailable(BindConfigProvider.DefaultAnvil),
      silent = await BindConfigProvider.findAvailable(BindConfigProvider.DefaultSolanaRpc)
    server = Http.createServer((_request, response) => response.writeHead(405).end())
    await new Promise<void>(resolve => server.listen(answering, Localhost, resolve))
    const answered = await ClusterContractRegistry.probeNodes(
      new Map([
        [ChainKind.EVM, toURL(answering, Localhost)],
        [ChainKind.SVM, toURL(silent, Localhost)],
        [ChainKind.WIRE, toURL(answering, Localhost)]
      ])
    )
    expect([...answered]).toEqual([ChainKind.EVM, ChainKind.WIRE])
  })
})
