import type {
  RegisteredContract,
  ContractState,
  DecodedTransaction,
  OppTrace,
  StakingBalanceRecord,
  StakingFlows,
  StakingRound,
  StakingSubmittal,
  StakingOperator,
  StakingSummary,
  StakingValidator,
  StakingValidatorDetail,
  StakingYield
} from "../model/index.js"
import type { LiqEthCapture } from "../staking/index.js"
import type { OutputFormat } from "./OutputFormat.js"

/** How to render. */
export interface RenderOptions {
  /** Text: colour the output (ANSI). */
  color?: boolean
  /** Text: print long byte values in full instead of shortened. */
  fullValues?: boolean
  /**
   * Text: print every slot of the lists in a contract's state, empty ones
   * included. Otherwise only the used slots print, each with its position, and
   * the empty ones are counted (`ListSlots` defines empty). Transactions and JSON always
   * carry every element.
   */
  emptySlots?: boolean
  /** JSON: indent each document; otherwise one document per line. */
  pretty?: boolean
}

/** {@link RenderOptions} with every member resolved. */
export interface RenderConfig extends Required<RenderOptions> {}

/** A format backend (implemented privately per format). */
export interface ExplorerRendererBackend {
  /** The format it renders. */
  readonly format: OutputFormat
  /**
   * Render one decoded transaction.
   *
   * @param transaction - The transaction.
   * @param config - Resolved options.
   * @returns The text.
   */
  transaction(transaction: DecodedTransaction, config: RenderConfig): string
  /**
   * Render a contract's state.
   *
   * @param state - The state.
   * @param config - Resolved options.
   * @returns The text.
   */
  state(state: ContractState, config: RenderConfig): string
  /**
   * Render a list of contracts.
   * @param contracts - The contracts, grouped by chain in their order.
   * @param config - Resolved options.
   * @returns The text.
   */
  contracts(contracts: RegisteredContract[], config: RenderConfig): string
  /**
   * Render a transaction followed through OPP.
   * @param trace - The transaction and its hops.
   * @param config - Resolved options.
   * @returns The text.
   */
  trace(trace: OppTrace, config: RenderConfig): string
  /**
   * Render what a liqETH capture wrote.
   * @param manifest - The capture's manifest.
   * @param config - Resolved options.
   * @returns The text.
   */
  capture(manifest: LiqEthCapture.Manifest, config: RenderConfig): string
  /**
   * Render a pool's validators.
   * @param list - The validators and where they were read.
   * @param config - Resolved options.
   * @returns The text.
   */
  validators(list: StakingValidator.List, config: RenderConfig): string
  /**
   * Render one validator in depth.
   * @param detail - The validator, its events, its stored balances and its earnings, and where they were read.
   * @param config - Resolved options.
   * @returns The text.
   */
  validator(detail: StakingValidatorDetail, config: RenderConfig): string
  /**
   * Render a pool's operators.
   * @param list - The operators and where they were read.
   * @param config - Resolved options.
   * @returns The text.
   */
  operators(list: StakingOperator.List, config: RenderConfig): string
  /**
   * Render a balance-recording run.
   * @param list - Each slot it wanted and where it read.
   * @param config - Resolved options.
   * @returns The text.
   */
  balances(list: StakingBalanceRecord.List, config: RenderConfig): string
  /**
   * Render a pool's flows of funds.
   *
   * @param flows - Funds coming in and going out, and where they were read.
   * @param config - Resolved options.
   * @returns The text.
   */
  flows(flows: StakingFlows, config: RenderConfig): string
  /**
   * Render a pool's yield rounds.
   *
   * @param list - The rounds, and where they were read.
   * @param config - Resolved options.
   * @returns The text.
   */
  rounds(list: StakingRound.List, config: RenderConfig): string
  /**
   * Render one round of a pool's yield oracle.
   *
   * @param submittal - The round, its reports and resolves, and where it was read.
   * @param config - Resolved options.
   * @returns The text.
   */
  submittal(submittal: StakingSubmittal, config: RenderConfig): string
  /**
   * Render a pool's yield.
   *
   * @param yieldRead - The totals and each window's rates, and where they were read.
   * @param config - Resolved options.
   * @returns The text.
   */
  yield(yieldRead: StakingYield, config: RenderConfig): string
  /**
   * Render a pool's headline figures.
   *
   * @param summary - The validators, operators, flows and yield in brief, and where they were read.
   * @param config - Resolved options.
   * @returns The text.
   */
  summary(summary: StakingSummary, config: RenderConfig): string
}
