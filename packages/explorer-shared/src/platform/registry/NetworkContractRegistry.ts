import Assert from "node:assert"
import Fs from "node:fs"

import { retry } from "@wireio/cluster-tool"
import { JsonRPCProtocol, JsonRPCResponseEnvelopeSchemaCodec } from "@wireio/cluster-tool-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { NestedError } from "@wireio/shared"
import { ethers } from "ethers"
import { negate } from "lodash"
import { match, P } from "ts-pattern"

import { EthereumProvider, HttpError, type EthereumRetryOptions } from "../../clients/index.js"
import { InterfaceResolver } from "../../interfaces/index.js"
import type { RegisteredContract } from "../../model/index.js"
import { NetworkEndpoint, type NetworkProfile } from "../../profiles/index.js"
import { DefaultConcurrency } from "../../utils/index.js"
import { ClusterContractDiscovery } from "./ClusterContractDiscovery.js"
import { ContractRegistry, type PinnedContractRegistry } from "./ContractRegistry.js"

/**
 * The contracts of the deployment a network profile names — today a liqETH
 * deployment on Ethereum: every address its address book records, each matched
 * to the wire-ethereum artifact its code at one block was compiled from,
 * labelled, with the profile's own names for wallets.
 */
export class NetworkContractRegistry extends ContractRegistry implements PinnedContractRegistry {
  /**
   * @param network - The profile and its name.
   * @param block - The block its contracts were read at.
   * @param contracts - The deployment's contracts.
   * @param interfaces - Their interfaces and labels.
   * @param endpoints - The Ethereum RPC URL.
   */
  private constructor(
    readonly network: NetworkProfile.Named,
    readonly block: number,
    contracts: RegisteredContract[],
    interfaces: InterfaceResolver,
    endpoints: ReadonlyMap<ChainKind, string>
  ) {
    super(contracts, interfaces, endpoints, new Set(endpoints.keys()))
  }

  /**
   * Read a network profile's deployment. The RPC node must answer and report
   * the profile's chain id; proxies are resolved against it, at the block the
   * deployment is read at.
   *
   * @param network - The profile (paths absolute, as {@link NetworkProfiles.assert} returns it).
   * @param environment - Where endpoint variables are read (default `process.env`).
   * @param block - The block (default {@link NetworkContractRegistry.defaultBlock}).
   * @param concurrency - The most addresses read at once (a whole number, at least 1).
   * @returns The registry.
   * @throws When the block is not a block number, the RPC variable is unset, the
   *   node does not answer or reports another chain, or the address book cannot
   *   be read.
   */
  static async create(
    network: NetworkProfile.Named,
    environment: NodeJS.ProcessEnv = process.env,
    block?: number,
    concurrency = DefaultConcurrency
  ): Promise<NetworkContractRegistry> {
    const { name, profile } = network,
      { rpc, chainId, addressBook, artifactsPath, labels } = profile.ethereum,
      endpoint = NetworkEndpoint.resolve(rpc, environment),
      node = NetworkContractRegistry.describeEthereumNode(network)
    Assert.ok(
      block == null || NetworkContractRegistry.isBlock(block),
      `a block must be a whole number of at least ${NetworkContractRegistry.GenesisBlock}, got ${block}`
    )
    await NetworkContractRegistry.assertChainId(endpoint, chainId, node)
    const book = NetworkContractRegistry.readAddressBook(addressBook, name),
      pinned = block ?? (await NetworkContractRegistry.defaultBlock(endpoint, chainId)),
      discovered = await ClusterContractDiscovery.discoverEthereum(
        [book],
        { ethereumPath: artifactsPath, endpoint, nodeAnswers: true, chainId, block: pinned, concurrency }
      ),
      interfaces = ContractRegistry.register(new InterfaceResolver(), discovered)
    Object.entries(labels).forEach(([address, label]) => interfaces.addressBook.setDefault(ChainKind.EVM, address, label))
    return new NetworkContractRegistry(
      network,
      pinned,
      discovered.contracts.map(({ contract }) => contract),
      interfaces,
      new Map([[ChainKind.EVM, endpoint]])
    )
  }

  /**
   * How messages name the profile's node: by the profile's name and the
   * endpoint's host (or variable), never its URL.
   *
   * @param chain - The chain (Ethereum).
   * @returns `network "<name>"'s <chain> node (<host>)`.
   */
  describeNode(chain: ChainKind): string {
    return NetworkContractRegistry.describeNode(this.network, chain)
  }
}

export namespace NetworkContractRegistry {
  /** How many blocks below the latest a deployment is read by default, so that every node behind a load balancer has the block. */
  export const PinDepth = 3
  /** A chain's first block. */
  export const GenesisBlock = 0
  /** How long the chain id check waits for the node. */
  export const ChainIdTimeoutMs = 15_000
  /** The JSON-RPC method that reports the chain id. */
  export const ChainIdMethod = "eth_chainId"
  /** The id of the chain id request. */
  export const ChainIdRequestId = 1

