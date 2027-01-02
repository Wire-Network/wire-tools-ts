import { ChainKind } from "@wireio/opp-typescript-models"

import type {
  RegisteredContract,
  ContractState,
  DecodedTransaction,
  OppTrace,
  StakingBalanceRecord,
  StakingFlows,
  StakingRound,
  StakingSubmittal,
  StakingYield,
  StakingOperator,
  StakingSummary,
  StakingValidator,
  StakingValidatorDetail
} from "../../model/index.js"
import type { LiqEthCapture } from "../../staking/index.js"
import { jsonUtils, textUtils } from "../../utils/index.js"
import { OutputFormat } from "../OutputFormat.js"
import type { ExplorerRendererBackend, RenderConfig } from "../RenderOptions.js"

/** The {@link textUtils.ControlCharacters} `JSON.stringify` does not escape: all but the first 32. */
const UnescapedControlCharacters = /[\x7f-\x9f\p{Bidi_Control}]/gu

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

  contracts(contracts: RegisteredContract[], config: RenderConfig): string {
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
  },

  capture(manifest: LiqEthCapture.Manifest, config: RenderConfig): string {
    return stringify(manifest, config)
  },

  validators(list: StakingValidator.List, config: RenderConfig): string {
    return stringify(
      { ...list, chain: ChainKind[list.chain], validators: list.validators.map(validator => ({ ...validator, chain: ChainKind[validator.chain] })) },
      config
    )
  },

  validator(detail: StakingValidatorDetail, config: RenderConfig): string {
    return stringify({ ...detail, chain: ChainKind[detail.chain], validator: { ...detail.validator, chain: ChainKind[detail.validator.chain] } }, config)
  },

  operators(list: StakingOperator.List, config: RenderConfig): string {
    return stringify(
      { ...list, chain: ChainKind[list.chain], operators: list.operators.map(operator => ({ ...operator, chain: ChainKind[operator.chain] })) },
      config
    )
  },

  balances(list: StakingBalanceRecord.List, config: RenderConfig): string {
    return stringify({ ...list, chain: ChainKind[list.chain] }, config)
  },

  flows(flows: StakingFlows, config: RenderConfig): string {
    const named = (validators: StakingValidator[]) => validators.map(validator => ({ ...validator, chain: ChainKind[validator.chain] }))
    return stringify(
      {
        ...flows,
        chain: ChainKind[flows.chain],
        incoming: { ...flows.incoming, inFlight: named(flows.incoming.inFlight) },
        outgoing: { ...flows.outgoing, exiting: named(flows.outgoing.exiting) }
      },
      config
    )
  },

  rounds(list: StakingRound.List, config: RenderConfig): string {
    return stringify({ ...list, chain: ChainKind[list.chain] }, config)
  },

  submittal(submittal: StakingSubmittal, config: RenderConfig): string {
    return stringify({ ...submittal, chain: ChainKind[submittal.chain] }, config)
  },

  yield(yieldRead: StakingYield, config: RenderConfig): string {
    return stringify({ ...yieldRead, chain: ChainKind[yieldRead.chain] }, config)
  },

  summary(summary: StakingSummary, config: RenderConfig): string {
    return stringify({ ...summary, chain: ChainKind[summary.chain] }, config)
  }
}

/** A transaction with its chain by name. */
function namedTransaction(transaction: DecodedTransaction): object {
  return { ...transaction, chain: ChainKind[transaction.chain] }
}

/**
 * A value as JSON, pretty or on one line. `JSON.stringify` leaves some of the
 * characters a terminal obeys as they are; they are escaped here, which keeps
 * the value the JSON spells.
 */
function stringify(value: object, config: RenderConfig): string {
  return JSON.stringify(value, jsonUtils.bigintReplacer, config.pretty ? jsonUtils.PrettyIndent : undefined).replace(
    UnescapedControlCharacters,
    textUtils.escapeCode
  )
}
