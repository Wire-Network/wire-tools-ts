import { getLogger, getStdoutLogger, StdoutAppender } from "@wireio/cluster-tool"
import Path from "node:path"

import {
  BeaconBalanceStore,
  BeaconClient,
  ChainInspector,
  ClusterContractRegistry,
  EthereumLogCache,
  ExplorerPaths,
  NetworkContractRegistry,
  StakingInspector,
  type InterfaceResolver,
  type NetworkProfile
} from "@wireio/explorer-shared"
import type { ChainKind } from "@wireio/opp-typescript-models"
import { defaults } from "lodash"
import { match, P } from "ts-pattern"

import { loadInterfaces, type GenericOptions, type StakingReadOptions, type StakingViewOptions } from "../args/index.js"
import { ExplorerExitCode, ExplorerUsageError } from "../exit/index.js"

const log = getLogger(__filename)

/** Creates a chain inspector: {@link ChainInspector.create}, unless a test substitutes one. */
export type InspectorFactory = typeof ChainInspector.create

/** Reads a cluster's contracts: {@link ClusterContractRegistry.create}, unless a test substitutes one. */
export type RegistryFactory = typeof ClusterContractRegistry.create

/** Reads a network profile's contracts: {@link NetworkContractRegistry.create}, unless a test substitutes one. */
export type NetworkRegistryFactory = typeof NetworkContractRegistry.create

/** Creates a staking inspector: {@link StakingInspector.create}, unless a test substitutes one. */
export type StakingInspectorFactory = typeof StakingInspector.create

/** What a caller may set on an {@link ExplorerContext}. */
export interface ExplorerContextOptions {
  /** Writes one piece of command output (default: the stdout data channel). */
  write?: (text: string) => void
  /** Creates each command's chain inspector (default: {@link ChainInspector.create}). */
  createInspector?: InspectorFactory
  /** Reads a platform command's cluster (default: {@link ClusterContractRegistry.create}). */
  createRegistry?: RegistryFactory
  /** Reads a network command's profile (default: {@link NetworkContractRegistry.create}). */
  createNetworkRegistry?: NetworkRegistryFactory
  /** Creates a staking view's inspector (default: {@link StakingInspector.create}). */
  createStakingInspector?: StakingInspectorFactory
  /** Whether stdout is a terminal, which turns colour on by default. */
  stdoutIsTTY?: boolean
}

/** The resolved {@link ExplorerContextOptions}. */
export interface ExplorerContextConfig extends Required<ExplorerContextOptions> {}

/**
 * The defaults of an {@link ExplorerContext}: output to the stdout data channel,
 * the real inspectors, and the process's own terminal check.
 *
 * @returns The default options.
 */
export function createExplorerContextDefaultOptions(): ExplorerContextOptions {
  const stdout = getStdoutLogger()
  return {
    write: text => stdout.info(text),
    createInspector: ChainInspector.create,
    createRegistry: ClusterContractRegistry.create,
    createNetworkRegistry: NetworkContractRegistry.create,
    createStakingInspector: StakingInspector.create,
    stdoutIsTTY: StdoutAppender.isTTY()
  }
}

/**
 * One `wex` run: where command output goes, how inspectors and cluster
 * registries are made, the
 * interrupt signal a following history stops on, and the exit code the run ends
 * with. Commands never write to a stream or exit the process themselves.
 */
export class ExplorerContext {
  /** The code the run exits with; a failed or interrupted command sets it. */
  exitCode = ExplorerExitCode.success
  /** The resolved options. */
  readonly config: ExplorerContextConfig
  private readonly controller = new AbortController()

  /**
   * @param options - Overrides of {@link createExplorerContextDefaultOptions}.
   */
  constructor(options: ExplorerContextOptions = {}) {
    this.config = defaults({ ...options }, createExplorerContextDefaultOptions()) as ExplorerContextConfig
  }

  /** Aborted by {@link interrupt}; a following history stops when it fires. */
  get signal(): AbortSignal {
    return this.controller.signal
  }

