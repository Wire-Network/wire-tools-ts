import { ProtocolTiming } from "@wireio/cluster-tool"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ethers } from "ethers"
import { sortBy } from "lodash"
import { match } from "ts-pattern"

import { BeaconTime, BeaconValidatorStatus, type BeaconClient } from "../../clients/index.js"
import type { AddressBook } from "../../interfaces/index.js"
import {
  DecodedValue,
  StakingValidator,
  StakingValidatorStage,
  type DecodedValueRecord,
  type StateEntry
} from "../../model/index.js"
import { unitUtils } from "../../utils/index.js"
import { LiqEthDiscovery } from "./LiqEthDiscovery.js"
import { LiqEthKeyStatus } from "./LiqEthKeyStatus.js"

/**
 * A liqETH deployment's validators as {@link StakingValidator}s: every key the
 * pool knows (registered keys from its queue, deposited ones from its records
 * and events), each placed in its stage from the key's status, the pool's
 * record of its validator, and the beacon chain's record of it. Pure: the
 * reads happen elsewhere.
 */
export namespace LiqEthValidators {
  /** KeyBondManager's record of a key. */
  export const KeyFunction = "getKey"
  /** StakingModule's validator index of a key's digest (zero until its activation is recorded). */
  export const IndexFunction = "valIndexByPubkeyHash"
  /** StakingModule's record of a validator, by index. */
  export const RecordFunction = "validatorByIndex"
  /** StakingModule's recorded validator indexes. */
  export const IndexesView = "getAllValIndexes"
  /** StakingModule's key metadata of a validator index (names the key's digest). */
  export const KeyMetaFunction = "getKeyMetaByindex"
  /** The beacon statuses of a validator that is active and not exiting. */
  export const ActiveStatuses: readonly BeaconValidatorStatus[] = [BeaconValidatorStatus.active_ongoing]
  /** The beacon statuses of a validator that is exiting, exited, or withdrawable. */
  export const ExitingStatuses: readonly BeaconValidatorStatus[] = [
    BeaconValidatorStatus.active_exiting,
    BeaconValidatorStatus.active_slashed,
    BeaconValidatorStatus.exited_unslashed,
    BeaconValidatorStatus.exited_slashed,
    BeaconValidatorStatus.withdrawal_possible,
    BeaconValidatorStatus.withdrawal_done
  ]

  /** The stage of a key in each status but {@link LiqEthKeyStatus.ACTIVE} (whose stage its validator decides). */
  export const UndepositedStages: Record<Exclude<LiqEthKeyStatus, LiqEthKeyStatus.ACTIVE>, StakingValidatorStage> = {
    [LiqEthKeyStatus.PENDING]: StakingValidatorStage.registered,
    [LiqEthKeyStatus.SLASHED]: StakingValidatorStage.slashed,
    [LiqEthKeyStatus.WITHDRAWN]: StakingValidatorStage.withdrawn,
    [LiqEthKeyStatus.UNREGISTERED]: StakingValidatorStage.unregistered,
    [LiqEthKeyStatus.INVALID]: StakingValidatorStage.invalid
  }

  /** One key as the pool records it. */
  export interface KeyRead {
    /** The key's digest. */
    digest: string
    /** KeyBondManager's `getKey(digest)`. */
    key: StateEntry
    /** StakingModule's `valIndexByPubkeyHash(digest)`. */
    recordedIndex: StateEntry
    /** StakingModule's `validatorByIndex(index)`, when an index is recorded. */
    record?: StateEntry
  }

  /** The beacon chain's deposit queue, for the place of a deposited key in it. */
  export interface BeaconQueue {
    /** The deposits waiting, front first. */
    deposits: BeaconClient.PendingDeposit[]
    /** The most the chain applies per epoch, in gwei (`MAX_PER_EPOCH_ACTIVATION_EXIT_CHURN_LIMIT`). */
    churnPerEpochGwei: bigint
    /** The chain's clock. */
    time: BeaconTime
    /** The head's time, which the queue was read at. */
    headTime: Date
  }

  /** What the validators are built from. */
  export interface Inputs {
    /** Every key. */
    keys: KeyRead[]
    /** The pool's queue of registered keys, front first. */
    pendingKeyHashes: string[]
    /** The beacon chain's records of the keys it knows (none without a beacon node). */
    beaconValidators: BeaconClient.Validator[]
    /** The beacon deposit queue, when it was read. */
    beaconQueue?: BeaconQueue
    /** The time of the block the contracts were read at (an exit request open after it counts as exiting). */
    blockTime: Date
    /** Labels the operators. */
    addressBook: AddressBook
  }

  /** A validator's record in StakingModule, the members a stage depends on. */
  export interface RecordedValidator {
    /** The epoch its activation was recorded at. */
    activationEpoch?: bigint
    /** The epoch it exits. */
    exitEpoch?: bigint
    /** The epoch its balance becomes withdrawable. */
    withdrawableEpoch?: bigint
    /** Whether its withdrawal was recorded. */
    withdrawn?: boolean
    /** V4: the stake of an open full-exit request, in gwei (zero when none). */
    fullExitStakeGwei?: bigint
    /** V4: when an open exit request expires (Unix seconds). */
    exitRequestExpiresAt?: bigint
  }

