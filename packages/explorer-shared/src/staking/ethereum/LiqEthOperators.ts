import { ChainKind } from "@wireio/opp-typescript-models"
import { ethers } from "ethers"
import { countBy, sortBy } from "lodash"
import { match } from "ts-pattern"

import { AddressBook } from "../../interfaces/index.js"
import {
  DecodedValue,
  StakingOperatorVerdict,
  type DecodedValueRecord,
  type StakingOperator,
  type StakingValidator,
  type StateEntry
} from "../../model/index.js"
import { unitUtils } from "../../utils/index.js"
import { LiqEthDiscovery } from "./LiqEthDiscovery.js"

/**
 * A liqETH deployment's operators as {@link StakingOperator}s: each one's bond,
 * the part its keys reserve, the keys its bond covers beyond those, and whether
 * it can register another key — checked in the order `registerKey` checks:
 * a purse, the purse's shares, penalties, then spare capacity (the contract's
 * own count, never this module's division of bond by the per-key amount). Pure:
 * the reads happen elsewhere.
 */
export namespace LiqEthOperators {
  /** KeyBondManager's record of an operator (bond shares, penalties, deposit fees, purse). */
  export const OperatorFunction = "ops"
  /** KeyBondManager's bond of an operator, in tokens. */
  export const BondTokensFunction = "bondTokensOf"
  /** KeyBondManager's bond an operator's keys reserve (reverts for an operator that never bonded). */
  export const ReservedFunction = "reservedBond"
  /** KeyBondManager's count of keys an operator's bond covers beyond its reserved ones. */
  export const SpareFunction = "excessKeyBondedCapacity"
  /** The revert of a spare-capacity read whose purse holds fewer shares than the bond. */
  export const PurseShortfallError = "LIQETH_OperatorPurseShortfall"
  /** The revert of a spare-capacity read for an operator with no purse. */
  export const NotInitializedError = "LIQETH_OperatorNotInitialized"
  /** The pool token's symbol when the token does not say. */
  export const DefaultTokenSymbol = "liqETH"

  /** One operator as KeyBondManager records it. */
  export interface OperatorRead {
    /** The operator. */
    address: string
    /** `ops(operator)`. */
    record: StateEntry
    /** `bondTokensOf(operator)`. */
    bondTokens: StateEntry
    /** `reservedBond(operator)`; not read for an operator without a purse. */
    reserved?: StateEntry
    /** `excessKeyBondedCapacity(operator)`. */
    spare: StateEntry
  }

  /** What the operators are built from. */
  export interface Inputs {
    /** Every operator. */
    operators: OperatorRead[]
    /** Every validator (its operator's keys are counted by stage). */
    validators: StakingValidator[]
    /** Labels the operators and purses. */
    addressBook: AddressBook
    /** The pool token's symbol. */
    tokenSymbol: string
  }

  /** An operator's verdict. */
  export interface Verdict {
    /** Why it can or cannot add a key. */
    verdict: StakingOperatorVerdict
    /** The revert of the capacity read, when it is unreadable. */
    error?: string
  }

  /**
   * The operators.
   *
   * @param inputs - The operators' records, the validators and the labels.
   * @returns The operators: those that can add a key first, then by label or address.
   */
  export function build(inputs: Inputs): StakingOperator[] {
    const operators = inputs.operators.map(read => operatorOf(read, inputs))
    return sortBy(operators, [operator => (operator.canAddKey ? 0 : 1), operator => (operator.operator.label ?? operator.operator.address).toLowerCase()])
  }

  /**
   * Whether an operator record names a purse: one without has never bonded,
   * and `reservedBond` reverts for it.
   *
   * @param record - `ops(operator)`.
   * @returns `true` when the purse is set.
   */
  export function hasPurse(record: StateEntry): boolean {
    const purse = LiqEthDiscovery.isRecord(record?.value) ? (record.value as DecodedValueRecord).purse : undefined
    return typeof purse === "string" && purse !== ethers.ZeroAddress
  }

  /**
   * Whether an operator can add a key, and why.
   *
   * @param read - Its records.
   * @returns The verdict.
   */
  export function verdictOf(read: OperatorRead): Verdict {
    const record = LiqEthDiscovery.isRecord(read.record?.value) ? (read.record.value as DecodedValueRecord) : undefined,
      spareError = read.spare?.error?.name
    return match({
      noPurse: !hasPurse(read.record) || spareError === NotInitializedError,
      shortfall: spareError === PurseShortfallError,
      unreadable: read.spare == null || read.spare.error != null,
      penalties: (DecodedValue.toBigInt(record?.penalties) ?? 0n) > 0n,
      spare: (DecodedValue.toBigInt(read.spare?.value) ?? 0n) > 0n
    })
      .with({ noPurse: true }, () => ({ verdict: StakingOperatorVerdict.notBonded }))
      .with({ shortfall: true }, () => ({ verdict: StakingOperatorVerdict.purseShortfall }))
      .with({ unreadable: true }, () => ({
        verdict: StakingOperatorVerdict.unreadable,
        error: read.spare?.error?.name ?? read.spare?.error?.message ?? `${SpareFunction} was not read`
      }))
      .with({ penalties: true }, () => ({ verdict: StakingOperatorVerdict.penaltiesOutstanding }))
      .with({ spare: true }, () => ({ verdict: StakingOperatorVerdict.spare }))
      .otherwise(() => ({ verdict: StakingOperatorVerdict.fullyReserved }))
  }

  /** One operator. */
  function operatorOf(read: OperatorRead, inputs: Inputs): StakingOperator {
    const record = LiqEthDiscovery.isRecord(read.record?.value) ? (read.record.value as DecodedValueRecord) : {},
      purse = record.purse as string,
      { verdict, error } = verdictOf(read),
      address = ethers.getAddress(read.address),
      token = (value: DecodedValue) => unitUtils.token(DecodedValue.toBigInt(value) ?? 0n, inputs.tokenSymbol),
      keys = countBy(
        inputs.validators.filter(
          validator => AddressBook.normalize(ChainKind.EVM, validator.operator.address) === AddressBook.normalize(ChainKind.EVM, address)
        ),
        validator => validator.stage
      )
    return {
      chain: ChainKind.EVM,
      operator: inputs.addressBook.reference(ChainKind.EVM, address),
      bond: token(read.bondTokens?.value),
      reserved: token(read.reserved?.value),
      spareKeys: Number(DecodedValue.toBigInt(read.spare?.value) ?? 0n),
      penalties: token(record.penalties),
      depositFees: token(record.depositFees),
      ...(hasPurse(read.record) && { purse: inputs.addressBook.reference(ChainKind.EVM, purse) }),
      keys,
      canAddKey: verdict === StakingOperatorVerdict.spare,
      verdict,
      ...(error != null && { error })
    }
  }
}
