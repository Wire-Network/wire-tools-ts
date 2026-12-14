import { ChainKind } from "@wireio/opp-typescript-models"
import { match } from "ts-pattern"

import type { BeaconBalanceStore } from "../balances/index.js"
import type { BeaconClient } from "../clients/index.js"
import type { EthereumLogCache } from "../events/index.js"
import type { ChainInspector } from "../inspectors/index.js"
import type { ChainInspectorEVM } from "../inspectors/evm/index.js"
import { AddressBook } from "../interfaces/index.js"
import type {
  ContractReference,
  StakingBalanceRecord,
  StakingFlows,
  StakingOperator,
  StakingRound,
  StakingSubmittal,
  StakingSummary,
  StakingValidator,
  StakingValidatorDetail,
  StakingYield,
  StakingValidatorStage
} from "../model/index.js"
import type { PinnedContractRegistry } from "../platform/index.js"
import type { NetworkProfile } from "../profiles/index.js"
import { StakingInspectorEVM } from "./ethereum/StakingInspectorEVM.js"

/** Which validators a validators view keeps. */
export interface StakingValidatorsOptions {
  /** Keep only these stages (default every stage). */
  stages?: StakingValidatorStage[]
  /** Keep only these operators, by address or label (default every operator). */
  operators?: string[]
}

/** Which operators an operators view keeps. */
export interface StakingOperatorsOptions {
  /** Keep only the operators that can add a key now. */
  canAddOnly?: boolean
}

/** Which yield rounds a rounds view lists. */
export interface StakingRoundsOptions {
  /** How many of the latest rounds (default {@link LiqEthRounds.DefaultLast}). */
  last?: number
  /** Every listed round's earnings, not only the latest finalized one's. */
  allEarnings?: boolean
}

/** Which yield-oracle round a submittal view shows. */
export interface StakingSubmittalOptions {
  /** The time: the round open then, else the last to end before it (default now). */
  at?: Date
}

/** What a validator detail lists. */
export interface StakingValidatorDetailOptions {
  /** How many of its latest stored balances (default {@link StakingValidatorDetail.DefaultReadings}). */
  readings?: number
}

/**
 * The staking views of one chain's pool: its validators, one validator in
 * depth, its operators, its flows of funds, its yield rounds, its yield and a
 * summary of them, read at one block, and the recording of its validators'
 * balances. One facade over
 * a private backend per chain; only Ethereum's (liqETH) exists — Solana's
 * answers that it is not supported yet.
 */
export interface StakingInspector {
  /** The chain it reads. */
  readonly chain: ChainKind

  /**
   * Every validator of the pool, in its stage.
   *
   * @param options - Which to keep.
   * @returns The validators, with where they were read.
   */
  validators(options?: StakingValidatorsOptions): Promise<StakingValidator.List>

  /**
   * One validator in depth: its key, operator and stage, when its epochs
   * fall, every event the pool emitted about it, its stored balances, and what
   * it earned in each yield round.
   *
   * @param id - The validator: its index, its public key, or its key's id.
   * @param options - How many stored balances to list.
   * @returns The validator in depth, with where it was read.
   * @throws When the pool has no such validator.
   */
  validator(id: string, options?: StakingValidatorDetailOptions): Promise<StakingValidatorDetail>

  /**
   * Every operator of the pool, with its bond and whether it can add a key.
   *
   * @param options - Which to keep.
   * @returns The operators, with where they were read.
   */
  operators(options?: StakingOperatorsOptions): Promise<StakingOperator.List>

  /**
   * Funds coming into the pool and going out of it: what waits to be staked,
   * deposits on their way to the consensus layer, top-ups, exits, ETH received
   * back, and the users' withdrawal requests.
   *
   * @returns The flows, with where they were read.
   */
  flows(): Promise<StakingFlows>
  /**
   * The pool's latest yield rounds: the reports submitted, the winner, the
   * yield applied and the holders' index, and what each validator earned
   * between the previous round's target and the round's.
   *
   * @param options - Which rounds, and whose earnings.
   * @returns The rounds, with where they were read.
   */
  rounds(options?: StakingRoundsOptions): Promise<StakingRound.List>
  /**
   * One round of the pool's yield oracle: the round open at a time, else the
   * last to end before it — its reports and what became of each (reveal,
   * disproof, bond), the resolve calls, its windows, and how it ended.
   *
   * @param options - The time to choose the round by.
   * @returns The round, with where it was read; no round when the oracle had none by then.
   */
  submittal(options?: StakingSubmittalOptions): Promise<StakingSubmittal>
  /**
   * The pool's yield: the validators' yield over every finalized round, and
   * the annual rates over the last round, 7 days, 30 days and since the
   * start — the validators' rate on their stake, and the holders' rate from
   * their index, beside the value shifted to them and the deposit fees.
   *
   * @returns The yield, with where it was read.
   */
  yield(): Promise<StakingYield>

