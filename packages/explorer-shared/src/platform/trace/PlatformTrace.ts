import { ChainKind } from "@wireio/opp-typescript-models"
import { match, P } from "ts-pattern"

import { ChainInspector } from "../../inspectors/index.js"
import type { DecodedTransaction } from "../../model/index.js"
import { OppEnricher } from "../opp/index.js"
import type { ClusterContractRegistry } from "../registry/index.js"

/**
 * One transaction of a cluster, found on the chain its id belongs to and
 * decoded with the registry's interfaces and labels, OPP payloads included.
 */
export namespace PlatformTrace {
  /** An Ethereum transaction hash: `0x` and 32 bytes of hex. */
  export const EthereumHashPattern = /^0x[0-9a-fA-F]{64}$/
  /** A WIRE transaction id: 32 bytes of hex without a prefix. */
  export const WireIdPattern = /^[0-9a-fA-F]{64}$/
  /** A Solana signature: 64 bytes in base58. */
  export const SolanaSignaturePattern = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/

  /** How to find the transaction. */
  export interface Options {
    /** The chain, when the id alone does not say (default from {@link chainOf}). */
    chain?: ChainKind
    /** Creates the chain's inspector (default {@link ChainInspector.create}). */
    createInspector?: typeof ChainInspector.create
  }

  /**
   * The chain a transaction id belongs to, from its spelling.
   *
   * @param id - A transaction hash, signature or id.
   * @returns `EVM` for `0x` + 64 hex digits, `WIRE` for 64 hex digits, `SVM` for a base58 signature.
   * @throws When the id has none of those shapes.
   */
  export function chainOf(id: string): ChainKind {
    return match(id)
      .with(P.string.regex(EthereumHashPattern), () => ChainKind.EVM)
      .with(P.string.regex(WireIdPattern), () => ChainKind.WIRE)
      .with(P.string.regex(SolanaSignaturePattern), () => ChainKind.SVM)
      .otherwise(() => {
        throw new Error(
          `PlatformTrace: "${id}" is not an Ethereum hash, a Solana signature or a WIRE transaction id; name its chain`
        )
      })
  }

  /**
   * One decoded transaction.
   *
   * @param registry - The cluster's contracts.
   * @param id - The transaction hash, signature or id.
   * @param options - Its chain, and the inspector factory.
   * @returns The transaction, with OPP payloads decoded.
   * @throws When the chain cannot be told from the id, its node did not answer, or the node does not have the transaction.
   */
  export async function transaction(
    registry: ClusterContractRegistry,
    id: string,
    options: Options = {}
  ): Promise<DecodedTransaction> {
    const { chain = chainOf(id), createInspector = ChainInspector.create } = options,
      inspector = createInspector(chain, { endpoint: registry.assertEndpoint(chain), interfaces: registry.interfaces })
    try {
      return OppEnricher.enrich(await inspector.transaction(id))
    } finally {
      inspector.close()
    }
  }
}
