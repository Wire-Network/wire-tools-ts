import Path from "node:path"

import { ClusterBuildContext, ClusterConfigProvider, OperatorDaemonTool } from "@wireio/cluster-tool"
import type { ClusterConfig } from "@wireio/cluster-tool-shared"
import { ChainKind } from "@wireio/opp-typescript-models"

import { AddressBook, InterfaceResolver } from "../../interfaces/index.js"
import type { ClusterContract } from "../../model/index.js"
import { ClusterContractDiscovery } from "./ClusterContractDiscovery.js"

/**
 * A cluster's own contracts on Ethereum, Solana and WIRE, the interfaces that
 * decode them, the labels that name them, and each chain's endpoint — read
 * from the cluster directory a `wire-cluster-tool create` (or a flow) leaves.
 */
export class ClusterContractRegistry {
  /**
   * @param config - The cluster's configuration.
   * @param contracts - Every contract, Ethereum first, then Solana, then WIRE.
   * @param interfaces - The interfaces and labels of all of them.
   * @param endpoints - Each chain's RPC endpoint.
   */
  private constructor(
    readonly config: ClusterConfig,
    readonly contracts: ClusterContract[],
    readonly interfaces: InterfaceResolver,
    private readonly endpoints: ReadonlyMap<ChainKind, string>
  ) {}

  /**
   * Read the contracts of the cluster in a directory.
   *
   * @param clusterPath - The cluster directory (holding `cluster-config.json`).
   * @returns The registry.
   * @throws When the directory holds no readable cluster configuration.
   */
  static async create(clusterPath: string): Promise<ClusterContractRegistry> {
    return ClusterContractRegistry.createFromConfig(
      await ClusterConfigProvider.load(Path.join(clusterPath, ClusterConfigProvider.ConfigFilename))
    )
  }

  /**
   * Read a cluster's contracts. Ethereum proxies are resolved against the
   * cluster's Ethereum node; when it does not answer, artifacts are matched by
   * name and a warning is logged. The external wallets linked to WIRE accounts
   * are labelled with those accounts, read from the cluster's WIRE node (a
   * warning, and no such labels, when it does not answer).
   *
   * @param config - The cluster's configuration.
   * @returns The registry.
   */
  static async createFromConfig(config: ClusterConfig): Promise<ClusterContractRegistry> {
    const network = OperatorDaemonTool.networkFromConfig(config),
      endpoints = new Map<ChainKind, string>([
        [ChainKind.EVM, network.ethereumRpcUrl],
        [ChainKind.SVM, network.solanaRpcUrl],
        [ChainKind.WIRE, ClusterBuildContext.nodeopUrl(config)]
      ]),
      [discovered, linkedWallets] = await Promise.all([
        Promise.all(
          ClusterContractRegistry.Chains.map(chain =>
            ClusterContractDiscovery.discover(chain, {
              config,
              endpoint: endpoints.get(chain),
              ethereumChainId: network.ethereumChainId
            })
          )
        ),
        ClusterContractDiscovery.readLinkedWallets(config)
      ]),
      interfaces = discovered.reduce(ClusterContractRegistry.register, new InterfaceResolver())
    linkedWallets.forEach(({ chain, address, label }) => interfaces.addressBook.setDefault(chain, address, label))
    return new ClusterContractRegistry(
      config,
      discovered.flatMap(({ contracts }) => contracts.map(({ contract }) => contract)),
      interfaces,
      endpoints
    )
  }

  /**
   * A chain's RPC endpoint.
   *
   * @param chain - `EVM`, `SVM` or `WIRE`.
   * @returns The endpoint URL.
   */
  endpoint(chain: ChainKind): string {
    return this.endpoints.get(chain)
  }

  /**
   * The contracts of one chain.
   *
   * @param chain - The chain.
   * @returns Its contracts.
   */
  ofChain(chain: ChainKind): ClusterContract[] {
    return this.contracts.filter(contract => contract.chain === chain)
  }

  /**
   * The contracts a name or address refers to: an exact address, else a label
   * or alias, compared without case.
   *
   * @param query - A label (`OPPInbound`, `liqsol_core`, `sysio.msgch`), an alias (`LiqEthTokenV4`) or an address.
   * @returns The matches; more than one when a name is used on several chains.
   */
  find(query: string): ClusterContract[] {
    const lowered = query.toLowerCase(),
      byAddress = this.contracts.filter(
        contract => AddressBook.normalize(contract.chain, contract.address) === AddressBook.normalize(contract.chain, query)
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

export namespace ClusterContractRegistry {
  /** The chains a cluster runs, in the order contracts are listed. */
  export const Chains = [ChainKind.EVM, ChainKind.SVM, ChainKind.WIRE] as const

  /**
   * Add one chain's contracts to a resolver: each contract's label and
   * interface, then the chain's other labels (a recorded contract name wins
   * over them), then each proxy's implementation bound to the proxy's
   * interface, so the implementation's `DELEGATECALL` frames decode with the
   * artifact matched to its code.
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
    return resolver
  }
}
