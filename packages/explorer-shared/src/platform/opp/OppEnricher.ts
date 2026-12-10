import Assert from "node:assert"

import { Either } from "@3fv/prelude-ts"
import { OutpostChainCodename, OutpostChainCodenames, type PerOutpostChain } from "@wireio/cluster-tool-shared"
import { AttestationType, ChainKind } from "@wireio/opp-typescript-models"
import { SlugName, SysioContracts } from "@wireio/sdk-core"
import { getLogger, getValue } from "@wireio/shared"
import { identity } from "lodash"
import { match, P } from "ts-pattern"

import {
  DecodedTransaction,
  type DecodedArgument,
  type DecodedCall,
  type DecodedEnrichment,
  type DecodedEvent,
  type DecodedValue
} from "../../model/index.js"
import type { OppPayload } from "./OppPayload.js"
import { OppPayloadKind, OppPayloadRules, type OppPayloadRule } from "./OppPayloadRule.js"
import { OppValue } from "./OppValue.js"

const log = getLogger(__filename)

/**
 * Decodes the OPP payloads a transaction carries as opaque bytes — envelopes,
 * messages and attestations in the arguments of the members
 * {@link OppPayloadRules} names — and attaches each as the argument's
 * `enrichment`. Everything else is returned unchanged.
 */
export namespace OppEnricher {
  /** Hex digits, optionally `0x`-prefixed: how byte arguments arrive on every chain. */
  export const HexPattern = /^(0x)?((?:[0-9a-f]{2})*)$/i

  /** The chain each outpost chain's codename stands for. */
  export const OutpostChainKinds: Readonly<PerOutpostChain<ChainKind>> = {
    [OutpostChainCodename.ETHEREUM]: ChainKind.EVM,
    [OutpostChainCodename.SOLANA]: ChainKind.SVM
  }

  /** A decimal integer spelled as text. */
  export const DecimalPattern = /^\d+$/

  /**
   * The transaction with its OPP payload arguments decoded.
   *
   * @param transaction - A decoded transaction.
   * @param rules - The payload locations (default {@link OppPayloadRules}).
   * @returns A copy whose matching call and event arguments carry an `enrichment`.
   */
  export function enrich(
    transaction: DecodedTransaction,
    rules: readonly OppPayloadRule[] = OppPayloadRules
  ): DecodedTransaction {
    const chainRules = rules.filter(rule => rule.chain === transaction.chain)
    return chainRules.length === 0
      ? transaction
      : { ...transaction, calls: transaction.calls.map(call => enrichCall(call, chainRules)) }
  }

  /**
   * Every OPP payload a transaction really moved, undecoded, in call-tree order:
   * each call's own arguments, then its events', then its nested calls'. A
   * reverted call, and everything inside it, moved nothing.
   * @param transaction - A decoded transaction.
   * @param rules - The payload locations (default {@link OppPayloadRules}).
   * @returns The payloads, each with its carrying member's arguments.
   */
  export function payloads(
    transaction: DecodedTransaction,
    rules: readonly OppPayloadRule[] = OppPayloadRules
  ): OppPayload[] {
    const chainRules = rules.filter(rule => rule.chain === transaction.chain)
    return DecodedTransaction.effectiveCalls(transaction).flatMap(call => callPayloads(call, chainRules))
  }

  /** The payloads of a call and everything inside it. */
  function callPayloads(call: DecodedCall, rules: readonly OppPayloadRule[]): OppPayload[] {
    return [
      ...memberPayloads(call.function, call.arguments, rules),
      ...call.events.flatMap(event => memberPayloads(event.name, event.arguments, rules)),
      ...call.calls.flatMap(child => callPayloads(child, rules))
    ]
  }

  /** The payloads among one member's arguments. */
  function memberPayloads(member: string, argumentList: DecodedArgument[], rules: readonly OppPayloadRule[]): OppPayload[] {
    return rules
      .filter(rule => rule.member === member && argumentList.some(({ name }) => name === rule.argument))
      .map(rule => ({ rule, arguments: argumentList }))
  }

  /** A call and everything inside it, enriched. */
  function enrichCall(call: DecodedCall, rules: readonly OppPayloadRule[]): DecodedCall {
    return {
      ...call,
      arguments: enrichArguments(call.function, call.arguments, rules),
      events: call.events.map(event => enrichEvent(event, rules)),
      calls: call.calls.map(child => enrichCall(child, rules))
    }
  }

