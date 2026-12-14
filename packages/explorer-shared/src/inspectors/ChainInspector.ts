import { ChainKind } from "@wireio/opp-typescript-models"
import { match } from "ts-pattern"

import type { InterfaceResolver } from "../interfaces/index.js"
import type { ContractState, DecodedTransaction } from "../model/index.js"
import type { TimeWindow } from "../time/index.js"
import { ChainInspectorEVM } from "./evm/ChainInspectorEVM.js"
import { ChainInspectorSVM } from "./svm/ChainInspectorSVM.js"
import { ChainInspectorWIRE } from "./wire/ChainInspectorWIRE.js"

/** What to read for {@link ChainInspector.state}. */
export interface StateOptions {
  /**
   * Ethereum: one function call spelled `name(arg, …)`, read instead of every
   * argument-less view function. Arrays and tuples are JSON (`f([1,2],"0xab…")`).
   */
  call?: string
  /** Solana: one account to decode, instead of every account the program owns. */
  account?: string
  /** WIRE: one table to read, instead of every table in the ABI. */
  table?: string
  /** WIRE: the table scope; the contract account when omitted. */
  scope?: string
  /** The most rows / accounts to read per table / account type. */
  limit?: number
  /** Ethereum: the block to read at (default the latest). */
  block?: number
  /** Ethereum: the most view functions read at once (a whole number, at least 1; default all of them). */
  concurrency?: number
}

/** What to show for {@link ChainInspector.activity}. */
export interface ActivityOptions {
  /**
   * Addresses whose activity to show: transactions that call, are called
   * through, or emit from any of them. Empty shows every transaction
   * (Ethereum, WIRE); Solana requires at least one.
   */
  targets?: string[]
  /** Ethereum: match only the transactions sent straight to a target, and the one that deployed it. */
  directOnly?: boolean
  /**
   * Ethereum: match a transaction by where it was sent and by the contracts
   * that emitted its events, without tracing the others to find those that
   * reach a target through an inner call alone.
   */
  skipTracing?: boolean
  /** WIRE: include the implicit `sysio::onblock` transaction of every block. */
  includeOnblock?: boolean
  /**
   * Ethereum: the most requests the scan has in flight at once (blocks,
   * receipts, traces); a whole number, at least 1, default `DefaultConcurrency` (4).
   */
  concurrency?: number
  /** How often a following window polls for new blocks, in milliseconds. */
  pollIntervalMs?: number
  /**
   * How long after a following window's end the chain is still read for what
   * happened in it, in milliseconds; each chain has its own default (about how
   * late its blocks arrive).
   */
  arrivalGraceMs?: number
  /** Stops the scan and any following wait. */
  signal?: AbortSignal
}

/**
 * Reads one chain's contracts and decodes its transactions into the
 * chain-neutral model: current state, the transactions in a window of time, and
 * one transaction in full (call tree, arguments, events, errors, fees).
 */
export interface ChainInspector {
  /** The chain. */
  readonly chain: ChainKind
  /** The interfaces (and labels) decoding uses. */
  readonly interfaces: InterfaceResolver

  /**
   * A contract's current readable state.
   *
   * @param target - The contract address / program id / account name.
   * @param options - What to read.
   * @returns The state.
   */
  state(target: string, options?: StateOptions): Promise<ContractState>

  /**
   * The transactions inside a window of time, oldest first; a window that ends
   * in the future keeps yielding new transactions until it ends.
   *
   * @param window - The window.
   * @param options - Which transactions, and how to wait for new ones.
   * @returns The decoded transactions as they are found.
   */
  activity(
    window: TimeWindow,
    options?: ActivityOptions
  ): AsyncIterable<DecodedTransaction>

  /**
   * One transaction, fully decoded.
   *
   * @param id - The transaction hash / signature / id.
   * @returns The decoded transaction.
   */
  transaction(id: string): Promise<DecodedTransaction>

  /** Release the inspector's connections. */
  close(): void
}

export namespace ChainInspector {
  /** What every backend needs. */
  export interface Context {
    /** The chain's RPC endpoint (anvil / solana-test-validator / nodeop HTTP URL). */
    endpoint: string
    /** The interfaces and labels to decode with. */
    interfaces: InterfaceResolver
  }

  /** Default poll interval of a following window. */
  export const DefaultPollIntervalMs = 2_000
  /** Default rows per table / accounts per type a state read returns. */
  export const DefaultStateLimit = 20

  /**
   * The inspector of one chain.
   *
   * @param chain - The chain.
   * @param context - Endpoint and interfaces.
   * @returns The inspector.
   * @throws For a chain kind with no backend.
   */
  export function create(chain: ChainKind, context: Context): ChainInspector {
    return match(chain)
      .with(ChainKind.EVM, () => createEVM(context))
      .with(ChainKind.SVM, () => createSVM(context))
      .with(ChainKind.WIRE, () => createWIRE(context))
      .otherwise(() => {
        throw new Error(
          `ChainInspector: no inspector for chain kind ${ChainKind[chain] ?? chain}`
        )
      })
  }

  /** The Ethereum backend. */
  function createEVM(context: Context): ChainInspector {
    return new ChainInspectorEVM(context)
  }

  /** The Solana backend. */
  function createSVM(context: Context): ChainInspector {
    return new ChainInspectorSVM(context)
  }

  /** The WIRE backend. */
  function createWIRE(context: Context): ChainInspector {
    return new ChainInspectorWIRE(context)
  }
}
