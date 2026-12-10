import { ContractInterface, ContractRegistry, InterfaceResolver, LiqEthContract, LiqEthDeployment, type RegisteredContract } from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ethers } from "ethers"

import { FixedRegistry } from "../../platform/registry/registryFixtures.js"

const KeyBondManagerAddress = ethers.getAddress("0x0a93e95f22d493fa3ec9f19b9767bf384291c5ea"),
  OracleAddress = ethers.getAddress("0x7c6bbff61fff4c7e9b00a4d08fd2487aa6e8d143"),
  TokenAddress = ethers.getAddress("0xd0716e28c372ea2769a194d4e2d8751db94e9996"),
  Abi = ["function owner() view returns (address)"]

/** A contract as discovery registers it. */
function contract(label: string, address: string, interfaceName: string, aliases: string[] = []): RegisteredContract {
  return { chain: ChainKind.EVM, label, address, aliases, interfaceName, interfaceSource: `${interfaceName}.json` }
}

describe("LiqEthDeployment", () => {
  const keyBondManager = contract(LiqEthContract.KeyBondManager, KeyBondManagerAddress, "KeyBondManagerV3", ["Accounting", "KeyBondManagerV3"]),
    oracle = contract(LiqEthContract.YieldOracle, OracleAddress, "YieldOracle"),
    token = contract(LiqEthContract.LiqEthToken, TokenAddress, "LiqEthTokenV3"),
    deposit: RegisteredContract = { chain: ChainKind.EVM, label: LiqEthContract.DepositManager, address: ethers.ZeroAddress, aliases: [] },
    interfaces = ContractRegistry.register(new InterfaceResolver(), {
      contracts: [keyBondManager, oracle].map(registered => ({
        contract: registered,
        contractInterface: ContractInterface.createEVM({ contractName: registered.label, abi: Abi }, registered.interfaceSource, registered.label)
      })),
      labels: []
    }),
    deployment = LiqEthDeployment.create(new FixedRegistry([keyBondManager, oracle, token, deposit], [ChainKind.EVM], interfaces))

  it("holds each liqETH contract the registry knows with an interface, with that interface's version", () => {
    expect(deployment.contracts.map(({ contract: name, version }) => [name, version])).toEqual([
      [LiqEthContract.KeyBondManager, 3],
      [LiqEthContract.YieldOracle, 1]
    ])
    expect(deployment.assert(LiqEthContract.KeyBondManager)).toMatchObject({
      registered: keyBondManager,
      contractInterface: interfaces.forAddress(ChainKind.EVM, KeyBondManagerAddress)
    })
  })

  it("leaves out a contract the registry lacks or knows without an interface, and refuses to give one", () => {
    expect(deployment.has(LiqEthContract.LiqEthToken)).toBe(false)
    expect(deployment.has(LiqEthContract.DepositManager)).toBe(false)
    expect(deployment.has(LiqEthContract.StakingModule)).toBe(false)
    expect(() => deployment.assert(LiqEthContract.StakingModule)).toThrow("the deployment has no StakingModule with a known interface")
  })

  it("leaves out an address that is another contract at the block it was read at", () => {
    const accounting = contract("Accounting", KeyBondManagerAddress, "Accounting", [LiqEthContract.KeyBondManager, "KeyBondManagerV3"]),
      earlier = LiqEthDeployment.create(
        new FixedRegistry(
          [accounting, oracle],
          [ChainKind.EVM],
          ContractRegistry.register(new InterfaceResolver(), {
            contracts: [accounting, oracle].map(registered => ({
              contract: registered,
              contractInterface: ContractInterface.createEVM({ contractName: registered.label, abi: Abi }, registered.interfaceSource, registered.label)
            })),
            labels: []
          })
        )
      )
    expect(earlier.contracts.map(({ contract: name }) => name)).toEqual([LiqEthContract.YieldOracle])
  })

  it("reads an interface's version from its name", () => {
    expect(LiqEthDeployment.versionOf("KeyBondManagerV4")).toBe(4)
    expect(LiqEthDeployment.versionOf("YieldOracle")).toBe(LiqEthDeployment.UnversionedVersion)
  })
})