  /**
   * The pool's headline figures from one read: its validators by stage, its
   * operators, its flows of funds, and its yield and rates.
   *
   * @returns The summary, with where it was read.
   */
  summary(): Promise<StakingSummary>

  /**
   * Record the validators' balances beacon nodes still serve, and import the
   * yield crank's snapshots the chain confirms, into the profile's balance
   * store (the validators and operators views also record what is missing,
   * without the snapshots).
   *
   * @returns What became of each slot wanted, with where it was read.
   */
  record(): Promise<StakingBalanceRecord.List>

  /** Release the backend's connections. */
  close(): void
}

export namespace StakingInspector {
  /** The message for a chain whose staking views are not built yet. */
  export const SolanaNotSupported = "Solana staking is not supported yet"
  /** A validator id that names an index: decimal digits. */
  export const IndexPattern = /^\d+$/

  /** What a staking inspector reads from. */
  export interface Context {
    /** The network profile. */
    network: NetworkProfile.Named
    /** Its contracts, interfaces and endpoint, and the block every read is made at. */
    registry: PinnedContractRegistry
    /** The beacon nodes (possibly none). */
    beacon: BeaconClient
    /** The profile's event cache. */
    logs: EthereumLogCache
    /** The profile's recorded validator balances. */
    balances: BeaconBalanceStore
    /** Creates the Ethereum inspector the reads go through (default a {@link ChainInspectorEVM}; tests substitute one). */
    createInspector?: (inspectorContext: ChainInspector.Context) => ChainInspectorEVM
  }

  /** How a staking inspector reads. */
  export interface ReadOptions {
    /** Calls in flight at once (a whole number, at least 1; default {@link DefaultConcurrency}). */
    concurrency?: number
  }

  /**
   * The staking inspector of a chain.
   *
   * @param chain - The chain.
   * @param context - Where it reads.
   * @param options - How it reads.
   * @returns The inspector; the caller closes it.
   * @throws For Solana ({@link SolanaNotSupported}) and any other chain without staking views.
   */
  export function create(chain: ChainKind, context: Context, options: ReadOptions = {}): StakingInspector {
    assertSupported(chain)
    return createEVM(context, options)
  }

  /**
   * Refuse a chain whose staking views are not built, before anything is read.
   *
   * @param chain - The chain.
   * @throws For Solana ({@link SolanaNotSupported}) and any other chain but Ethereum.
   */
  export function assertSupported(chain: ChainKind): void {
    match(chain)
      .with(ChainKind.EVM, () => undefined)
      .with(ChainKind.SVM, () => {
        throw new Error(SolanaNotSupported)
      })
      .otherwise(() => {
        throw new Error(`StakingInspector: no staking views for chain kind ${ChainKind[chain] ?? chain}`)
      })
  }

  /**
   * The validators a view keeps.
   *
   * @param validators - Every validator.
   * @param options - Which to keep.
   * @returns The kept ones, in their order.
   */
  export function selectValidators(validators: StakingValidator[], options: StakingValidatorsOptions = {}): StakingValidator[] {
    const { stages = [], operators = [] } = options
    return validators.filter(
      validator =>
        (stages.length === 0 || stages.includes(validator.stage)) &&
        (operators.length === 0 || operators.some(operator => names(validator.chain, operator, validator.operator)))
    )
  }

  /**
   * The validator an id names: a decimal number names its index; anything else
   * its public key or its key's id, in any letter case.
   *
   * @param validators - Every validator.
   * @param id - The id.
   * @returns The validator; `undefined` when none matches.
   */
  export function findValidator(validators: StakingValidator[], id: string): StakingValidator {
    const wanted = id.trim()
    return IndexPattern.test(wanted)
      ? validators.find(validator => validator.index != null && validator.index === BigInt(wanted))
      : validators.find(
          validator => validator.pubkey.toLowerCase() === wanted.toLowerCase() || validator.id.toLowerCase() === wanted.toLowerCase()
        )
  }

  /**
   * The operators a view keeps.
   *
   * @param operators - Every operator.
   * @param options - Which to keep.
   * @returns The kept ones, in their order.
   */
  export function selectOperators(operators: StakingOperator[], options: StakingOperatorsOptions = {}): StakingOperator[] {
    const { canAddOnly = false } = options
    return operators.filter(operator => !canAddOnly || operator.canAddKey)
  }

  /** Whether a name (an address or a label, any letter case) names a reference. */
  function names(chain: ChainKind, name: string, reference: ContractReference): boolean {
    return (
      AddressBook.normalize(chain, name) === AddressBook.normalize(chain, reference.address) ||
      (reference.label != null && reference.label.toLowerCase() === name.toLowerCase())
    )
  }

  /** Ethereum's backend (liqETH). */
  function createEVM(context: Context, options: ReadOptions): StakingInspector {
    return new StakingInspectorEVM(context, options)
  }
}