  /**
   * Write one piece of command output.
   *
   * @param text - The rendered output.
   */
  write(text: string): void {
    this.config.write(text)
  }

  /**
   * The inspector for one chain.
   *
   * @param chain - The chain the endpoint serves.
   * @param endpoint - The node's RPC URL.
   * @param interfaces - The interfaces and labels to decode with.
   * @returns The inspector; the caller closes it.
   */
  createInspector(
    chain: ChainKind,
    endpoint: string,
    interfaces: InterfaceResolver
  ): ChainInspector {
    return this.config.createInspector(chain, { endpoint, interfaces })
  }

  /**
   * The contracts of a cluster, for a platform command.
   * @param clusterPath - The cluster directory (holds `cluster-config.json`).
   * @returns Its contracts on every chain, with their interfaces and endpoints.
   */
  createRegistry(clusterPath: string): Promise<ClusterContractRegistry> {
    return this.config.createRegistry(clusterPath)
  }

  /**
   * The contracts of a network profile, for a network command.
   * @param network - The profile.
   * @param environment - Where the profile's endpoint variables are read.
   * @param block - The block its contracts are read at (default {@link NetworkContractRegistry.defaultBlock}).
   * @param concurrency - The most of them read at once (default as {@link NetworkContractRegistry.create}).
   * @returns Its contracts, with their interfaces and endpoint.
   */
  createNetworkRegistry(
    network: NetworkProfile.Named,
    environment: NodeJS.ProcessEnv,
    block?: number,
    concurrency?: number
  ): Promise<NetworkContractRegistry> {
    return this.config.createNetworkRegistry(network, environment, block, concurrency)
  }

  /**
   * What a network's staking reads go through: its contracts, its beacon nodes,
   * its event cache (cleared first when `refresh`) and its balance store (never
   * cleared: the beacon states it holds cannot be read again).
   * @param network - The profile.
   * @param environment - Where the profile's endpoint variables and the cache directory's base are read.
   * @param options - The block the deployment is read at (default {@link NetworkContractRegistry.defaultBlock}),
   *   the reads in flight, and whether to rebuild the event cache from the deploy block.
   * @returns The staking context.
   */
  async createStakingContext(
    network: NetworkProfile.Named,
    environment: NodeJS.ProcessEnv,
    options: StakingReadOptions
  ): Promise<StakingInspector.Context> {
    const { block, read, refresh } = options,
      registry = await this.createNetworkRegistry(network, environment, block, read.concurrency),
      cachePath = ExplorerPaths.networkCachePath(network, { environment }),
      logs = new EthereumLogCache(Path.join(cachePath, EthereumLogCache.LogsSubpath)),
      balances = new BeaconBalanceStore(Path.join(cachePath, BeaconBalanceStore.BalancesSubpath))
    if (refresh) await logs.clear()
    return { network, registry, beacon: BeaconClient.create(network.profile.ethereum.beacon, { environment }), logs, balances }
  }

  /**
   * A staking view's inspector.
   * @param chain - The pool's chain.
   * @param stakingContext - What it reads through ({@link createStakingContext}).
   * @param options - The reads in flight.
   * @returns The inspector; the caller closes it.
   */
  createStakingInspector(
    chain: ChainKind,
    stakingContext: StakingInspector.Context,
    options: StakingInspector.ReadOptions
  ): StakingInspector {
    return this.config.createStakingInspector(chain, stakingContext, options)
  }

  /**
   * Run a staking view's reads through its inspector, closing the inspector
   * afterwards whatever happens. A chain without staking views is refused
   * before anything is read.
   * @param view - The network, chain, read and refresh the view asks for.
   * @param use - The reads.
   * @returns What the reads return.
   */
  async withStakingInspector<T>(view: StakingViewOptions, use: (inspector: StakingInspector) => Promise<T>): Promise<T> {
    StakingInspector.assertSupported(view.chain)
    const inspector = this.createStakingInspector(
      view.chain,
      await this.createStakingContext(view.network, view.environment, view),
      view.read
    )
    try {
      return await use(inspector)
    } finally {
      inspector.close()
    }
  }