  /**
   * How messages name one of a profile's nodes.
   *
   * @param network - The profile.
   * @param chain - The chain.
   * @returns `network "<name>"'s <chain> node (<host or $VARIABLE>)`.
   */
  export function describeNode(network: NetworkProfile.Named, chain: ChainKind): string {
    return `network "${network.name}"'s ${ChainKind[chain]} node (${NetworkEndpoint.describe(network.profile.ethereum.rpc)})`
  }

  /** The profile's Ethereum node, as messages name it. */
  export function describeEthereumNode(network: NetworkProfile.Named): string {
    return describeNode(network, ChainKind.EVM)
  }

  /**
   * Whether a number names one block. A negative one does not: providers count
   * it back from the latest, so it names another block with every new one.
   *
   * @param block - The number.
   * @returns `true` for a whole number from {@link NetworkContractRegistry.GenesisBlock} up.
   */
  export function isBlock(block: number): boolean {
    return Number.isSafeInteger(block) && block >= GenesisBlock
  }

  /**
   * The block a deployment is read at when none is named:
   * {@link NetworkContractRegistry.PinDepth} below the node's latest, or the
   * first of a chain shorter than that.
   *
   * @param endpoint - The node's RPC URL.
   * @param chainId - Its chain id.
   * @returns The block.
   */
  export async function defaultBlock(endpoint: string, chainId: number): Promise<number> {
    const provider = new EthereumProvider(endpoint, { chainId })
    try {
      return Math.max(GenesisBlock, (await provider.getBlockNumber()) - PinDepth)
    } finally {
      provider.destroy()
    }
  }

  /**
   * Assert that a node answers and reports the expected chain id.
   *
   * @param endpoint - The node's RPC URL.
   * @param chainId - The chain id the profile names.
   * @param node - How messages name the node.
   * @throws When the node does not answer, or reports another chain.
   */
  export async function assertChainId(endpoint: string, chainId: number, node: string): Promise<void> {
    const reported = await readChainId(endpoint).catch(error => {
      throw new NestedError(`${node} does not answer`, { cause: error })
    })
    if (reported !== chainId) {
      throw new Error(`${node} reports chain id ${reported}, but the profile names ${chainId}`)
    }
  }

  /**
   * A node's chain id, from one `eth_chainId` request, sent again after a
   * transient HTTP failure (a gateway timeout, a rate limit). A node that
   * cannot be reached at all fails at once.
   *
   * @param endpoint - The node's RPC URL.
   * @param options - The retries (as many as {@link EthereumProvider} makes, by default).
   * @returns The chain id.
   * @throws When the request fails, times out, or returns an error.
   */
  export function readChainId(endpoint: string, options: EthereumRetryOptions = {}): Promise<number> {
    const { transientAttempts = EthereumProvider.DefaultTransientAttempts, transientDelayMs = EthereumProvider.DefaultTransientDelayMs } = options
    return retry(() => requestChainId(endpoint), {
      maxAttempts: transientAttempts,
      delayMs: transientDelayMs,
      label: `[explorer] ${ChainIdMethod} on ${NetworkEndpoint.describeUrl(endpoint)}`,
      checkResult: negate(HttpError.isTransient)
    })
  }

  /** One `eth_chainId` request. */
  async function requestChainId(endpoint: string): Promise<number> {
    NetworkEndpoint.assertFetchable(endpoint)
    const response = await fetch(endpoint, {
      method: JsonRPCProtocol.HttpMethod,
      headers: JsonRPCProtocol.RequestHeaders,
      body: JSON.stringify({ jsonrpc: JsonRPCProtocol.Version, id: ChainIdRequestId, method: ChainIdMethod, params: [] }),
      signal: AbortSignal.timeout(ChainIdTimeoutMs)
    })
    if (!response.ok) throw new HttpError(response.status, response.statusText)
    const { result, error } = JsonRPCResponseEnvelopeSchemaCodec.deserialize(await response.text())
    if (error != null) throw new NestedError(`${ChainIdMethod} failed`, { context: { code: error.code, error: error.message } })
    return match(result)
      .with(P.string, quantity => Number(ethers.toBigInt(quantity)))
      .otherwise(() => {
        throw new Error(`no ${ChainIdMethod} result`)
      })
  }

  /**
   * A profile's address book.
   *
   * @param file - The address book file.
   * @param profileName - The profile's name, for the error.
   * @returns Contract name → address.
   * @throws When the file is missing or is not a JSON object.
   */
  export function readAddressBook(file: string, profileName: string): ClusterContractDiscovery.EthereumAddressBook {
    try {
      return JSON.parse(Fs.readFileSync(file, "utf8")) as ClusterContractDiscovery.EthereumAddressBook
    } catch (error) {
      throw new NestedError(`network profile "${profileName}": address book ${file} is not readable`, { cause: error })
    }
  }
}
