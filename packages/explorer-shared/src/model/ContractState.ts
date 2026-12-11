import type { ChainKind } from "@wireio/opp-typescript-models"

import type { ContractReference, DecodedError } from "./DecodedTransaction.js"
import { DecodedValue } from "./DecodedValue.js"

/** What a {@link StateEntry} was read from. */
export enum StateEntryKind {
  /** An Ethereum view / pure function result. */
  view = "view",
  /** A Solana program-owned account decoded with the program's IDL. */
  account = "account",
  /** A WIRE contract table's rows. */
  table = "table"
}

/** One readable piece of a contract's current state. */
export interface StateEntry {
  /** What the entry was read from. */
  kind: StateEntryKind
  /** The view function, the account type, or the table name. */
  name: string
  /** The account address (Solana) or the table scope (WIRE), when it has one. */
  address?: string
  /** The decoded value: a view's result, an account's fields, a table's rows. */
  value?: DecodedValue
  /** The readable name of the value, when it is an address the address book knows by another name. */
  label?: string
  /** Why the entry could not be read. */
  error?: DecodedError
}

export namespace StateEntry {
  /**
   * An entry's value as a whole number.
   *
   * @param entry - The entry, if one was read.
   * @returns The value; `undefined` when no entry was read, it failed, or its value is not a number.
   */
  export function bigintOf(entry: StateEntry): bigint {
    return entry == null || entry.error != null ? undefined : DecodedValue.toBigInt(entry.value)
  }
}

/** A contract's current readable state, read at one block / slot. */
export interface ContractState {
  /** The chain. */
  chain: ChainKind
  /** The contract / program / account read. */
  target: ContractReference
  /** The block (Ethereum, WIRE) or slot (Solana) the state was read at. */
  block: number
  /** The readable entries, in interface order. */
  entries: StateEntry[]
}
