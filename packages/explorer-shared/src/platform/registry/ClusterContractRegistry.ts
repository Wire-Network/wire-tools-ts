import Path from "node:path"

import { ClusterBuildContext, ClusterConfigProvider, OperatorDaemonTool, probeEndpoint } from "@wireio/cluster-tool"
import type { ClusterConfig } from "@wireio/cluster-tool-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { getLogger } from "@wireio/shared"

import { AddressBook, InterfaceResolver } from "../../interfaces/index.js"
import type { ClusterContract } from "../../model/index.js"
import { ClusterContractDiscovery } from "./ClusterContractDiscovery.js"

const log = getLogger(__filename)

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
   * @param answering - The chains whose node answered when the registry was read.
   */
  private constructor(
    readonly config: ClusterConfig,
    readonly contracts: ClusterContract[],
    readonly interfaces: InterfaceResolver,
    private readonly endpoints: ReadonlyMap<ChainKind, string>,
    private readonly answering: ReadonlySet<ChainKind>
  ) {}

  /**
   * Read the contracts of the cluster in a directory.
   *
   * @param clusterPath - The cluster directory (holding `cluster-config.json`).
   * @returns The registry.
   * @throws When the directory holds no readable cluster configuration, or
   *   none of the cluster's nodes answers.
   */
  static async create(clusterPath: string): Promise<ClusterContractRegistry> {
    return ClusterContractRegistry.createFromConfig(
      await ClusterConfigProvider.load(Path.join(clusterPath, ClusterConfigProvider.ConfigFilename))
    )
  }

  /**
   * Read a cluster's contracts. Each chain's node is probed first: a cluster
   * none of whose nodes answers is refused, and nothing is read from a node
   * that does not answer (one warning names it; its chain's contracts come from
   * the cluster's records alone, Ethereum artifacts matched by name, and a
   * command that reads the chain fails). Ethereum proxies are resolved against
   * the cluster's Ethereum node, and the external wallets linked to WIRE
   * accounts are labelled with those accounts, read from its WIRE node.
   *
   * @param config - The cluster's configuration.
   * @returns The registry.
   * @throws When none of the cluster's nodes answers.
   */
  static async createFromConfig(config: ClusterConfig): Promise<ClusterContractRegistry> {
    const network = OperatorDaemonTool.networkFromConfig(config),
      endpoints = new Map<ChainKind, string>([
        [ChainKind.EVM, network.ethereumRpcUrl],
        [ChainKind.SVM, network.solanaRpcUrl],
        [ChainKind.WIRE, ClusterBuildContext.nodeopUrl(config)]
      ]),
      answering = await ClusterContractRegistry.probeNodes(endpoints)
    ClusterContractRegistry.assertRunning(config, endpoints, answering)
    ClusterContractRegistry.Chains.filter(chain => !answering.has(chain)).forEach(chain =>
      log.warn(
        `[explorer] ${ClusterContractRegistry.describeNode(chain, endpoints.get(chain))} does not answer: ` +
          `${ChainKind[chain]} is listed from the cluster's records only, and cannot be read`
      )
    )
    const [discovered, linkedWallets] = await Promise.all([
        Promise.all(
          ClusterContractRegistry.Chains.map(chain =>
            ClusterContractDiscovery.discover(chain, {
              config,
              endpoint: endpoints.get(chain),
              nodeAnswers: answering.has(chain),
              ethereumChainId: network.ethereumChainId
            })
          )
        ),
        answering.has(ChainKind.WIRE) ? ClusterContractDiscovery.readLinkedWallets(config) : []
      ]),
      interfaces = discovered.reduce(ClusterContractRegistry.register, new InterfaceResolver())
    linkedWallets.forEach(({ chain, address, label }) => interfaces.addressBook.setDefault(chain, address, label))
    return new ClusterContractRegistry(
      config,
      discovered.flatMap(({ contracts }) => contracts.map(({ contract }) => contract)),
      interfaces,
      endpoints,
      answering
    )
  }

  /**
   * The RPC endpoint of a chain to read.
   *
   * @param chain - `EVM`, `SVM` or `WIRE`.
   * @returns The endpoint URL.
   * @throws When the chain's node did not answer when the registry was read.
   */
  assertEndpoint(chain: ChainKind): string {
    const endpoint = this.endpoints.get(chain)
    if (!this.answering.has(chain)) {
      throw new Error(`${ClusterContractRegistry.describeNode(chain, endpoint)} does not answer`)
    }
    return endpoint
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
   * Which chains' nodes answer: one HTTP liveness probe of each endpoint
   * ({@link probeEndpoint}, the harness's own), all at once.
   *
   * @param endpoints - Each chain's RPC endpoint.
   * @returns The chains whose node answered.
   */
  export async function probeNodes(endpoints: ReadonlyMap<ChainKind, string>): Promise<Set<ChainKind>> {
    const answers = await Promise.all(Chains.map(chain => probeEndpoint(endpoints.get(chain))))
    return new Set(Chains.filter((_chain, index) => answers[index]))
  }

  /**
   * Assert that a cluster is running: at least one of its nodes answers.
   *
   * @param config - The cluster's configuration (for its directory).
   * @param endpoints - Each chain's RPC endpoint.
   * @param answering - The chains whose node answered.
   * @throws When none did, naming the cluster and every node probed.
   */
  export function assertRunning(
    config: ClusterConfig,
    endpoints: ReadonlyMap<ChainKind, string>,
    answering: ReadonlySet<ChainKind>
  ): void {
    if (answering.size > 0) return
    const nodes = Chains.map(chain => `${ChainKind[chain]} ${endpoints.get(chain)}`).join(", ")
    throw new Error(`cluster ${config.clusterPath} is not running: no node answers (${nodes})`)
  }

  /**
   * How messages name a chain's node.
   *
   * @param chain - The chain.
   * @param endpoint - Its node's RPC endpoint.
   * @returns `the cluster's <chain> node (<endpoint>)`.
   */
  export function describeNode(chain: ChainKind, endpoint: string): string {
    return `the cluster's ${ChainKind[chain]} node (${endpoint})`
  }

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
