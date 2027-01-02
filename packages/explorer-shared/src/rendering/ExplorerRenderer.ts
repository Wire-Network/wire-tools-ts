import { defaults } from "lodash"
import { match } from "ts-pattern"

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
} from "../model/index.js"
import type { LiqEthCapture } from "../staking/index.js"
import { textUtils } from "../utils/index.js"
import { OutputFormat } from "./OutputFormat.js"
import type { ExplorerRendererBackend, RenderConfig, RenderOptions } from "./RenderOptions.js"
import { JsonExplorerRenderer } from "./renderers/JsonExplorerRenderer.js"
import { TextExplorerRenderer } from "./renderers/TextExplorerRenderer.js"

/**
 * Defaults for {@link RenderOptions}.
 *
 * @returns The default options.
 */
export function createRenderDefaultOptions(): Partial<RenderOptions> {
  return { color: false, fullValues: false, emptySlots: false, pretty: true }
}

/** ONE facade rendering explorer results in any {@link OutputFormat}; per-format backends are private. */
export namespace ExplorerRenderer {
  /**
   * Render one decoded transaction.
   *
   * @param format - Output format.
   * @param transaction - The transaction.
   * @param options - Render options.
   * @returns The rendered text.
   */
  export function transaction(
    format: OutputFormat,
    transaction: DecodedTransaction,
    options: RenderOptions = {}
  ): string {
    return backendFor(format).transaction(shown(format, transaction), resolve(options))
  }

  /**
   * Render a contract's state.
   *
   * @param format - Output format.
   * @param state - The state.
   * @param options - Render options.
   * @returns The rendered text.
   */
  export function state(
    format: OutputFormat,
    state: ContractState,
    options: RenderOptions = {}
  ): string {
    return backendFor(format).state(shown(format, state), resolve(options))
  }

  /**
   * Render a list of contracts (`wex contracts`).
   *
   * @param format - Text or JSON.
   * @param contracts - The contracts.
   * @param options - Colour (text) and indentation (JSON).
   * @returns The rendered list.
   */
  export function contracts(
    format: OutputFormat,
    contracts: RegisteredContract[],
    options: RenderOptions = {}
  ): string {
    return backendFor(format).contracts(shown(format, contracts), resolve(options))
  }

  /**
   * Render a transaction followed through OPP (`wex trace --follow`).
   *
   * @param format - Text or JSON.
   * @param trace - The transaction and its hops.
   * @param options - Colour and full values (text), indentation (JSON).
   * @returns The rendered trace.
   */
  export function trace(format: OutputFormat, trace: OppTrace, options: RenderOptions = {}): string {
    return backendFor(format).trace(shown(format, trace), resolve(options))
  }

  /**
   * Render what a liqETH capture wrote.
   *
   * @param format - The output format.
   * @param manifest - The capture's manifest.
   * @param options - How to render.
   * @returns The rendered text.
   */
  export function capture(format: OutputFormat, manifest: LiqEthCapture.Manifest, options: RenderOptions = {}): string {
    return backendFor(format).capture(shown(format, manifest), resolve(options))
  }

  /**
   * Render a pool's validators (`wex staking validators`).
   *
   * @param format - Text (a table) or JSON.
   * @param list - The validators and where they were read.
   * @param options - Colour and full values (text), indentation (JSON).
   * @returns The rendered list.
   */
  export function validators(format: OutputFormat, list: StakingValidator.List, options: RenderOptions = {}): string {
    return backendFor(format).validators(shown(format, list), resolve(options))
  }

  /**
   * Render one validator in depth (`wex staking validator`).
   *
   * @param format - Text (its facts, then tables of its events, stored balances and earnings) or JSON.
   * @param detail - The validator, its events, its stored balances and its earnings, and where they were read.
   * @param options - Colour and full values (text), indentation (JSON).
   * @returns The rendered validator.
   */
  export function validator(format: OutputFormat, detail: StakingValidatorDetail, options: RenderOptions = {}): string {
    return backendFor(format).validator(shown(format, detail), resolve(options))
  }

