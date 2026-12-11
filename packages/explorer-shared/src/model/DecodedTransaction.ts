import { ChainKind } from "@wireio/opp-typescript-models"

import type { DecodedArgument, DecodedValue } from "./DecodedValue.js"

/** A contract, program, account or wallet address, with its platform label when known. */
export interface ContractReference {
  /** The chain spelling: `0x…` (Ethereum), base58 (Solana), an account name (WIRE). */
  address: string
  /** A readable name for the address (`OPPInbound`, `liqsol_core`, `sysio.msgch`). */
  label?: string
}

/** An amount of a chain's native unit (ETH, SOL) or of a token, with its scale. */
export interface NativeAmount {
  /** The amount in base units (wei, lamports, token base units). */
  value: bigint
  /** The unit symbol (`ETH`, `SOL`, a token symbol or mint). */
  symbol: string
  /** Decimal places between the base unit and one {@link symbol}. */
  decimals: number
}

/** How a {@link DecodedCall} was entered. */
export enum CallKind {
  /** An Ethereum message call. */
  call = "call",
  /** An Ethereum `DELEGATECALL` — runs the target's code in the caller's storage. */
  delegatecall = "delegatecall",
  /** An Ethereum `STATICCALL` — a read-only call. */
  staticcall = "staticcall",
  /** An Ethereum `CALLCODE`. */
  callcode = "callcode",
  /** An Ethereum contract creation. */
  create = "create",
  /** An Ethereum `CREATE2` contract creation. */
  create2 = "create2",
  /** An Ethereum `SELFDESTRUCT`. */
  selfdestruct = "selfdestruct",
  /** A top-level Solana instruction. */
  instruction = "instruction",
  /** A Solana cross-program invocation. */
  innerInstruction = "innerInstruction",
  /** A WIRE action the transaction carries. */
  action = "action",
  /** A WIRE inline action a contract sent while running. */
  inlineAction = "inlineAction",
  /** A WIRE notification: an action's code running in a receiver other than its contract. */
  notification = "notification"
}

/** The outcome of a transaction or a call. */
export enum TransactionStatus {
  /** Executed and committed. */
  success = "success",
  /** Executed and reverted / failed; its state changes were discarded. */
  failed = "failed"
}

/** An event (Ethereum log, Anchor event) or a decoded log entry a call emitted. */
export interface DecodedEvent {
  /** The emitter. */
  emitter: ContractReference
  /** The event name; {@link DecodedEvent.UnknownName} when no interface decodes it. */
  name: string
  /** The event fields. */
  arguments: DecodedArgument[]
  /** The identifying topic / discriminator, as hex. */
  signature?: string
  /** The undecoded payload, as hex, when no interface decodes it. */
  raw?: string
}

export namespace DecodedEvent {
  /** The {@link DecodedEvent.name} of an event no known interface decodes. */
  export const UnknownName = "<unknown event>"

  /**
   * An event's argument by name.
   *
   * @param event - The event.
   * @param name - The argument's name.
   * @returns Its value; `undefined` when the event has no such argument.
   */
  export function argument(event: DecodedEvent, name: string): DecodedValue {
    return event.arguments.find(entry => entry.name === name)?.value
  }
}

/** An error a call reverted / failed with. */
export interface DecodedError {
  /** The error's name (`Error`, `Panic`, a custom error, an Anchor error code name). */
  name: string
  /** The human message (revert reason, Anchor message, panic meaning). */
  message?: string
  /** The numeric code (Anchor error number, panic code), as text. */
  code?: string
  /** The error's fields, for a custom error. */
  arguments: DecodedArgument[]
  /** The undecoded revert data, as hex. */
  raw?: string
}

/** One node of a transaction's call tree: a call, an instruction or an action. */
export interface DecodedCall {
  /** How the call was entered. */
  kind: CallKind
  /** The caller, when the chain records one per call. */
  from?: ContractReference
  /** The contract / program / account whose code ran. */
  to: ContractReference
  /** The function / instruction / action name; the raw selector when undecoded. */
  function: string
  /** The 4-byte selector / 8-byte discriminator, as hex, when the chain has one. */
  selector?: string
  /** The decoded arguments. */
  arguments: DecodedArgument[]
  /** The accounts an instruction names, by their interface names (Solana). */
  accounts: DecodedArgument[]
  /** Native value sent with the call (ETH). */
  value?: NativeAmount
  /** The decoded return values. */
  result: DecodedArgument[]
  /** The error the call reverted / failed with. */
  error?: DecodedError
  /** Events the call itself emitted, in order. */
  events: DecodedEvent[]
  /** Calls this call made, in order. */
  calls: DecodedCall[]
  /** Chain-specific facts (gas used, compute units, authorization, RAM deltas). */
  details: DecodedArgument[]
}

/** A change of one account's balance of one asset across a transaction. */
export interface BalanceChange {
  /** The account whose balance changed. */
  account: ContractReference
  /** The balance before the transaction. */
  before: NativeAmount
  /** The balance after the transaction. */
  after: NativeAmount
}

/** A transaction on any of the three chains, fully decoded into readable form. */
export interface DecodedTransaction {
  /** The chain. */
  chain: ChainKind
  /** The transaction hash (Ethereum), signature (Solana) or id (WIRE). */
  id: string
  /** The block number (Ethereum, WIRE) or slot (Solana). */
  block: number
  /** When the block was produced; absent when the node does not know (a Solana slot without a block time). */
  time?: Date
  /** Whether the transaction succeeded. */
  status: TransactionStatus
  /** The account that signed and paid. */
  sender: ContractReference
  /** The fee the sender paid in the native unit. */
  fee?: NativeAmount
  /** The top-level calls: one for Ethereum, one per instruction / action otherwise. */
  calls: DecodedCall[]
  /** The transaction-level error, when it failed. */
  error?: DecodedError
  /** Native and token balance changes (Solana). */
  balanceChanges: BalanceChange[]
  /** Chain-specific transaction facts (gas price, gas limit, CPU time, block status). */
  details: DecodedArgument[]
}

export namespace DecodedTransaction {
  /**
   * The calls whose effects a transaction kept: its call tree without any call
   * that reverted and everything inside it, and nothing at all for a failed
   * transaction. A WIRE action's `error` says only that its data does not
   * decode: nothing a WIRE transaction did is ever undone on its own, so its
   * whole tree is kept.
   *
   * @param transaction - The transaction.
   * @returns The call tree, pruned.
   */
  export function effectiveCalls(transaction: DecodedTransaction): DecodedCall[] {
    const { chain, status, calls } = transaction
    if (status === TransactionStatus.failed) return []
    return chain === ChainKind.WIRE ? calls : withoutReverted(calls)
  }

  /** The calls that did not revert, each with those of its own calls that did not. */
  function withoutReverted(calls: DecodedCall[]): DecodedCall[] {
    return calls.filter(({ error }) => error == null).map(call => ({ ...call, calls: withoutReverted(call.calls) }))
  }
}
