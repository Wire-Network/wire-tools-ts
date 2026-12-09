import { getLogger } from "@wireio/shared"
import { ethers } from "ethers"
import { takeRight, uniq } from "lodash"
import { match, P } from "ts-pattern"

import type { BeaconBalanceStore } from "../../balances/index.js"
import type { BeaconTime } from "../../clients/index.js"
import type { ChainInspectorEVM } from "../../inspectors/evm/index.js"
import type { AddressBook } from "../../interfaces/index.js"
import {
  DecodedEvent,
  DecodedValue,
  StakingRoundState,
  StakingValidatorDetail,
  type StakingRound,
  type StakingSource,
  type StakingValidator
} from "../../model/index.js"
import { unitUtils } from "../../utils/index.js"
import type { StakingValidatorDetailOptions } from "../StakingInspector.js"
import { LiqEthContract } from "./LiqEthContract.js"
import { LiqEthDiscovery } from "./LiqEthDiscovery.js"
import { LiqEthEvents } from "./LiqEthEvents.js"
import { LiqEthFlows } from "./LiqEthFlows.js"
import type { LiqEthReader } from "./LiqEthReader.js"
import { LiqEthRounds } from "./LiqEthRounds.js"

const log = getLogger(__filename)

/**
 * One liqETH validator in depth ({@link StakingValidatorDetail}): the events the
 * pool emitted about it, each found by the argument that names it — its key's id
 * (the digest, or under V1 the sequence number its upload took), its public key,
 * or its validator index — the balances the profile's store holds for it, and
 * its earnings in each finalized yield round. KeyBondManager V2 and later emit
 * no event when a key is registered, so such a key's events start at its deposit.
 */
export namespace LiqEthValidatorDetail {
  /** How an event argument names a validator (identity enum). */
  export enum Naming {
    /** The key's id: its digest, or under V1 the sequence number its upload took. */
    keyId = "keyId",
    /** A list of key ids that includes the key's. */
    keyIds = "keyIds",
    /** The key itself. */
    pubkey = "pubkey",
    /** The validator's index on the beacon chain. */
    index = "index"
  }

  /** An event argument that can name the validator, and how it names it. */
  export interface NamingMember {
    /** The argument's name. */
    member: string
    /** How it names the validator. */
    naming: Naming
  }

  /** An event about one validator: the contract that emits it, its name, and the arguments that can name the validator. */
  export interface LifecycleRule {
    /** The contract. */
    contract: LiqEthContract
    /** The event name. */
    event: string
    /** The arguments that can name the validator. */
    members: NamingMember[]
  }

  /** StakingModule's validator-index argument. */
  export const IndexMember = "valIndex"
  /** The two validator indexes `ActivationsSwapped` names. */
  export const SwappedMembers = ["valA", "valB"] as const
  /** The key ids `KeysRemoved` lists. */
  export const RemovedIdsMember = "ids"
  /** KeyBondManager's key digest argument. */
  export const PubkeyHashMember = "pubkeyHash"

