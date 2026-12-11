import { ChainKind } from "@wireio/opp-typescript-models"

import type { ContractInterfaceEVM } from "../../interfaces/index.js"
import type { RegisteredContract } from "../../model/index.js"
import { EthereumArtifactIndex, type ContractRegistry } from "../../platform/index.js"
import { LiqEthContract } from "./LiqEthContract.js"

/**
 * The liqETH contracts a registry knows, each with the interface its code was
 * matched to and that interface's upgrade version — so a reader can tell the
 * live versions (KeyBondManager V3, YieldOracle V2) from the current source
 * (V4, V3).
 */
export class LiqEthDeployment {
  /**
   * @param members - The deployment's contracts, by name.
   */
  private constructor(private readonly members: ReadonlyMap<LiqEthContract, LiqEthDeployment.Member>) {}

  /**
   * The liqETH contracts of a registry: for each {@link LiqEthContract}, the
   * Ethereum contract labelled or aliased with its name whose interface was
   * found and is a version of it. An address keeps every name it ever had, so
   * one read before an upgrade may be another contract (KeyBondManager's was
   * `Accounting`).
   *
   * @param registry - The registry (a network profile's or a cluster's).
   * @returns The deployment; a contract the registry lacks is absent.
   */
  static create(registry: ContractRegistry): LiqEthDeployment {
    const members = Object.values(LiqEthContract).flatMap(contract => {
      const registered = registry.find(contract).find(candidate => candidate.chain === ChainKind.EVM),
        contractInterface =
          registered == null ? undefined : registry.interfaces.forAddress(ChainKind.EVM, registered.address)
      return contractInterface == null || EthereumArtifactIndex.baseName(registered.interfaceName ?? "") !== contract
        ? []
        : [[contract, { contract, registered, contractInterface, version: LiqEthDeployment.versionOf(registered.interfaceName) }] as const]
    })
    return new LiqEthDeployment(new Map(members))
  }

  /** Every member, in {@link LiqEthContract} order. */
  get contracts(): LiqEthDeployment.Member[] {
    return [...this.members.values()]
  }

  /**
   * Whether the deployment has a contract.
   *
   * @param contract - The contract.
   * @returns `true` when the registry knew it, with an interface.
   */
  has(contract: LiqEthContract): boolean {
    return this.members.has(contract)
  }

  /**
   * One contract.
   *
   * @param contract - The contract.
   * @returns Its member.
   * @throws When the deployment lacks it.
   */
  assert(contract: LiqEthContract): LiqEthDeployment.Member {
    const member = this.members.get(contract)
    if (member == null) throw new Error(`the deployment has no ${contract} with a known interface`)
    return member
  }
}

export namespace LiqEthDeployment {
  /** The version of an interface whose name has none (`YieldOracle`: the first). */
  export const UnversionedVersion = 1

  /** One liqETH contract of a deployment. */
  export interface Member {
    /** Which contract it is. */
    contract: LiqEthContract
    /** Its registry entry: address, label, implementation, artifact. */
    registered: RegisteredContract
    /** The interface its code was matched to. */
    contractInterface: ContractInterfaceEVM
    /** That interface's upgrade version (`KeyBondManagerV4` → 4). */
    version: number
  }

  /**
   * An interface's upgrade version.
   *
   * @param interfaceName - The artifact name (`KeyBondManagerV4`, `YieldOracle`).
   * @returns Its version; {@link UnversionedVersion} for a name without one.
   */
  export function versionOf(interfaceName: string): number {
    return EthereumArtifactIndex.version(interfaceName ?? "") || UnversionedVersion
  }
}
