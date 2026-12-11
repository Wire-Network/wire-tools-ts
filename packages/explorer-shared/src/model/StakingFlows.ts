import type { ContractReference, NativeAmount } from "./DecodedTransaction.js"
import type { StakingSource } from "./StakingSource.js"
import type { StakingValidator } from "./StakingValidator.js"

/** Where a validator's top-up is (identity enum). */
export enum StakingTopUpState {
  /** Ethereum StakingModule V3: queued for the yield oracle, which has not counted it yet. */
  queued = "queued",
  /** Ethereum StakingModule V3: counted by a finalized yield round. */
  counted = "counted",
  /** Ethereum StakingModule V4: sent, but younger than the landing time the yield oracle waits for. */
  landing = "landing",
  /** Ethereum StakingModule V4: old enough for the yield oracle to count. */
  landed = "landed"
}

/** What an exit request asks the consensus layer for (identity enum). */
export enum StakingExitKind {
  /** The validator's whole balance: it leaves the validator set. */
  full = "full",
  /** Part of the balance above the activation balance; the validator stays. */
  partial = "partial"
}

/** Where a user's withdrawal request is (identity enum). */
export enum StakingWithdrawalState {
  /** Its delay has not passed. */
  waiting = "waiting",
  /** Ready, and the queue holds enough ETH for it (counting the requests before it). */
  claimable = "claimable",
  /** Ready, but the queue does not yet hold enough ETH for it. */
  awaitingFunds = "awaitingFunds"
}

/**
 * Funds coming into a staking pool and going out of it, as read at one block:
 * what waits to be staked, what is on its way to the consensus layer, the
 * validators' top-ups and exits, and the users' withdrawal requests.
 */
export interface StakingFlows extends StakingSource {
  /** Funds coming in. */
  incoming: StakingFlows.Incoming
  /** Funds going out. */
  outgoing: StakingFlows.Outgoing
}

export namespace StakingFlows {
  /** A validator named by its key and, once it has one, its consensus-layer index. */
  export interface ValidatorReference {
    /** Its public key. */
    pubkey: string
    /** Its index, when the pool's validators include the key and it has one. */
    index?: bigint
  }

  /** Funds coming in: waiting to be staked, or on their way to the consensus layer. */
  export interface Incoming {
    /** ETH set aside for new validators' deposits. */
    depositReserve: NativeAmount
    /** ETH the pool holds beyond the reserve, which top-ups draw on. */
    stakeBuffer: NativeAmount
    /** One new validator's deposit. */
    depositAmount: NativeAmount
    /** Keys waiting in the pool's queue for a deposit. */
    pendingKeys: number
    /** How many of those keys the reserve can deposit now. */
    fundableKeys: number
    /** Deposited validators the consensus layer has not activated, with their place in its queue. */
    inFlight: StakingValidator[]
    /** Their deposits, together. */
    inFlightAmount: NativeAmount
  }

  /** One top-up of a validator: ETH added to a validator already running. */
  export interface TopUp {
    /** The validator. */
    validator: ValidatorReference
    /** The ETH added. */
    amount: NativeAmount
    /** When it was sent. */
    time: Date
    /** The transaction that sent it. */
    transaction: string
    /** Where it is. */
    state: StakingTopUpState
  }

  /** One exit request the pool sent for a validator. */
  export interface ExitRequest {
    /** The validator. */
    validator: ValidatorReference
    /** Whole or part. */
    kind: StakingExitKind
    /** The amount asked for (a partial exit only). */
    amount?: NativeAmount
    /** When it was sent. */
    time: Date
    /** The transaction that sent it. */
    transaction: string
  }

  /** One user withdrawal request not yet claimed. */
  export interface WithdrawalRequest {
    /** Its id. */
    id: bigint
    /** Who holds it. */
    owner: ContractReference
    /** The ETH it pays. */
    amount: NativeAmount
    /** When its delay passes. */
    readyAt: Date
    /** Where it is. */
    state: StakingWithdrawalState
  }

  /** The users' withdrawal queue. */
  export interface Withdrawals {
    /** The requests not yet claimed, by id. */
    requests: WithdrawalRequest[]
    /** How many requests were claimed. */
    claimed: number
    /** The ETH the queue holds to pay them. */
    covered: NativeAmount
    /** The ETH it still needs. */
    needed: NativeAmount
  }

  /** Funds going out: into validators, out of them, and to users. */
  export interface Outgoing {
    /** Every top-up, oldest first. */
    topUps: TopUp[]
    /** Every exit request, oldest first. */
    exitRequests: ExitRequest[]
    /** Partial-exit ETH requested and not yet received. */
    partialRequested?: NativeAmount
    /** Validators leaving the consensus layer, their balance not yet withdrawn. */
    exiting: StakingValidator[]
    /** ETH the pool has received from the consensus layer (exits and partial withdrawals). */
    received: NativeAmount
    /** ETH landed from the consensus layer and not yet swept into the pool. */
    unswept: NativeAmount
    /** The users' withdrawal queue. */
    withdrawals: Withdrawals
  }
}