  /**
   * Every event of the liqETH contracts that is about one validator, with the
   * arguments that name it. The events of every contract version are listed: a
   * deployment emits those of the versions it ran.
   */
  export const LifecycleRules: readonly LifecycleRule[] = [
    keyIdRule(LiqEthContract.StakingModule, LiqEthDiscovery.KeyUploadedEvent),
    keyIdRule(LiqEthContract.StakingModule, LiqEthDiscovery.DepositedEvent),
    keyIdRule(LiqEthContract.StakingModule, "ValidatorIndexUpdated"),
    indexRule(LiqEthContract.StakingModule, "ActivationDeferred"),
    indexRule(LiqEthContract.StakingModule, "DeferredActivationFlushed"),
    {
      contract: LiqEthContract.StakingModule,
      event: "ActivationEpochRecorded",
      members: [
        { member: IndexMember, naming: Naming.index },
        { member: LiqEthDiscovery.IdMember, naming: Naming.keyId }
      ]
    },
    indexRule(LiqEthContract.StakingModule, "ActivationProofVerified"),
    {
      contract: LiqEthContract.StakingModule,
      event: "ActivationsSwapped",
      members: SwappedMembers.map(member => ({ member, naming: Naming.index }))
    },
    pubkeyRule(LiqEthContract.StakingModule, LiqEthFlows.TopUpEvent),
    pubkeyRule(LiqEthContract.WithdrawalVault, LiqEthFlows.ExitRequestedEvent),
    keyIdRule(LiqEthContract.StakingModule, "ValidatorForcedExit"),
    indexRule(LiqEthContract.StakingModule, "WithdrawableEpochRecorded"),
    indexRule(LiqEthContract.StakingModule, "WithdrawalProofVerified"),
    keyIdRule(LiqEthContract.StakingModule, "Withdrawn"),
    { contract: LiqEthContract.StakingModule, event: "KeysRemoved", members: [{ member: RemovedIdsMember, naming: Naming.keyIds }] },
    { contract: LiqEthContract.KeyBondManager, event: "KeyInvalidated", members: [{ member: PubkeyHashMember, naming: Naming.keyId }] },
    { contract: LiqEthContract.KeyBondManager, event: "MalformedKeyEvicted", members: [{ member: PubkeyHashMember, naming: Naming.keyId }] }
  ]

  /** What an event can name a validator by. */
  export interface Identity {
    /** Its key's ids as 32-byte words: the digest, then any V1 sequence number its upload took. */
    keyIds: string[]
    /** Its public key, lower case. */
    pubkey: string
    /** Its validator index, once it has one. */
    index?: bigint
  }

  /** An event about the validator, and the arguments that name it. */
  export interface NamedEvent extends LiqEthEvents.Located {
    /** The arguments that name the validator. */
    naming: string[]
  }

  /** What the detail is built from. */
  export interface Inputs {
    /** The validator. */
    validator: StakingValidator
    /** The events about it, in chain order, each with its block's time. */
    lifecycle: Array<NamedEvent & LiqEthEvents.Timed>
    /** The beacon chain's clock, when StakingModule records it. */
    time?: BeaconTime
    /** Its stored balances, oldest first. */
    history: BeaconBalanceStore.Entry[]
    /** How many of the latest balances to list. */
    readings: number
    /** Every yield round, with every validator's earnings in the finalized ones. */
    rounds: StakingRound[]
  }

  /**
   * What an event can name a validator by: its digest, its public key, its
   * index, and under V1 the sequence number of its upload (the `KeyUploaded`
   * event in the transaction of its `uploadKey` call).
   *
   * @param validator - The validator.
   * @param events - The deployment's events.
   * @param uploads - The keys V1 took, with their transactions.
   * @returns Its identity.
   */
  export function identityOf(validator: StakingValidator, events: LiqEthEvents.Located[], uploads: LiqEthDiscovery.Upload[]): Identity {
    const pubkey = validator.pubkey.toLowerCase(),
      uploadTransactions = uploads
        .filter(upload => upload.pubkey.toLowerCase() === pubkey)
        .map(upload => upload.transactionHash.toLowerCase()),
      sequenceIds = events
        .filter(event => event.name === LiqEthDiscovery.KeyUploadedEvent && uploadTransactions.includes(event.transactionHash.toLowerCase()))
        .map(event => DecodedEvent.argument(event, LiqEthDiscovery.IdMember))
        .filter(id => id != null && !LiqEthDiscovery.isDigest(id))
        .map(id => LiqEthDiscovery.toWord(id))
    return {
      keyIds: uniq([LiqEthDiscovery.toWord(validator.id), ...sequenceIds]),
      pubkey,
      ...(validator.index != null && { index: validator.index })
    }
  }

