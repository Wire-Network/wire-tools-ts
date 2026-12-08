import { defaults } from "lodash"
import { match } from "ts-pattern"

import type {
  RegisteredContract,
  ContractState,
  DecodedTransaction,
  OppTrace,
  StakingBalanceRecord,
  StakingOperator,
  StakingValidator
} from "../model/index.js"
import type { LiqEthCapture } from "../staking/index.js"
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
    return backendFor(format).transaction(transaction, resolve(options))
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
    return backendFor(format).state(state, resolve(options))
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
    return backendFor(format).contracts(contracts, resolve(options))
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
    return backendFor(format).trace(trace, resolve(options))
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
    return backendFor(format).capture(manifest, resolve(options))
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
    return backendFor(format).validators(list, resolve(options))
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
    return backendFor(format).operators(list, resolve(options))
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
    return backendFor(format).balances(list, resolve(options))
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