  /**
   * The validators.
   *
   * @param inputs - The keys, the pool's queue, the beacon records and the labels.
   * @returns One validator per key with a record, in {@link StakingValidator.StageOrder}, then by index, queue position and digest.
   */
  export function build(inputs: Inputs): StakingValidator[] {
    const beaconByPubkey = new Map(inputs.beaconValidators.map(validator => [validator.validator.pubkey.toLowerCase(), validator])),
      validators = inputs.keys
        .filter(read => isStored(read.key?.value))
        .map(read => validatorOf(read, inputs, beaconByPubkey))
    return sortBy(validators, [
      validator => StakingValidator.StageOrder.indexOf(validator.stage),
      validator => (validator.index == null ? Number.MAX_SAFE_INTEGER : Number(validator.index)),
      validator => validator.queue?.position ?? Number.MAX_SAFE_INTEGER,
      validator => validator.id
    ])
  }

  /**
   * A key's stage.
   *
   * @param status - Its status in KeyBondManager.
   * @param record - StakingModule's record of its validator, when its activation is recorded.
   * @param beacon - The beacon chain's record of it, when known.
   * @param blockTime - The time the contracts were read at.
   * @returns The stage.
   */
  export function stageOf(
    status: LiqEthKeyStatus,
    record: RecordedValidator,
    beacon: BeaconClient.Validator,
    blockTime: Date
  ): StakingValidatorStage {
    return status === LiqEthKeyStatus.ACTIVE ? depositedStageOf(record, beacon, blockTime) : UndepositedStages[status]
  }

  /**
   * StakingModule's record of a validator, from `validatorByIndex`.
   *
   * @param value - The call's value.
   * @returns The members a stage depends on; `undefined` for anything that is not a record.
   */
  export function recordOf(value: DecodedValue): RecordedValidator {
    if (!LiqEthDiscovery.isRecord(value)) return undefined
    return {
      activationEpoch: DecodedValue.toBigInt(value.activationEpoch),
      exitEpoch: DecodedValue.toBigInt(value.exitEpoch),
      withdrawableEpoch: DecodedValue.toBigInt(value.withdrawableEpoch),
      withdrawn: value.withdrawn === true,
      fullExitStakeGwei: DecodedValue.toBigInt(value.fullExitStakeGwei),
      exitRequestExpiresAt: DecodedValue.toBigInt(value.exitRequestExpiresAt)
    }
  }

  /** The stage of a deposited key (status ACTIVE): withdrawn, exiting, active, active but unrecorded, or waiting. */
  /**
   * The validator indexes StakingModule's {@link IndexesView} returned.
   *
   * @param entry - The view's entry.
   * @returns The indexes, in the contract's order; none when the entry holds no list.
   */
  export function indexesOf(entry: StateEntry): bigint[] {
    return Array.isArray(entry?.value) ? entry.value.map(index => DecodedValue.toBigInt(index)).filter(index => index != null) : []
  }

  /**
   * Whether a `getKey` answer is a key KeyBondManager stores: a record naming
   * an operator. A digest it never stored, or deleted, reads as the empty
   * record (the zero address).
   *
   * @param value - The answer.
   * @returns `true` for a stored key.
   */
  export function isStored(value: DecodedValue): value is DecodedValueRecord {
    const operator = LiqEthDiscovery.member(value, LiqEthDiscovery.OperatorMember)
    return LiqEthDiscovery.isRecord(value) && typeof operator === "string" && operator !== ethers.ZeroAddress
  }

  function depositedStageOf(record: RecordedValidator, beacon: BeaconClient.Validator, blockTime: Date): StakingValidatorStage {
    return match({
      withdrawn: record?.withdrawn === true,
      exiting: exitRecorded(record, blockTime) || (beacon != null && ExitingStatuses.includes(beacon.status)),
      recorded: record != null,
      beaconActive: beacon != null && ActiveStatuses.includes(beacon.status)
    })
      .with({ withdrawn: true }, () => StakingValidatorStage.withdrawn)
      .with({ exiting: true }, () => StakingValidatorStage.exiting)
      .with({ recorded: true }, () => StakingValidatorStage.active)
      .with({ beaconActive: true }, () => StakingValidatorStage.activeUnrecorded)
      .otherwise(() => StakingValidatorStage.deposited)
  }

  /** Whether the pool recorded an exit: an exit or withdrawable epoch, or a full-exit request still open at the block. */
  function exitRecorded(record: RecordedValidator, blockTime: Date): boolean {
    if (record == null) return false
    const requestOpen =
      (record.fullExitStakeGwei ?? 0n) > 0n && BeaconTime.toDate(record.exitRequestExpiresAt ?? 0n).getTime() > blockTime.getTime()
    return BeaconTime.isSet(record.exitEpoch) || BeaconTime.isSet(record.withdrawableEpoch) || requestOpen
  }

