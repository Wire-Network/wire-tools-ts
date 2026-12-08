import type { ChainKind } from "@wireio/opp-typescript-models"

import type { BeaconValidatorStatus } from "../clients/index.js"
import type { ContractReference, NativeAmount } from "./DecodedTransaction.js"
import type { StakingSource } from "./StakingSource.js"

/** Where a validator is in its life, from its key's registration to its withdrawal (identity enum). */
export enum StakingValidatorStage {
  /** Its key is registered with the pool and waits in the pool's queue to be deposited. */
  registered = "registered",
  /** Deposited to the beacon chain, which has not activated it yet. */
  deposited = "deposited",
  /** Active on the beacon chain; the pool has not recorded its activation. */
  activeUnrecorded = "activeUnrecorded",
  /** Active, its activation recorded by the pool. */
  active = "active",
  /** Exiting or exited from the beacon chain; its balance not yet withdrawn. */
  exiting = "exiting",
  /** Exited and withdrawn. */
  withdrawn = "withdrawn",
  /** Slashed, as the pool recorded it. */
  slashed = "slashed",
  /** Taken out of service by the pool: its withdrawal credentials were never proven (Ethereum KeyBondManager V4). */
  invalid = "invalid",
  /** Withdrawn from the pool's queue by its operator before a deposit. */
  unregistered = "unregistered"
}

/** One validator of a staking pool: its key, operator, stage, and the consensus layer's view of it. */
export interface StakingValidator {
  /** The chain. */
  chain: ChainKind
  /** Where it is in its life. */
  stage: StakingValidatorStage
  /** Its key's id in the pool's records (Ethereum: the hash of its public key). */
  id: string
  /** Its public key. */
  pubkey: string
  /** The operator whose bond covers it. */
  operator: ContractReference
  /** Its index on the consensus layer, once it has one. */
  index?: bigint
  /** Whether the pool recorded its index (its activation); otherwise the index, if any, is the beacon chain's. */
  indexRecorded: boolean
  /** When it was deposited. */
  depositedAt?: Date
  /** Its place in the queue it waits in, while it waits. */
  queue?: StakingValidator.QueuePosition
  /** The epoch it activated, as the pool recorded it or the beacon chain reports it. */
  activationEpoch?: bigint
  /** The epoch it exits, once set. */
  exitEpoch?: bigint
  /** The epoch its balance becomes withdrawable, once set. */
  withdrawableEpoch?: bigint
  /** Ethereum: the beacon chain's record, when a beacon node answered and knows it. */
  beacon?: StakingValidator.Beacon
}

export namespace StakingValidator {
  /** The stages in the order their validators are listed. */
  export const StageOrder: readonly StakingValidatorStage[] = [
    StakingValidatorStage.registered,
    StakingValidatorStage.deposited,
    StakingValidatorStage.activeUnrecorded,
    StakingValidatorStage.active,
    StakingValidatorStage.exiting,
    StakingValidatorStage.withdrawn,
    StakingValidatorStage.slashed,
    StakingValidatorStage.invalid,
    StakingValidatorStage.unregistered
  ]

  /** The queues a validator waits in (identity enum). */
  export enum Queue {
    /** The pool's queue of registered keys waiting for a deposit. */
    pool = "pool",
    /** The beacon chain's queue of deposits waiting to be applied. */
    beacon = "beacon"
  }

  /** A validator's place in a queue. */
  export interface QueuePosition {
    /** The queue. */
    queue: Queue
    /** Its position, 1 at the front. */
    position: number
    /** The queue's length. */
    length: number
    /** The amount queued ahead of it (the beacon queue only). */
    ahead?: NativeAmount
    /** The earliest time it can leave the queue, at the most the chain processes per epoch (the beacon queue only). */
    earliestAt?: Date
  }

  /** Ethereum: a validator as the beacon chain records it. */
  export interface Beacon {
    /** Its status. */
    status: BeaconValidatorStatus
    /** Its balance. */
    balance: NativeAmount
    /** Its effective balance (what its rewards and penalties are scaled by). */
    effectiveBalance: NativeAmount
    /** Whether it was slashed. */
    slashed: boolean
  }

  /** The validators of a pool, as read at one block. */
  export interface List extends StakingSource {
    /** The validators, in {@link StageOrder}, then by index or queue position. */
    validators: StakingValidator[]
  }
}
