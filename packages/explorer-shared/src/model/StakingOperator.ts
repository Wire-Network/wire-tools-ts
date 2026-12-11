import type { ChainKind } from "@wireio/opp-typescript-models"

import type { ContractReference, NativeAmount } from "./DecodedTransaction.js"
import type { StakingSource } from "./StakingSource.js"
import type { StakingValidatorStage } from "./StakingValidator.js"

/** Whether an operator can register another key, and why (identity enum). */
export enum StakingOperatorVerdict {
  /** Its bond covers at least one more key. */
  spare = "spare",
  /** Its keys reserve all of its bond. */
  fullyReserved = "fullyReserved",
  /** It owes penalties, which block a new key. */
  penaltiesOutstanding = "penaltiesOutstanding",
  /** Its purse holds fewer shares than its bond records. */
  purseShortfall = "purseShortfall",
  /** It has never bonded (it has no purse). */
  notBonded = "notBonded",
  /** Its capacity could not be read. */
  unreadable = "unreadable"
}

/** Ethereum: one operator of a staking pool and the bond that covers its keys. */
export interface StakingOperator {
  /** The chain. */
  chain: ChainKind
  /** The operator. */
  operator: ContractReference
  /** Its bond, in the pool's token. */
  bond: NativeAmount
  /** The part of its bond its keys reserve. */
  reserved: NativeAmount
  /** Keys its bond covers beyond the reserved ones, as the pool counts them. */
  spareKeys: number
  /** Penalties it owes. */
  penalties: NativeAmount
  /** Deposit fees recorded against its bond. */
  depositFees: NativeAmount
  /** The purse that holds its bond, once it has bonded. */
  purse?: ContractReference
  /** Its keys, counted by stage. */
  keys: Partial<Record<StakingValidatorStage, number>>
  /** Whether it can register another key now. */
  canAddKey: boolean
  /** Why it can or cannot. */
  verdict: StakingOperatorVerdict
  /** The error its capacity read reverted with, when {@link verdict} is {@link StakingOperatorVerdict.unreadable}. */
  error?: string
}

export namespace StakingOperator {
  /** The operators of a pool, as read at one block. */
  export interface List extends StakingSource {
    /** The operators, those that can add a key first, then by label. */
    operators: StakingOperator[]
  }
}
