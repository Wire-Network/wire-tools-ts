import { ChainKind } from "@wireio/opp-typescript-models"
import { sortBy } from "lodash"

import { ChainInspector, type ActivityOptions } from "../../inspectors/index.js"
import type { RegisteredContract, DecodedTransaction } from "../../model/index.js"
import type { TimeWindow } from "../../time/index.js"
import { collectAsyncIterable, mapAsyncIterable, mergeAsyncIterables } from "../../utils/index.js"
import { OppEnricher } from "../opp/index.js"
import { ClusterContractRegistry } from "../registry/index.js"

/**
 * One timeline of a cluster's own contracts across Ethereum, Solana and WIRE:
 * the generic per-chain activity of the registry's contracts, with OPP
 * payloads decoded. A past window is sorted by time; a followed one prints
 * each transaction as its chain reports it. Stopping early (an error on one
 * chain, or the consumer stops reading) aborts every chain's reading.
 */
export namespace PlatformActivity {
  /** What to show. */
  export interface Options {
    /** The chains to read (default every chain of the cluster). */
    chains?: readonly ChainKind[]
    /** Names, aliases or addresses of the contracts to show (default every contract of each chain). */
    contracts?: string[]
    /** How each chain is read; `targets` is set from the selection. */
    activity?: ActivityOptions
    /** Creates each chain's inspector (default {@link ChainInspector.create}). */
    createInspector?: typeof ChainInspector.create
  }

  /** One chain to read and the addresses on it. */
  export interface ChainSelection {
    /** The chain. */
    chain: ChainKind
    /** The addresses whose activity to show. */
    targets: string[]
  }

  /**
   * The contracts a list of names refers to.
   *
   * @param registry - The cluster's contracts.
   * @param queries - Names, aliases or addresses.
   * @returns Every contract any of them names.
   * @throws When a query names no contract.
   */
  export function assertContracts(registry: ClusterContractRegistry, queries: string[]): RegisteredContract[] {
    return queries.flatMap(query => {
      const found = registry.find(query)
      if (found.length === 0) throw new Error(`PlatformActivity: no contract named "${query}" in the cluster`)
      return found
    })
  }

  /**
   * Which chains to read and which addresses on each: the named contracts, or
   * every contract of each chain. A chain with nothing to read is left out.
   *
   * @param registry - The cluster's contracts.
   * @param chains - The chains.
   * @param contracts - Names, aliases or addresses, if any.
   * @returns The selections.
   * @throws When a name refers to no contract.
   */
  export function select(
    registry: ClusterContractRegistry,
    chains: readonly ChainKind[],
    contracts: string[] = []
  ): ChainSelection[] {
    const named = contracts.length === 0 ? undefined : assertContracts(registry, contracts)
    return chains
      .map(chain => ({
        chain,
        targets: (named ?? registry.ofChain(chain)).filter(contract => contract.chain === chain).map(({ address }) => address)
      }))
      .filter(({ targets }) => targets.length > 0)
  }

  /**
   * The transactions of the cluster's contracts in a window, decoded with the
   * registry's interfaces and labels, with OPP payloads decoded.
   *
   * @param registry - The cluster's contracts.
   * @param window - The window; followed when it ends in the future.
   * @param options - Chains, contracts and how each chain is read.
   * @returns The transactions: by time for a past window, as they arrive when followed.
   * @throws When a contract name refers to no contract, or a chain's node did not answer.
   */
  export async function* stream(
    registry: ClusterContractRegistry,
    window: TimeWindow,
    options: Options = {}
  ): AsyncGenerator<DecodedTransaction> {
    const {
        chains = ClusterContractRegistry.Chains,
        contracts,
        activity = {},
        createInspector = ChainInspector.create
      } = options,
      selections = select(registry, chains, contracts),
      stopped = new AbortController(),
      signal = activity.signal == null ? stopped.signal : AbortSignal.any([activity.signal, stopped.signal]),
      inspectors = selections.map(({ chain }) =>
        createInspector(chain, { endpoint: registry.assertEndpoint(chain), interfaces: registry.interfaces })
      ),
      streams = selections.map(({ targets }, index) =>
        mapAsyncIterable(inspectors[index].activity(window, { ...activity, targets, signal }), transaction =>
          OppEnricher.enrich(transaction)
        )
      )
    try {
      if (window.follow) {
        yield* mergeAsyncIterables(streams)
      } else {
        const collected = await Promise.all(streams.map(collectAsyncIterable))
        yield* sortBy(collected.flat(), ({ time }) => time.getTime())
      }
    } finally {
      stopped.abort()
      inspectors.forEach(inspector => inspector.close())
    }
  }
}