  /** An event's arguments, enriched. */
  function enrichEvent(event: DecodedEvent, rules: readonly OppPayloadRule[]): DecodedEvent {
    return { ...event, arguments: enrichArguments(event.name, event.arguments, rules) }
  }

  /** The arguments of one member, each enriched when a rule names it. */
  function enrichArguments(
    member: string,
    argumentList: DecodedArgument[],
    rules: readonly OppPayloadRule[]
  ): DecodedArgument[] {
    const memberRules = rules.filter(rule => rule.member === member)
    return memberRules.length === 0
      ? argumentList
      : argumentList.map(argument => {
          const rule = memberRules.find(candidate => candidate.argument === argument.name),
            enrichment = rule == null ? undefined : decodePayload(rule, argument, argumentList)
          return enrichment == null ? argument : { ...argument, enrichment }
        })
  }

  /**
   * The payload one rule names, decoded; `undefined` when it is not decodable:
   * a chunk that is not the whole envelope, or a value that is not the
   * expected payload (logged at debug).
   */
  function decodePayload(
    rule: OppPayloadRule,
    argument: DecodedArgument,
    argumentList: DecodedArgument[]
  ): DecodedEnrichment {
    const sibling = (name: string) => argumentList.find(candidate => candidate.name === name)?.value,
      whole =
        rule.kind !== OppPayloadKind.envelopeChunk ||
        getValue(() => bytesOf(argument.value).length === Number(sibling(rule.totalBytesArgument)), false)
    if (!whole) return undefined
    return Either.try(() =>
      match(rule.kind)
        .with(P.union(OppPayloadKind.envelope, OppPayloadKind.envelopeChunk), () =>
          OppValue.envelope(bytesOf(argument.value))
        )
        .with(OppPayloadKind.message, () => OppValue.message(bytesOf(argument.value)))
        .with(OppPayloadKind.messageList, () =>
          OppValue.messages((argument.value as DecodedValue[]).map(bytesOf))
        )
        .with(OppPayloadKind.attestation, () =>
          OppValue.attestation(attestationTypeOf(sibling(rule.typeArgument)), bytesOf(argument.value))
        )
        .exhaustive()
    ).match({
      Left: error => {
        log.debug(`[explorer] ${rule.member}(${rule.argument}) is not a decodable OPP payload: ${error.message}`)
        return undefined
      },
      Right: identity
    })
  }

  /**
   * A byte argument's bytes. Every chain's decoder renders bytes as hex
   * (Ethereum and Solana with `0x`, a WIRE node's `params` without).
   *
   * @param value - The argument's decoded value.
   * @returns The bytes.
   * @throws When the value is not a hex string.
   */
  export function bytesOf(value: DecodedValue): Uint8Array {
    const hex = match(value as unknown)
      .with(P.string.regex(HexPattern), text => HexPattern.exec(text)[2])
      .otherwise(other => {
        throw new Error(`not a hex byte string: ${String(other)}`)
      })
    return new Uint8Array(Buffer.from(hex, "hex"))
  }

  /**
   * An attestation type argument as the proto `AttestationType`: a number as
   * it is, a WIRE ABI spelling (`ATTESTATION_TYPE_SYNDICATE_LIQ`) bridged by
   * value through the generated `sysio.msgch` ABI enum.
   *
   * @param value - The type argument's decoded value.
   * @returns The attestation type.
   * @throws When the value names no attestation type.
   */
  export function attestationTypeOf(value: DecodedValue): AttestationType {
    const type = match(value as unknown)
      .with(P.union(P.number, P.bigint), Number)
      .with(P.string.regex(DecimalPattern), Number)
      .with(P.string, spelling => SysioContracts.SysioMsgchAttestationtype[spelling as keyof typeof SysioContracts.SysioMsgchAttestationtype])
      .otherwise(() => undefined)
    Assert.ok(type != null && AttestationType[type] != null, `not an attestation type: ${String(value)}`)
    return type as AttestationType
  }

  /**
   * A `sysio.chains` code as the chain it stands for.
   *
   * @param value - The code argument's decoded value, a packed number.
   * @returns The chain; `undefined` for any other value.
   */
  export function outpostChainOf(value: DecodedValue): ChainKind {
    const code = match(value as unknown)
      .with(P.union(P.number, P.bigint), Number)
      .with(P.string.regex(DecimalPattern), Number)
      .otherwise(() => undefined)
    return OutpostChainKinds[OutpostChainCodenames.find(codename => SlugName.from(codename) === code)]
  }
}
