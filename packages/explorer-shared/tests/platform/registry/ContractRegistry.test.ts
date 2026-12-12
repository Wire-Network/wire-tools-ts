import { ContractInterface, ContractRegistry, InterfaceResolver, type RegisteredContract } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ethers } from "ethers"

import { FixedRegistry } from "./registryFixtures.js"

const Proxy = ethers.getAddress("0x5fbdb2315678afecb367f032d93f642f64180aa3"),
  Implementation = ethers.getAddress("0xe7f1725e7734ce288f8367e1bb143e90bb3f0512"),
  Wallet = ethers.getAddress("0x70997970c51812dc3a010c7d01b50e0d17dc79c8"),
  Abi = ["function owner() view returns (address)"],
  Endpoint = FixedRegistry.Endpoint

const Pool: RegisteredContract = { chain: ChainKind.EVM, label: "Pool", address: Proxy, aliases: ["PoolV2"] },
  Account: RegisteredContract = { chain: ChainKind.WIRE, label: "sysio.msgch", address: "sysio.msgch", aliases: ["msgch"] }

describe("ContractRegistry", () => {
  const registry = new FixedRegistry([Pool, Account], [ChainKind.EVM])

  it("finds a contract by address in any case, then by label or alias", () => {
    expect(registry.find(Proxy.toLowerCase())).toEqual([Pool])
    expect(registry.find("pool")).toEqual([Pool])
    expect(registry.find("POOLV2")).toEqual([Pool])
    expect(registry.find("msgch")).toEqual([Account])
    expect(registry.find("absent")).toEqual([])
  })

  it("finds a contract by its Ethereum address in any spelling ethers accepts", () => {
    expect(registry.find(Proxy.slice(2))).toEqual([Pool])
    expect(registry.find(Proxy.slice(2).toUpperCase())).toEqual([Pool])
    expect(registry.find(ethers.getIcapAddress(Proxy))).toEqual([Pool])
    expect(registry.find(Wallet.slice(2))).toEqual([])
  })

  it("lists one chain's contracts", () => {
    expect(registry.ofChain(ChainKind.EVM)).toEqual([Pool])
    expect(registry.ofChain(ChainKind.SVM)).toEqual([])
  })

  it("gives an answering chain's endpoint and refuses a silent chain's by its node's name", () => {
    expect(registry.assertEndpoint(ChainKind.EVM)).toBe(Endpoint)
    expect(() => registry.assertEndpoint(ChainKind.WIRE)).toThrow("the test WIRE node does not answer")
  })

  describe("register", () => {
    it("labels and binds each contract, binds a proxy's implementation, and lets a contract's name win over a label", () => {
      const poolInterface = ContractInterface.createEVM({ contractName: "PoolV2", abi: Abi }, "test", "Pool"),
        resolver = ContractRegistry.register(new InterfaceResolver(), {
          contracts: [{ contract: { ...Pool, implementation: Implementation }, contractInterface: poolInterface }],
          labels: [
            { chain: ChainKind.EVM, address: Implementation, label: "Pool:implementation" },
            { chain: ChainKind.EVM, address: Proxy, label: "not the pool" },
            { chain: ChainKind.EVM, address: Wallet, label: "deployer" }
          ]
        })
      expect(resolver.forAddress(ChainKind.EVM, Proxy)).toBe(poolInterface)
      expect(resolver.forAddress(ChainKind.EVM, Implementation)).toBe(poolInterface)
      expect(resolver.addressBook.label(ChainKind.EVM, Proxy)).toBe("Pool")
      expect(resolver.addressBook.label(ChainKind.EVM, Implementation)).toBe("Pool:implementation")
      expect(resolver.addressBook.label(ChainKind.EVM, Wallet)).toBe("deployer")
    })

    it("adds every contract's other versions unbound, once each, after the bound interfaces, so a call from before an upgrade decodes", () => {
      const poolInterface = ContractInterface.createEVM({ contractName: "PoolV2", abi: Abi }, "test", "Pool"),
        earlier = ContractInterface.createEVM(
          { contractName: "PoolV1", abi: ["function owner() view returns (address)", "function legacy(bytes key)"] },
          "PoolV1.json",
          "PoolV1"
        ),
        duplicate = ContractInterface.createEVM({ contractName: "PoolV1", abi: Abi }, "PoolV1.json", "PoolV1"),
        resolver = ContractRegistry.register(new InterfaceResolver(), {
          contracts: [
            { contract: Pool, contractInterface: poolInterface, versionInterfaces: [earlier] },
            { contract: { ...Pool, address: Wallet }, versionInterfaces: [duplicate] }
          ],
          labels: []
        }),
        search = resolver.ofChain(ChainKind.EVM, Proxy)
      expect(search).toEqual([poolInterface, earlier])
      expect(resolver.forAddress(ChainKind.EVM, Proxy)).toBe(poolInterface)
      expect(search.find(candidate => candidate.abi.getFunction("legacy") != null)).toBe(earlier)
    })

    it("labels a contract with no interface without binding it", () => {
      const resolver = ContractRegistry.register(new InterfaceResolver(), {
        contracts: [{ contract: { ...Pool, label: "Token" } }],
        labels: []
      })
      expect(resolver.forAddress(ChainKind.EVM, Proxy)).toBeUndefined()
      expect(resolver.addressBook.label(ChainKind.EVM, Proxy)).toBe("Token")
    })
  })
})