  /**
   * Run a generic command's reads through the inspector of its connection,
   * closing the inspector afterwards whatever happens. A node named by `--rpc`
   * is read with the `--abi` interfaces, and the queries are its addresses. A
   * network profile's node is read through the profile's deployment: its
   * contracts' interfaces and names with the `--abi` ones added, and each
   * query a contract name, alias or address ({@link NetworkContractRegistry.assertAddresses}).
   *
   * @param connection - The connection.
   * @param queries - What the command reads: addresses, or through a profile also contract names.
   * @param use - The reads.
   * @returns What the reads return.
   * @throws When a query names no contract of the profile's deployment, or the deployment cannot be read.
   */
  async withGenericInspector<T>(
    connection: GenericOptions,
    queries: string[],
    use: (reading: ExplorerContext.GenericReading) => Promise<T>
  ): Promise<T> {
    const { chain, network } = connection,
      registry = network == null ? undefined : await this.createNetworkRegistry(network, connection.environment),
      targets = registry == null ? queries : queries.flatMap(query => registry.assertAddresses(query)),
      inspector = this.createInspector(
        chain,
        registry == null ? connection.endpoint : registry.assertEndpoint(chain),
        loadInterfaces(connection, targets[0], registry)
      )
    try {
      return await use({ inspector, targets, registry })
    } finally {
      inspector.close()
    }
  }

  /** Stop the running command at its next wait, and exit {@link ExplorerExitCode.interrupted}. */
  interrupt(): void {
    this.exitCode = ExplorerExitCode.interrupted
    this.controller.abort()
  }

  /**
   * Run one command (or the parse that routes to it), turning what it throws —
   * synchronously, as yargs validation does, or as a rejection — into a
   * {@link report}ed error and exit code instead of a rejection.
   *
   * @param label - The command, for the error line.
   * @param command - The command's work.
   */
  async run(label: string, command: () => Promise<unknown>): Promise<void> {
    try {
      await command()
    } catch (error) {
      this.report(label, error)
    }
  }

  /**
   * Log an error that ended the run on stderr and set the exit code:
   * {@link ExplorerExitCode.usage} for an {@link ExplorerUsageError} (with the
   * help hint), {@link ExplorerExitCode.failure} for anything else (its causes on
   * the same line, its stack at debug).
   *
   * @param label - The command, for the error line.
   * @param error - The caught value.
   */
  report(label: string, error: unknown): void {
    match(error)
      .with(P.instanceOf(ExplorerUsageError), ({ message }) => {
        log.error(`[wex] ${message} (${ExplorerContext.UsageHint})`)
        this.exitCode = ExplorerExitCode.usage
      })
      .otherwise(() => {
        log.error(`[wex] ${label} failed: ${ExplorerContext.describeError(error)}`)
        log.debug(`[wex] ${label} failure stack: ${match(error).with({ stack: P.string }, ({ stack }) => stack).otherwise(String)}`)
        this.exitCode = ExplorerExitCode.failure
      })
  }
}

export namespace ExplorerContext {
  /** What a generic command reads through: {@link ExplorerContext.withGenericInspector}'s. */
  export interface GenericReading {
    /** The inspector of the connection's node. */
    inspector: ChainInspector
    /** The addresses the command's queries name, in their order. */
    targets: string[]
    /** The deployment of the network profile the connection reads through, if it reads through one. */
    registry?: NetworkContractRegistry
  }

  /** Appended to a usage error. */
  export const UsageHint = "wex --help lists the commands"

  /** Separates an error's message from its causes' in {@link describeError}. */
  export const CauseSeparator = " — caused by: "

  /**
   * An error's message followed by each of its causes' (`Error.cause`, as
   * `NestedError` sets it), so the root reason is on the same line.
   *
   * @param error - Anything thrown.
   * @returns The messages, outermost first.
   */
  export function describeError(error: unknown): string {
    return match(error)
      .with(P.instanceOf(Error), ({ message, cause }) =>
        cause == null ? message : `${message}${CauseSeparator}${describeError(cause)}`
      )
      .otherwise(String)
  }
}
