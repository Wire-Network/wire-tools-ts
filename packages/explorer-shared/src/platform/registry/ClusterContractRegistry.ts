import Path from "node:path"

import { ClusterBuildContext, ClusterConfigProvider, OperatorDaemonTool, probeEndpoint } from "@wireio/cluster-tool"
import type { ClusterConfig } from "@wireio/cluster-tool-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { getLogger } from "@wireio/shared"

import { InterfaceResolver } from "../../interfaces/index.js"
import type { RegisteredContract } from "../../model/index.js"
import { NetworkEndpoint } from "../../profiles/index.js"
import { ClusterContractDiscovery } from "./ClusterContractDiscovery.js"
import { ContractRegistry } from "./ContractRegistry.js"

const log = getLogger(__filename)

/**
 * A cluster's own contracts on Ethereum, Solana and WIRE, the interfaces that
 * decode them, the labels that name them, and each chain's endpoint — read
 * from the cluster directory a `wire-cluster-tool create` (or a flow) leaves.
 */
export class ClusterContractRegistry extends ContractRegistry {
  /**
   * @param config - The cluster's configuration.
   * @param contracts - Every contract, Ethereum first, then Solana, then WIRE.
   * @param interfaces - The interfaces and labels of all of them.
   * @param endpoints - Each chain's RPC endpoint.
   * @param answering - The chains whose node answered when the registry was read.
   */
  private constructor(
    readonly config: ClusterConfig,
    contracts: RegisteredContract[],
    interfaces: InterfaceResolver,
    endpoints: ReadonlyMap<ChainKind, string>,
    answering: ReadonlySet<ChainKind>
  ) {
    super(contracts, interfaces, endpoints, answering)
  }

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
      interfaces = discovered.reduce(ContractRegistry.register, new InterfaceResolver())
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
   * How messages name one of the cluster's nodes.
   *
   * @param chain - The chain.
   * @returns `the cluster's <chain> node (<host>)`.
   */
  describeNode(chain: ChainKind): string {
    return ClusterContractRegistry.describeNode(chain, this.endpoints.get(chain))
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
    const nodes = Chains.map(chain => `${ChainKind[chain]} ${NetworkEndpoint.describeUrl(endpoints.get(chain))}`).join(", ")
    throw new Error(`cluster ${config.clusterPath} is not running: no node answers (${nodes})`)
  }

  /**
   * How messages name a chain's node.
   *
   * @param chain - The chain.
   * @param endpoint - Its node's RPC endpoint.
   * @returns `the cluster's <chain> node (<host>)`: an external node's URL may hold an access key.
   */
  export function describeNode(chain: ChainKind, endpoint: string): string {
    return `the cluster's ${ChainKind[chain]} node (${NetworkEndpoint.describeUrl(endpoint)})`
  }
}
