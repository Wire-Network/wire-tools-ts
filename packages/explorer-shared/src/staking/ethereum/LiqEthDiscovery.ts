import { getLogger, NestedError } from "@wireio/shared"
import { ethers } from "ethers"
import { identity } from "lodash"
import { match, P } from "ts-pattern"

import type { ChainInspectorEVM } from "../../inspectors/evm/index.js"
import { DecodedValue, type DecodedEvent, type DecodedValueRecord, type StateEntry } from "../../model/index.js"
import { mapConcurrent } from "../../utils/index.js"
import type { LiqEthEvents } from "./LiqEthEvents.js"

const log = getLogger(__filename)

/**
 * Which keys and operators a liqETH deployment has. The contracts keep no list
 * of either, so they are gathered from what does name them: the pending-key
 * queue, the key metadata of each recorded validator, the deposit events, the
 * calls that took keys under V1 (whose events name a key by a sequence number
 * no later version knows), the bond events, and the keys' own records.
 */
export namespace LiqEthDiscovery {
  /** StakingModule's event for each key it deposited (its `id` is the key's digest). */
  export const DepositedEvent = "Deposited"
  /** KeyBondManager's and StakingModule's events that name an operator. */
  export const OperatorEvents = ["BondLocked", "BondUnlocked", "ValidatorDeposited", "OperatorPurseFunded"] as const
  /** The member of a record that holds a key's digest. */
  export const IdMember = "id"
  /** The smallest value read as a key digest rather than a small number (an `id` that is a request id, not a hash). */
  export const DigestThreshold = 2n ** 64n
  /** The bytes of a 32-byte word ({@link toWord}): a key digest's size, whether a contract gives it as `bytes32` or `uint256`. */
  export const WordBytes = 32
  /** The ABI type of an address argument. */
  export const AddressType = "address"
  /**
   * StakingModule's event for each key it took. V1 names the key by a sequence
   * number (below {@link DigestThreshold}), which V2's migration dropped: such a
   * key is found from the call that took it ({@link readUploads}).
   */
  export const KeyUploadedEvent = "KeyUploaded"
  /** V1 StakingModule's function that took a key. */
  export const UploadKeyFunction = "uploadKey"
  /** The member of a key record, and the argument of {@link UploadKeyFunction}, holding the public key. */
  export const PubkeyMember = "pubkey"
  /** The member of a key record holding its operator. */
  export const OperatorMember = "operator"
  /** The ABI type a key's digest encodes its public key as: KeyBondManager keys `validatorKeys` by `keccak256(abi.encode(pubkey))`. */
  export const PubkeyType = "bytes"

  /** Where key digests are gathered from. */
  export interface KeySources {
    /** The pending-key queue's digests. */
    pendingKeyHashes: string[]
    /** StakingModule's `getKeyMetaByindex` for each recorded validator. */
    keyMetas: StateEntry[]
    /** Every event the deployment emitted. */
    events: DecodedEvent[]
    /** The public keys V1 took ({@link readUploads}), which no event names by digest. */
    uploadedPubkeys?: string[]
  }

  /**
   * Every key digest the sources name, each once, as a 32-byte word.
   *
   * @param sources - The queue, the key metadata, the events and the keys V1 took.
   * @returns The digests: the queue's first (in its order), then the recorded validators', the deposited ones, and the ones V1 took.
   */
  export function keyDigests(sources: KeySources): string[] {
    const { pendingKeyHashes, keyMetas, events, uploadedPubkeys = [] } = sources,
      metaIds = keyMetas.map(meta => member(meta?.value, IdMember)),
      depositedIds = argumentValues(events, [DepositedEvent], IdMember).filter(isDigest)
    return unique(
      [...pendingKeyHashes, ...metaIds, ...depositedIds, ...uploadedPubkeys.map(pubkeyDigest)]
        .filter(value => value != null)
        .map(toWord)
    )
  }

  /**
   * Whether an event's `id` is a key digest rather than a sequence number or request id.
   *
   * @param value - The id.
   * @returns `true` for a number at or above {@link DigestThreshold}.
   */
  export function isDigest(value: DecodedValue): boolean {
    const id = DecodedValue.toBigInt(value)
    return id != null && id >= DigestThreshold
  }

  /**
   * The transactions in which V1 took a key: those of its `KeyUploaded` events
   * that name the key by a sequence number.
   *
   * @param events - The deployment's events, located.
   * @returns The transaction hashes, each once, in the events' order.
   */
  export function uploadTransactions(events: LiqEthEvents.Located[]): string[] {
    return unique(
      events
        .filter(event => event.name === KeyUploadedEvent)
        .filter(event => {
          const id = event.arguments.find(argument => argument.name === IdMember)?.value
          return id != null && !isDigest(id)
        })
        .map(event => event.transactionHash)
    )
  }

  /**
   * The public key a V1 `uploadKey` call took.
   *
   * @param call - A decoded call.
   * @returns The key, or `undefined` when the call is not `uploadKey` (or no interface knew it).
   */
  export function uploadedPubkey(call: ChainInspectorEVM.DecodedInputCall): string {
    return call.function !== UploadKeyFunction
      ? undefined
      : match(call.arguments.find(argument => argument.name === PubkeyMember)?.value as unknown)
          .with(P.string, identity)
          .otherwise(() => undefined)
  }