  /**
   * Render a pool's operators (`wex staking operators`).
   *
   * @param format - Text (a table) or JSON.
   * @param list - The operators and where they were read.
   * @param options - Colour (text), indentation (JSON).
   * @returns The rendered list.
   */
  export function operators(format: OutputFormat, list: StakingOperator.List, options: RenderOptions = {}): string {
    return backendFor(format).operators(shown(format, list), resolve(options))
  }

  /**
   * Render a balance-recording run (`wex staking record`).
   *
   * @param format - Text (a table) or JSON.
   * @param list - Each slot the run wanted, and where it read.
   * @param options - Colour (text), indentation (JSON).
   * @returns The rendered run.
   */
  export function balances(format: OutputFormat, list: StakingBalanceRecord.List, options: RenderOptions = {}): string {
    return backendFor(format).balances(shown(format, list), resolve(options))
  }

  /**
   * Render a pool's flows of funds (`wex staking flows`).
   *
   * @param format - Text (labelled amounts and tables) or JSON.
   * @param flows - Funds coming in and going out, and where they were read.
   * @param options - Colour (text), indentation (JSON).
   * @returns The rendered flows.
   */
  export function flows(format: OutputFormat, flows: StakingFlows, options: RenderOptions = {}): string {
    return backendFor(format).flows(shown(format, flows), resolve(options))
  }

  /**
   * Render a pool's yield rounds (`wex staking rounds`).
   *
   * @param format - Text (a rounds table, then each listed round's earnings table) or JSON.
   * @param list - The rounds, and where they were read.
   * @param options - Colour (text), indentation (JSON).
   * @returns The rendered rounds.
   */
  export function rounds(format: OutputFormat, list: StakingRound.List, options: RenderOptions = {}): string {
    return backendFor(format).rounds(shown(format, list), resolve(options))
  }

  /**
   * Render one round of a pool's yield oracle (`wex staking submittal`).
   *
   * @param format - Text (the round's facts and windows, then its reports and resolve calls, times in UTC) or JSON.
   * @param submittal - The round, its reports and resolves, and where it was read.
   * @param options - Colour (text), indentation (JSON).
   * @returns The rendered round.
   */
  export function submittal(format: OutputFormat, submittal: StakingSubmittal, options: RenderOptions = {}): string {
    return backendFor(format).submittal(shown(format, submittal), resolve(options))
  }

  /**
   * Render a pool's yield (`wex staking yield`).
   *
   * @param format - Text (the totals, then a table of the windows' rates) or JSON.
   * @param yieldRead - The totals and each window's rates, and where they were read.
   * @param options - Colour (text), indentation (JSON).
   * @returns The rendered yield.
   */
  export function yieldOf(format: OutputFormat, yieldRead: StakingYield, options: RenderOptions = {}): string {
    return backendFor(format).yield(shown(format, yieldRead), resolve(options))
  }

  /**
   * Render a pool's headline figures (`wex staking summary`).
   *
   * @param format - Text (labelled figures by topic) or JSON.
   * @param summary - The validators, operators, flows and yield in brief, and where they were read.
   * @param options - Colour (text), indentation (JSON).
   * @returns The rendered summary.
   */
  export function summary(format: OutputFormat, summary: StakingSummary, options: RenderOptions = {}): string {
    return backendFor(format).summary(shown(format, summary), resolve(options))
  }

  /** What a format renders of a model: text goes to a terminal, so the control characters chain data holds are escaped. */
  function shown<T>(format: OutputFormat, model: T): T {
    return match(format)
      .with(OutputFormat.text, () => textUtils.printable(model))
      .with(OutputFormat.json, () => model)
      .exhaustive()
  }

  /** Options over their defaults. */
  function resolve(options: RenderOptions): RenderConfig {
    return defaults({ ...options }, createRenderDefaultOptions()) as RenderConfig
  }

  /** The private backend of a format. */
  function backendFor(format: OutputFormat): ExplorerRendererBackend {
    return match(format)
      .with(OutputFormat.text, () => TextExplorerRenderer)
      .with(OutputFormat.json, () => JsonExplorerRenderer)
      .exhaustive()
  }
}
