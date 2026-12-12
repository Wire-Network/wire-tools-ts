import type { ChainKind } from "@wireio/opp-typescript-models"
import { uniqBy } from "lodash"

import { AddressBook, type InterfaceResolver } from "../../interfaces/index.js"
import type { RegisteredContract } from "../../model/index.js"
import type { ClusterContractDiscovery } from "./ClusterContractDiscovery.js"

/**
 * A deployment's contracts as they were at one block. Whatever decodes with
 * them reads at that block: a proxy upgraded in between runs other code.
 */
export interface PinnedContractRegistry extends ContractRegistry {
  /** The block. */
  readonly block: number
}

/**
 * Known contracts on one or more chains, the interfaces that decode them, the
 * labels that name them, and each chain's endpoint. A
 * {@link ClusterContractRegistry} reads a local cluster's; a
 * {@link NetworkContractRegistry} reads the deployment a network profile names.
 */
export abstract class ContractRegistry {
  /**
   * @param contracts - Every contract, in listing order.
   * @param interfaces - The interfaces and labels of all of them.
   * @param endpoints - Each chain's RPC endpoint.
   * @param answering - The chains whose node answered when the registry was read.
   */
  protected constructor(
    readonly contracts: RegisteredContract[],
    readonly interfaces: InterfaceResolver,
    protected readonly endpoints: ReadonlyMap<ChainKind, string>,
    private readonly answering: ReadonlySet<ChainKind>
  ) {}

  /**
   * How messages name a chain's node — never with an endpoint's access key.
   *
   * @param chain - The chain.
   * @returns The node's description.
   */
  abstract describeNode(chain: ChainKind): string

  /**
   * The RPC endpoint of a chain to read.
   *
   * @param chain - The chain.
   * @returns The endpoint URL.
   * @throws When the chain's node did not answer when the registry was read.
   */
  assertEndpoint(chain: ChainKind): string {
    if (!this.answering.has(chain)) {
      throw new Error(`${this.describeNode(chain)} does not answer`)
    }
    return this.endpoints.get(chain)
  }

  /**
   * The contracts of one chain.
   *
   * @param chain - The chain.
   * @returns Its contracts.
   */
  ofChain(chain: ChainKind): RegisteredContract[] {
    return this.contracts.filter(contract => contract.chain === chain)
  }

  /**
   * The contracts a name or address refers to: an exact address, else a label
   * or alias, compared without case. An Ethereum address matches in any
   * spelling ethers accepts (checksummed or not, without `0x`, or ICAP).
   *
   * @param query - A label (`OPPInbound`, `liqsol_core`, `sysio.msgch`), an alias (`LiqEthTokenV4`) or an address.
   * @returns The matches; more than one when a name is used on several chains.
   */
  find(query: string): RegisteredContract[] {
    const lowered = query.toLowerCase(),
      byAddress = this.contracts.filter(
        contract =>
          AddressBook.normalize(contract.chain, contract.address) ===
          AddressBook.normalize(contract.chain, AddressBook.display(contract.chain, query))
      )
    return byAddress.length > 0
      ? byAddress
      : this.contracts.filter(
          contract =>
            contract.label.toLowerCase() === lowered ||
            contract.aliases.some(alias => alias.toLowerCase() === lowered)
        )
  }
}

export namespace ContractRegistry {
  /**
   * Add one chain's contracts to a resolver: each contract's label and
   * interface, then the chain's other labels (a recorded contract name wins
   * over them), then each proxy's implementation bound to the proxy's
   * interface, so the implementation's `DELEGATECALL` frames decode with the
   * artifact matched to its code, and last every contract's other compiled
   * versions, unbound (each once), so a call or event from before an upgrade
   * decodes where the current interface does not know it.
   *
   * @param resolver - The resolver.
   * @param chainContracts - The chain's discovered contracts and labels.
   * @returns The resolver.
   */
  export function register(
    resolver: InterfaceResolver,
    chainContracts: ClusterContractDiscovery.ChainContracts
  ): InterfaceResolver {
    const { contracts, labels } = chainContracts
    contracts.forEach(({ contract, contractInterface }) => {
      resolver.addressBook.set(contract.chain, contract.address, contract.label)
      if (contractInterface != null) resolver.add(contractInterface, contract.address)
    })
    labels.forEach(({ chain, address, label }) => resolver.addressBook.setDefault(chain, address, label))
    contracts
      .filter(
        ({ contract, contractInterface }) =>
          contractInterface != null &&
          contract.implementation != null &&
          resolver.forAddress(contract.chain, contract.implementation) == null
      )
      .forEach(({ contract, contractInterface }) => resolver.bind(contractInterface, contract.implementation))
    uniqBy(
      contracts.flatMap(({ versionInterfaces = [] }) => versionInterfaces),
      ({ name }) => name
    ).forEach(versionInterface => resolver.add(versionInterface))
    return resolver
  }
}