  /** One key as a validator. */
  function validatorOf(
    read: KeyRead,
    inputs: Inputs,
    beaconByPubkey: Map<string, BeaconClient.Validator>
  ): StakingValidator {
    const key = read.key.value as DecodedValueRecord,
      pubkey = String(key.pubkey).toLowerCase(),
      status = LiqEthKeyStatus.of(key.status as bigint),
      recordedIndex = DecodedValue.toBigInt(read.recordedIndex?.value) ?? 0n,
      record = recordedIndex > 0n ? recordOf(read.record?.value) : undefined,
      beacon = beaconByPubkey.get(pubkey),
      stage = stageOf(status, record, beacon, inputs.blockTime),
      activeTime = DecodedValue.toBigInt(key.activeTime) ?? 0n
    return {
      chain: ChainKind.EVM,
      stage,
      id: read.digest,
      pubkey,
      operator: inputs.addressBook.reference(ChainKind.EVM, String(key.operator)),
      ...(recordedIndex > 0n ? { index: recordedIndex } : beacon != null ? { index: BigInt(beacon.index) } : {}),
      indexRecorded: recordedIndex > 0n,
      ...(status === LiqEthKeyStatus.ACTIVE && activeTime > 0n && { depositedAt: BeaconTime.toDate(activeTime) }),
      ...withQueue(stage, read.digest, pubkey, inputs, beacon),
      ...epochs(record, beacon),
      ...(beacon != null && { beacon: beaconOf(beacon) })
    }
  }

  /** The queue a waiting key is in: the pool's for a registered key, the beacon chain's for a deposited one it has not applied. */
  function withQueue(
    stage: StakingValidatorStage,
    digest: string,
    pubkey: string,
    inputs: Inputs,
    beacon: BeaconClient.Validator
  ): Pick<StakingValidator, "queue"> {
    return match(stage)
      .with(StakingValidatorStage.registered, () => {
        const position = inputs.pendingKeyHashes.map(hash => hash.toLowerCase()).indexOf(digest.toLowerCase())
        return position < 0
          ? {}
          : { queue: { queue: StakingValidator.Queue.pool, position: position + 1, length: inputs.pendingKeyHashes.length } }
      })
      .with(StakingValidatorStage.deposited, () =>
        beacon == null && inputs.beaconQueue != null ? beaconQueuePosition(pubkey, inputs.beaconQueue) : {}
      )
      .otherwise(() => ({}))
  }

  /** A key's place in the beacon deposit queue, the amount ahead of it, and the earliest epoch boundary it can be applied at. */
  function beaconQueuePosition(pubkey: string, queue: BeaconQueue): Pick<StakingValidator, "queue"> {
    const position = queue.deposits.findIndex(deposit => deposit.pubkey.toLowerCase() === pubkey)
    if (position < 0) return {}
    const aheadGwei = queue.deposits.slice(0, position).reduce((sum, deposit) => sum + BigInt(deposit.amount), 0n),
      throughGwei = aheadGwei + BigInt(queue.deposits[position].amount),
      epochs = queue.churnPerEpochGwei > 0n ? (throughGwei + queue.churnPerEpochGwei - 1n) / queue.churnPerEpochGwei : undefined,
      earliestAt =
        epochs == null
          ? undefined
          : new Date(queue.headTime.getTime() + Number(epochs * queue.time.secondsPerEpoch) * ProtocolTiming.MsPerSecond)
    return {
      queue: {
        queue: StakingValidator.Queue.beacon,
        position: position + 1,
        length: queue.deposits.length,
        ahead: unitUtils.etherFromGwei(aheadGwei),
        ...(earliestAt != null && { earliestAt })
      }
    }
  }

  /** The activation, exit and withdrawable epochs: the pool's where it recorded them, else the beacon chain's. */
  function epochs(record: RecordedValidator, beacon: BeaconClient.Validator): Partial<StakingValidator> {
    const pick = (recorded: bigint, reported: string) =>
      BeaconTime.isSet(recorded) ? recorded : reported != null && BeaconTime.isSet(BigInt(reported)) ? BigInt(reported) : undefined
    return Object.fromEntries(
      Object.entries({
        activationEpoch: pick(record?.activationEpoch, beacon?.validator.activation_epoch),
        exitEpoch: pick(record?.exitEpoch, beacon?.validator.exit_epoch),
        withdrawableEpoch: pick(record?.withdrawableEpoch, beacon?.validator.withdrawable_epoch)
      }).filter(([, epoch]) => epoch != null)
    )
  }

  /** The beacon chain's record as the model holds it. */
  function beaconOf(beacon: BeaconClient.Validator): StakingValidator.Beacon {
    return {
      status: beacon.status,
      balance: unitUtils.etherFromGwei(BigInt(beacon.balance)),
      effectiveBalance: unitUtils.etherFromGwei(BigInt(beacon.validator.effective_balance)),
      slashed: beacon.validator.slashed
    }
  }
}
