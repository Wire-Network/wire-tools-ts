import { ChainKind } from "@wireio/opp-typescript-models"
import { identity } from "lodash"
import { match, P } from "ts-pattern"

import type { ClusterContract, ContractState, DecodedTransaction, OppTrace } from "../../model/index.js"
import { OutputFormat } from "../OutputFormat.js"
import type { ExplorerRendererBackend, RenderConfig } from "../RenderOptions.js"

/** Spaces per indent level of pretty JSON. */
const PrettyIndent = 2

/**
 * JSON: every value as the model holds it, bigints as decimal strings, times as
 * ISO 8601 and the chain by name — the contract the future app reads.
 */
export const JsonExplorerRenderer: ExplorerRendererBackend = {
  format: OutputFormat.json,

  transaction(transaction: DecodedTransaction, config: RenderConfig): string {
    return stringify(namedTransaction(transaction), config)
  },

  state(state: ContractState, config: RenderConfig): string {
    return stringify({ ...state, chain: ChainKind[state.chain] }, config)
  },

  contracts(contracts: ClusterContract[], config: RenderConfig): string {
    return stringify(
      contracts.map(contract => ({ ...contract, chain: ChainKind[contract.chain] })),
      config
    )
  },

  trace(trace: OppTrace, config: RenderConfig): string {
    return stringify(
      {
        origin: namedTransaction(trace.origin),
        hops: trace.hops.map(hop => ({
          ...hop,
          envelope: { ...hop.envelope, from: ChainKind[hop.envelope.from], to: ChainKind[hop.envelope.to] },
          deliveries: hop.deliveries.map(namedTransaction),
          dispatches: hop.dispatches.map(namedTransaction)
        })),
        unresolved: trace.unresolved
      },
      config
    )
  }
}

/** A transaction with its chain by name. */
function namedTransaction(transaction: DecodedTransaction): object {
  return { ...transaction, chain: ChainKind[transaction.chain] }
}

/** A value as JSON, pretty or on one line. */
function stringify(value: object, config: RenderConfig): string {
  return JSON.stringify(value, bigintReplacer, config.pretty ? PrettyIndent : undefined)
}

/** A `JSON.stringify` replacer writing bigints as decimal strings. */
function bigintReplacer(_key: string, value: unknown): unknown {
  return match(value)
    .with(P.bigint, big => big.toString())
    .otherwise(identity)
}
