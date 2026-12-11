import { ChainKind } from "@wireio/opp-typescript-models"
import { ethers } from "ethers"
import { match, P } from "ts-pattern"

import type {
  ContractReference,
  ContractState,
  DecodedArgument,
  DecodedCall,
  DecodedError,
  DecodedEvent,
  DecodedTransaction,
  DecodedValue
} from "../model/index.js"

/** One labelled address. */
export interface AddressBookEntry {
  /** The chain. */
  chain: ChainKind
  /** The address in its display spelling. */
  address: string
  /** The label. */
  label: string
}

/**
 * Readable labels for addresses on the three chains, so a rendered transaction
 * names `OPPInbound` or `sysio.msgch` instead of a bare address. Ethereum
 * addresses match case-insensitively and display checksummed; Solana and WIRE
 * addresses match exactly.
 */
export class AddressBook {
  private readonly entries = new Map<string, AddressBookEntry>()

  /**
   * Label an address, replacing any earlier label.
   *
   * @param chain - The chain.
   * @param address - The address.
   * @param label - The label.
   * @returns This book.
   */
  set(chain: ChainKind, address: string, label: string): this {
    this.entries.set(AddressBook.key(chain, address), {
      chain,
      address: AddressBook.display(chain, address),
      label
    })
    return this
  }

  /**
   * Label an address only when it has no label yet.
   *
   * @param chain - The chain.
   * @param address - The address.
   * @param label - The label.
   * @returns This book.
   */
  setDefault(chain: ChainKind, address: string, label: string): this {
    return this.label(chain, address) == null
      ? this.set(chain, address, label)
      : this
  }

  /**
   * The label of an address.
   *
   * @param chain - The chain.
   * @param address - The address.
   * @returns The label, or `undefined` when it has none.
   */
  label(chain: ChainKind, address: string): string {
    return this.entries.get(AddressBook.key(chain, address))?.label
  }

  /**
   * An address as a {@link ContractReference}, labelled when the book knows it.
   *
   * @param chain - The chain.
   * @param address - The address.
   * @returns The reference, in display spelling.
   */
  reference(chain: ChainKind, address: string): ContractReference {
    const label = this.label(chain, address)
    return {
      address: AddressBook.display(chain, address),
      ...(label != null && { label })
    }
  }

  /**
   * The label of a decoded value: a string the book knows by a name other than
   * the string itself. Numbers, records, lists, unknown addresses and accounts
   * named after themselves (WIRE) have none.
   *
   * @param chain - The chain the value belongs to.
   * @param value - The value.
   * @returns The label, or `undefined`.
   */
  valueLabel(chain: ChainKind, value: DecodedValue): string {
    return match(value as unknown)
      .with(P.string, text => {
        const label = this.label(chain, text)
        return label === text ? undefined : label
      })
      .otherwise(() => undefined)
  }

  /**
   * Arguments with the label of each value the book knows; an argument that
   * already carries a label keeps it.
   *
   * @param chain - The chain the arguments belong to.
   * @param args - The arguments.
   * @returns The labelled arguments (unknown ones unchanged).
   */
  labelArguments(chain: ChainKind, args: DecodedArgument[]): DecodedArgument[] {
    return args.map(argument => {
      const { label = this.valueLabel(chain, argument.value) } = argument
      return label == null ? argument : { ...argument, label }
    })
  }

  /**
   * A transaction whose argument values are labelled wherever the book knows
   * them: every call's arguments, accounts and results, its events' fields and
   * its errors' fields, through the whole call tree.
   *
   * @param transaction - The decoded transaction.
   * @returns A labelled copy.
   */
  labelTransaction(transaction: DecodedTransaction): DecodedTransaction {
    const { chain, error } = transaction
    return {
      ...transaction,
      calls: transaction.calls.map(call => this.labelCall(chain, call)),
      ...(error != null && { error: this.labelError(chain, error) })
    }
  }

  /**
   * A state whose entry values are labelled where the book knows them (a view
   * that returns an address, for example).
   *
   * @param state - The state.
   * @returns A labelled copy.
   */
  labelState(state: ContractState): ContractState {
    return {
      ...state,
      entries: state.entries.map(entry => {
        const { value, label = value == null ? undefined : this.valueLabel(state.chain, value) } = entry
        return label == null ? entry : { ...entry, label }
      })
    }
  }

  /** A call and its sub-calls, labelled. */
  private labelCall(chain: ChainKind, call: DecodedCall): DecodedCall {
    const { error } = call
    return {
      ...call,
      arguments: this.labelArguments(chain, call.arguments),
      accounts: this.labelArguments(chain, call.accounts),
      result: this.labelArguments(chain, call.result),
      ...(error != null && { error: this.labelError(chain, error) }),
      events: call.events.map(event => this.labelEvent(chain, event)),
      calls: call.calls.map(child => this.labelCall(chain, child))
    }
  }

  /** An event's fields, labelled. */
  private labelEvent(chain: ChainKind, event: DecodedEvent): DecodedEvent {
    return { ...event, arguments: this.labelArguments(chain, event.arguments) }
  }

  /** An error's fields, labelled. */
  private labelError(chain: ChainKind, error: DecodedError): DecodedError {
    return { ...error, arguments: this.labelArguments(chain, error.arguments) }
  }

  /**
   * Every labelled address, optionally of one chain, in insertion order.
   *
   * @param chain - Only this chain's entries, when given.
   * @returns The entries.
   */
  list(chain?: ChainKind): AddressBookEntry[] {
    return Array.from(this.entries.values()).filter(
      entry => chain == null || entry.chain === chain
    )
  }
}

export namespace AddressBook {
  /** Separator between the chain and the address in a lookup key. */
  export const KeySeparator = ":"
  /**
   * Separator between the parts of a qualified label: an owner and what of it
   * an address is (`liqsol_core:global_state`, `SyndicationPool:implementation`,
   * `mint:LIQSOL`, `precompile:modexp`).
   */
  export const LabelSeparator = ":"

  /**
   * A qualified label from its parts.
   *
   * @param parts - The owner first, then what of it the address is.
   * @returns The parts joined by {@link LabelSeparator}.
   */
  export function joinLabel(...parts: string[]): string {
    return parts.join(LabelSeparator)
  }

  /**
   * The lookup key of an address: Ethereum addresses lower-cased, others exact.
   *
   * @param chain - The chain.
   * @param address - The address.
   * @returns The key.
   */
  export function key(chain: ChainKind, address: string): string {
    return `${chain}${KeySeparator}${normalize(chain, address)}`
  }

  /**
   * The comparable spelling of an address: lower-case for Ethereum, exact otherwise.
   *
   * @param chain - The chain.
   * @param address - The address.
   * @returns The normalized address.
   */
  export function normalize(chain: ChainKind, address: string): string {
    return chain === ChainKind.EVM ? address.toLowerCase() : address
  }

  /**
   * The display spelling of an address: checksummed for a valid Ethereum
   * address, exact otherwise.
   *
   * @param chain - The chain.
   * @param address - The address.
   * @returns The display spelling.
   */
  export function display(chain: ChainKind, address: string): string {
    return match(chain)
      .with(ChainKind.EVM, () =>
        ethers.isAddress(address) ? ethers.getAddress(address) : address
      )
      .otherwise(() => address)
  }
}