  /**
   * The events about a validator: those a {@link LifecycleRules} entry covers,
   * from the contract it names, with an argument naming the validator.
   *
   * @param events - The deployment's events, in chain order.
   * @param emitters - Each contract address (lower case) → which liqETH contract it is.
   * @param identity - What names the validator.
   * @returns The events about it, in chain order, each with the arguments that name it.
   */
  export function lifecycleOf(events: LiqEthEvents.Located[], emitters: Map<string, LiqEthContract>, identity: Identity): NamedEvent[] {
    return events.flatMap(event => {
      const contract = emitters.get(event.emitter.address.toLowerCase()),
        rule = LifecycleRules.find(candidate => candidate.contract === contract && candidate.event === event.name),
        naming = (rule?.members ?? [])
          .filter(({ member, naming: how }) => names(DecodedEvent.argument(event, member), how, identity))
          .map(({ member }) => member)
      return naming.length > 0 ? [{ ...event, naming }] : []
    })
  }

  /**
   * Read what the detail is built from.
   *
   * @param reader - Reads the deployment at its pinned block.
   * @param inspector - Reads block times and transactions.
   * @param events - The deployment's events.
   * @param validators - Every validator of the pool (the rounds need them all).
   * @param validator - The validator.
   * @param uploads - The keys V1 took, with their transactions.
   * @param store - The profile's recorded balances.
   * @param addressBook - Names addresses.
   * @param options - How many balances to list.
   * @returns The inputs.
   */
  export async function read(
    reader: LiqEthReader,
    inspector: ChainInspectorEVM,
    events: LiqEthEvents.Located[],
    validators: StakingValidator[],
    validator: StakingValidator,
    uploads: LiqEthDiscovery.Upload[],
    store: BeaconBalanceStore,
    addressBook: AddressBook,
    options: StakingValidatorDetailOptions = {}
  ): Promise<Inputs> {
    const { deployment, concurrency } = reader,
      { readings = StakingValidatorDetail.DefaultReadings } = options,
      emitters = new Map(deployment.contracts.map(member => [member.registered.address.toLowerCase(), member.contract])),
      named = lifecycleOf(events, emitters, identityOf(validator, events, uploads)),
      blockTimes = new Map((await LiqEthEvents.withTimes(inspector.provider, named, concurrency)).map(event => [event.block, event.time])),
      time = await readClock(reader),
      rounds =
        time != null && deployment.has(LiqEthContract.YieldOracle)
          ? LiqEthRounds.build(
              await LiqEthRounds.read(reader, inspector, events, validators, store, addressBook, {
                last: Number.MAX_SAFE_INTEGER,
                allEarnings: true
              })
            ).rounds
          : []
    return {
      validator,
      lifecycle: named.map(event => ({ ...event, time: blockTimes.get(event.block) })),
      ...(time != null && { time }),
      history: validator.index == null ? [] : store.history(String(validator.index)),
      readings,
      rounds
    }
  }

  /**
   * The detail.
   *
   * @param inputs - What was read.
   * @returns The validator, its epochs' times, its events, its latest stored balances and its earnings in each finalized round.
   */
  export function build(inputs: Inputs): Omit<StakingValidatorDetail, keyof StakingSource> {
    const { validator, time, history } = inputs,
      reading = (entry: BeaconBalanceStore.Entry): StakingValidatorDetail.Reading => ({
        slot: BigInt(entry.slot),
        ...(time != null && { time: time.slotTime(BigInt(entry.slot)) }),
        balance: unitUtils.etherFromGwei(entry.gwei),
        source: entry.source
      }),
      latest = takeRight(history, Math.max(0, inputs.readings)),
      pubkey = validator.pubkey.toLowerCase()
    return {
      validator,
      epochTimes: epochTimesOf(validator, time),
      lifecycle: inputs.lifecycle.map(event => ({
        emitter: event.emitter,
        name: event.name,
        arguments: event.arguments,
        ...(event.signature != null && { signature: event.signature }),
        time: event.time,
        block: event.block,
        transaction: event.transactionHash,
        naming: event.naming
      })),
      balances: {
        readings: latest.map(reading),
        stored: history.length,
        ...(history.length > latest.length && { first: reading(history[0]) })
      },
      rounds: inputs.rounds
        .filter(round => round.state === StakingRoundState.finalized)
        .flatMap(round => {
          const earnings = round.earnings?.find(entry => entry.validator.pubkey.toLowerCase() === pubkey)
          return earnings == null
            ? []
            : [
                {
                  target: round.target,
                  slot: round.slot,
                  ...(round.finalizedAt != null && { finalizedAt: round.finalizedAt }),
                  ...(round.transaction != null && { transaction: round.transaction }),
                  earnings
                }
              ]
        })
    }
  }

