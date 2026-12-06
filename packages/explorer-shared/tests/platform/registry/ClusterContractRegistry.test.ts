import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import { toURL } from "@wireio/cluster-tool"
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

describe("ClusterContractRegistry", () => {
  const operator = createEthereumLink()
  let fixture: RegistryFixture, registry: ClusterContractRegistry
  beforeEach(async () => {
    fixture = await createRegistryFixture()
    stubEthereumNode()
    stubWireNode([createLink(1, "batchop.a", operator.pubKey)])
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
    expect(registry.endpoint(ChainKind.EVM)).toBe(toURL(bind.anvil.port, "127.0.0.1"))
    expect(registry.endpoint(ChainKind.SVM)).toBe(toURL(bind.solana.ports.http, "127.0.0.1"))
    expect(registry.endpoint(ChainKind.WIRE)).toBe(toURL(bind.nodeop.ports.producers[0].http, "127.0.0.1"))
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