  /**
   * A key's digest: how KeyBondManager and StakingModule key it.
   *
   * @param pubkey - The 48-byte public key, hex.
   * @returns `keccak256(abi.encode(pubkey))`.
   */
  export function pubkeyDigest(pubkey: string): string {
    return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode([PubkeyType], [pubkey]))
  }

  /** A key V1 took, and the transaction whose `uploadKey` call took it. */
  export interface Upload {
    /** The public key. */
    pubkey: string
    /** The transaction. */
    transactionHash: string
  }

  /**
   * The keys V1 took, read from the calls of the transactions its
   * `KeyUploaded` events name ({@link uploadTransactions}). A transaction whose
   * call is not `uploadKey` (a key taken through another contract) is skipped
   * with a warning.
   *
   * @param inspector - Reads and decodes each transaction's call.
   * @param events - The deployment's events, located.
   * @param concurrency - Reads in flight at once.
   * @returns Each key with its transaction, in the events' order.
   * @throws {@link NestedError} when a transaction cannot be read.
   */
  export async function readUploads(inspector: ChainInspectorEVM, events: LiqEthEvents.Located[], concurrency: number): Promise<Upload[]> {
    const uploads = await mapConcurrent(uploadTransactions(events), concurrency, async (transactionHash): Promise<Upload> => {
      const call = await inspector.transactionCall(transactionHash).catch(error => {
          throw new NestedError("LiqEthDiscovery: the transaction of a V1 key upload is not readable", {
            cause: error,
            context: { hash: transactionHash }
          })
        }),
        pubkey = uploadedPubkey(call)
      if (pubkey == null)
        log.warn(`[explorer] ${transactionHash} took a key with ${call.function}, not ${UploadKeyFunction}: its key is not listed`)
      return pubkey == null ? undefined : { pubkey, transactionHash }
    })
    return uploads.filter(upload => upload != null)
  }

  /**
   * Every operator the events and the keys name, each once, checksummed.
   *
   * @param events - The deployment's events ({@link OperatorEvents} are read).
   * @param keyOperators - The operator of each key.
   * @param knownWallets - Other wallets to include (a profile's named wallets).
   * @returns The operators, in first-seen order: the known wallets, the events', the keys'.
   */
  export function operators(events: DecodedEvent[], keyOperators: string[], knownWallets: string[] = []): string[] {
    return uniqueAddresses([...knownWallets, ...addressArguments(events, OperatorEvents), ...keyOperators])
  }

  /**
   * A value as a 32-byte word: a key digest whether a contract gave it as
   * `bytes32` or `uint256`.
   *
   * @param value - A bigint, number or hex string.
   * @returns `0x` + 64 lower-case hex digits.
   */
  export function toWord(value: DecodedValue): string {
    // Matched as `unknown`: narrowing the recursive DecodedValue union is too deep for tsc.
    return match(value as unknown)
      .with(P.bigint, big => ethers.toBeHex(big, WordBytes))
      .with(P.number, number => ethers.toBeHex(number, WordBytes))
      .otherwise(text => ethers.zeroPadValue(String(text), WordBytes).toLowerCase())
  }

  /**
   * The arguments of each event with a name, as name → value records.
   *
   * @param events - The events.
   * @param name - The event name.
   * @returns One record per matching event, in order.
   */
  export function eventRecords(events: DecodedEvent[], name: string): DecodedValueRecord[] {
    return events
      .filter(event => event.name === name)
      .map(event => Object.fromEntries(event.arguments.map(argument => [argument.name, argument.value])))
  }

  /**
   * One argument's value in every event with one of the names.
   *
   * @param events - The events.
   * @param names - The event names.
   * @param argument - The argument's name.
   * @returns The values, in event order (events lacking the argument are skipped).
   */
  export function argumentValues(events: DecodedEvent[], names: readonly string[], argument: string): DecodedValue[] {
    return names.flatMap(name => eventRecords(events, name).map(record => record[argument])).filter(value => value !== undefined)
  }

  /**
   * Every address-typed argument of the events with one of the names.
   *
   * @param events - The events.
   * @param names - The event names.
   * @returns The addresses, in event order.
   */
  export function addressArguments(events: DecodedEvent[], names: readonly string[]): string[] {
    return events
      .filter(event => names.includes(event.name))
      .flatMap(event => event.arguments.filter(argument => argument.type === AddressType).map(argument => argument.value as string))
  }

  /**
   * A record member, when the value is a record.
   *
   * @param value - Any decoded value.
   * @param name - The member.
   * @returns The member's value; `undefined` for anything that is not a record.
   */
  export function member(value: DecodedValue, name: string): DecodedValue {
    return isRecord(value) ? value[name] : undefined
  }

  /**
   * Whether a value is a record.
   *
   * @param value - Any decoded value.
   * @returns `true` for an object that is not a list.
   */
  export function isRecord(value: DecodedValue): value is DecodedValueRecord {
    return typeof value === "object" && value != null && !Array.isArray(value)
  }

  /**
   * Distinct strings, in first-seen order.
   *
   * @param values - The strings.
   * @returns Each once.
   */
  export function unique(values: string[]): string[] {
    return [...new Set(values)]
  }

  /**
   * Distinct addresses, checksummed, in first-seen order; anything that is not an address is dropped.
   *
   * @param values - Candidate addresses.
   * @returns Each address once.
   */
  export function uniqueAddresses(values: string[]): string[] {
    return unique(values.filter(value => value != null && ethers.isAddress(value)).map(value => ethers.getAddress(value.toLowerCase())))
  }
}