  /** A rule whose event names the validator by its key's id. */
  function keyIdRule(contract: LiqEthContract, event: string): LifecycleRule {
    return { contract, event, members: [{ member: LiqEthDiscovery.IdMember, naming: Naming.keyId }] }
  }

  /** A rule whose event names the validator by its index. */
  function indexRule(contract: LiqEthContract, event: string): LifecycleRule {
    return { contract, event, members: [{ member: IndexMember, naming: Naming.index }] }
  }

  /** A rule whose event names the validator by its public key. */
  function pubkeyRule(contract: LiqEthContract, event: string): LifecycleRule {
    return { contract, event, members: [{ member: LiqEthFlows.PubkeyMember, naming: Naming.pubkey }] }
  }

  /** Whether an argument's value names the validator the way the rule says. */
  function names(value: DecodedValue, naming: Naming, identity: Identity): boolean {
    return match(naming)
      .with(Naming.keyId, () => isKeyId(value, identity))
      .with(Naming.keyIds, () => Array.isArray(value) && value.some(entry => isKeyId(entry, identity)))
      .with(Naming.pubkey, () => String(value).toLowerCase() === identity.pubkey)
      .with(Naming.index, () => identity.index != null && DecodedValue.toBigInt(value) === identity.index)
      .exhaustive()
  }

  /** Whether a value is one of the validator's key ids (a number, or hex of at most a word; anything else is not). */
  function isKeyId(value: DecodedValue, identity: Identity): boolean {
    // Matched as `unknown`: narrowing the recursive DecodedValue union is too deep for tsc.
    return match(value as unknown)
      .with(P.union(P.bigint, P.number), id => identity.keyIds.includes(LiqEthDiscovery.toWord(id)))
      .with(
        P.string,
        id =>
          ethers.isHexString(id, true) &&
          ethers.dataLength(id) <= LiqEthDiscovery.WordBytes &&
          identity.keyIds.includes(LiqEthDiscovery.toWord(id))
      )
      .otherwise(() => false)
  }

  /** When the validator's epochs start, for those it has; none without the chain's clock. */
  function epochTimesOf(validator: StakingValidator, time: BeaconTime): StakingValidatorDetail.EpochTimes {
    if (time == null) return {}
    const at = (epoch: bigint) => (epoch != null ? time.epochTime(epoch) : undefined),
      [activation, exit, withdrawable] = [validator.activationEpoch, validator.exitEpoch, validator.withdrawableEpoch].map(at)
    return {
      ...(activation != null && { activation }),
      ...(exit != null && { exit }),
      ...(withdrawable != null && { withdrawable })
    }
  }

  /** The beacon chain's clock as StakingModule records it; none, with a warning, when it records none. */
  async function readClock(reader: LiqEthReader): Promise<BeaconTime> {
    try {
      return await LiqEthRounds.readClock(reader)
    } catch (error) {
      log.warn(`[explorer] ${(error as Error).message}: the validator's times and yield rounds are left out`)
      return undefined
    }
  }
}
