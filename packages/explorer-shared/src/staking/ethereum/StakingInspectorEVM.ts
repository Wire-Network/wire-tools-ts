import Assert from "node:assert"

import { ChainKind } from "@wireio/opp-typescript-models"
import { getLogger } from "@wireio/shared"

import { BeaconClient, BeaconTime, BeaconUnavailableError } from "../../clients/index.js"
import { ChainInspectorEVM } from "../../inspectors/evm/index.js"
import type { ChainInspector } from "../../inspectors/index.js"
import {
  DecodedValue,
  type StakingOperator,
  type StakingSource,
  type StakingValidator
} from "../../model/index.js"
import { NetworkEndpoint } from "../../profiles/index.js"
import { StakingInspector, type StakingOperatorsOptions, type StakingValidatorsOptions } from "../StakingInspector.js"
import { LiqEthContract } from "./LiqEthContract.js"
import { LiqEthDeployment } from "./LiqEthDeployment.js"
import { LiqEthDiscovery } from "./LiqEthDiscovery.js"
import { LiqEthEvents } from "./LiqEthEvents.js"
import { LiqEthKeyStatus } from "./LiqEthKeyStatus.js"
import { LiqEthOperators } from "./LiqEthOperators.js"
import { LiqEthPendingKeys } from "./LiqEthPendingKeys.js"
import { LiqEthReader } from "./LiqEthReader.js"
import { LiqEthValidators } from "./LiqEthValidators.js"

const log = getLogger(__filename)

/**
 * Ethereum's staking views (liqETH): every contract read at one pinned block,
 * the events from the profile's cache, the pending-key queue from storage, and
 * — when the profile names a beacon node — the beacon chain's records of the
 * deposited keys and its deposit queue. Read-only.
 */
export class StakingInspectorEVM implements StakingInspector {
  /** The chain it reads. */
  readonly chain = ChainKind.EVM
  private readonly inspector: ChainInspectorEVM

  /**
   * @param context - Where it reads.
   * @param options - How it reads.
   */
  constructor(
    private readonly context: StakingInspector.Context,
    private readonly options: StakingInspector.ReadOptions = {}
  ) {
    const { createInspector = StakingInspectorEVM.createInspector } = context
    this.inspector = createInspector({
      endpoint: context.registry.assertEndpoint(ChainKind.EVM),
      interfaces: context.registry.interfaces
    })
  }

  /** {@inheritDoc StakingInspector.validators} */
  async validators(options: StakingValidatorsOptions = {}): Promise<StakingValidator.List> {
    const { source, validators } = await this.readValidators()
    return { ...source, validators: StakingInspector.selectValidators(validators, options) }
  }

  /** {@inheritDoc StakingInspector.operators} */
  async operators(options: StakingOperatorsOptions = {}): Promise<StakingOperator.List> {
    const read = await this.readValidators(),
      { reader, events, validators } = read,
      operators = LiqEthDiscovery.operators(
        events.decoded,
        validators.map(validator => validator.operator.address)
      ),
      perOperator = operators.map(operator => [operator]),
      [records, bondTokens, spare] = [
        await reader.callEach(LiqEthContract.KeyBondManager, LiqEthOperators.OperatorFunction, perOperator),
        await reader.callEach(LiqEthContract.KeyBondManager, LiqEthOperators.BondTokensFunction, perOperator),
        await reader.callEach(LiqEthContract.KeyBondManager, LiqEthOperators.SpareFunction, perOperator)
      ],
      bonded = operators.filter((_operator, position) => LiqEthOperators.hasPurse(records[position])),
      reserved = new Map(
        (await reader.callEach(LiqEthContract.KeyBondManager, LiqEthOperators.ReservedFunction, bonded.map(operator => [operator]))).map(
          (entry, position) => [bonded[position], entry]
        )
      ),
      symbol = (await reader.call(LiqEthContract.LiqEthToken, StakingInspectorEVM.SymbolView))?.value,
      built = LiqEthOperators.build({
        operators: operators.map((address, position) => ({
          address,
          record: records[position],
          bondTokens: bondTokens[position],
          reserved: reserved.get(address),
          spare: spare[position]
        })),
        validators,
        addressBook: this.context.registry.interfaces.addressBook,
        tokenSymbol: typeof symbol === "string" ? symbol : LiqEthOperators.DefaultTokenSymbol
      })
    return { ...read.source, operators: StakingInspector.selectOperators(built, options) }
  }

  /** Release the node connection. */
  close(): void {
    this.inspector.close()
  }

  /** Every validator, with what it was read from (the operators view reuses the reader and events). */
  private async readValidators(): Promise<StakingInspectorEVM.ValidatorsRead> {
    const { provider } = this.inspector,
      { block = (await provider.getBlockNumber()) - LiqEthReader.PinDepth, concurrency = LiqEthReader.DefaultConcurrency } = this.options,
      [pinned, finalized] = [await provider.getBlock(block), await provider.getBlock(StakingInspectorEVM.FinalizedTag)],
      deployment = LiqEthDeployment.create(this.context.registry)
    StakingInspectorEVM.RequiredContracts.forEach(contract =>
      Assert.ok(deployment.has(contract), `${this.context.network.name} has no ${contract} with a known interface`)
    )
    log.info(`[explorer] reading ${this.context.network.name}'s validators at block ${block}`)
    const events = await LiqEthEvents.read(this.context, this.inspector, block, finalized.number),
      pending = await LiqEthPendingKeys.readDeployment(provider, deployment, block),
      reader = new LiqEthReader(this.inspector, deployment, block, concurrency),
      keys = await this.readKeys(reader, events, pending?.snapshot),
      blockTime = BeaconTime.toDate(BigInt(pinned.timestamp)),
      beacon = await this.readBeacon(keys),
      validators = LiqEthValidators.build({
        keys,
        pendingKeyHashes: pending?.snapshot.pubkeyHashes ?? [],
        beaconValidators: beacon.validators,
        beaconQueue: beacon.queue,
        blockTime,
        addressBook: this.context.registry.interfaces.addressBook
      })
    return {
      source: {
        chain: ChainKind.EVM,
        network: this.context.network.name,
        block,
        time: blockTime,
        beacon: beacon.read
      },
      reader,
      events,
      validators
    }
  }

  /** Every key the deployment knows, with its validator index and record. */
  private async readKeys(
    reader: LiqEthReader,
    events: LiqEthEvents.Read,
    pending: LiqEthPendingKeys.Snapshot
  ): Promise<LiqEthValidators.KeyRead[]> {
    const indexesEntry = await reader.call(LiqEthContract.StakingModule, LiqEthValidators.IndexesView),
      indexes = Array.isArray(indexesEntry?.value) ? indexesEntry.value.map(index => [index]) : [],
      metas = await reader.callEach(LiqEthContract.StakingModule, LiqEthValidators.KeyMetaFunction, indexes),
      digests = LiqEthDiscovery.keyDigests({
        pendingKeyHashes: pending?.pubkeyHashes ?? [],
        keyMetas: metas,
        events: events.decoded,
        uploadedPubkeys: await LiqEthDiscovery.readUploadedPubkeys(this.inspector, events.decoded, reader.concurrency)
      }),
      perDigest = digests.map(digest => [digest]),
      keys = await reader.callEach(LiqEthContract.KeyBondManager, LiqEthValidators.KeyFunction, perDigest),
      recordedIndexes = await reader.callEach(LiqEthContract.StakingModule, LiqEthValidators.IndexFunction, perDigest),
      recorded = recordedIndexes.map(entry => DecodedValue.toBigInt(entry?.value) ?? 0n),
      records = await reader.callEach(
        LiqEthContract.StakingModule,
        LiqEthValidators.RecordFunction,
        recorded.filter(index => index > 0n).map(index => [index])
      ),
      recordByIndex = new Map(recorded.filter(index => index > 0n).map((index, position) => [index, records[position]]))
    return digests.map((digest, position) => ({
      digest,
      key: keys[position],
      recordedIndex: recordedIndexes[position],
      ...(recorded[position] > 0n && { record: recordByIndex.get(recorded[position]) })
    }))
  }

  /**
   * The beacon chain's records of the deposited keys, and its deposit queue when
   * a deposited key is not on the chain yet. No node configured, or none
   * answering, leaves both empty and says why.
   */
  private async readBeacon(keys: LiqEthValidators.KeyRead[]): Promise<StakingInspectorEVM.BeaconRead> {
    const { beacon } = this.context,
      nodes = this.context.network.profile.ethereum.beacon.map(NetworkEndpoint.describe),
      unread = (error?: string): StakingInspectorEVM.BeaconRead => ({
        read: { nodes, read: false, ...(error != null && { error }) },
        validators: []
      })
    if (!beacon.configured) return unread()
    const deposited = keys
      .map(read => read.key?.value)
      .filter(LiqEthValidators.isStored)
      .filter(key => !StakingInspectorEVM.QueuedStatuses.includes(LiqEthKeyStatus.of(DecodedValue.toBigInt(key.status))))
      .map(key => String(key.pubkey).toLowerCase())
    try {
      const [genesis, spec, head] = [
          await beacon.genesis(),
          await beacon.spec(),
          await beacon.header(BeaconClient.NamedState.head)
        ],
        time = BeaconTime.fromBeacon(genesis, spec),
        slot = BigInt(head.header.message.slot),
        validators = deposited.length > 0 ? await beacon.validators(Number(slot), deposited) : [],
        known = new Set(validators.map(validator => validator.validator.pubkey.toLowerCase())),
        waiting = deposited.filter(pubkey => !known.has(pubkey)),
        queue =
          waiting.length > 0
            ? {
                deposits: await beacon.pendingDeposits(Number(slot)),
                churnPerEpochGwei: BigInt(spec[StakingInspectorEVM.ChurnLimitKey] ?? 0),
                time,
                headTime: time.slotTime(slot)
              }
            : undefined
      return { read: { nodes, read: true }, validators, ...(queue != null && { queue }) }
    } catch (error) {
      if (!(error instanceof BeaconUnavailableError)) throw error
      log.warn(`[explorer] ${error.message}; the beacon columns are left out`)
      return unread(error.message)
    }
  }
}

export namespace StakingInspectorEVM {
  /** The contracts the views cannot be read without. */
  export const RequiredContracts = [LiqEthContract.KeyBondManager, LiqEthContract.StakingModule] as const
  /** The key statuses of a key that has never been deposited (the beacon chain cannot know it). */
  export const QueuedStatuses: readonly LiqEthKeyStatus[] = [LiqEthKeyStatus.PENDING, LiqEthKeyStatus.UNREGISTERED]
  /** The block tag of the finalized block (the event cache holds logs up to it). */
  export const FinalizedTag = "finalized"
  /** The token's symbol view. */
  export const SymbolView = "symbol"
  /** The beacon spec key of the most the chain applies of its deposit queue per epoch, in gwei. */
  export const ChurnLimitKey = "MAX_PER_EPOCH_ACTIVATION_EXIT_CHURN_LIMIT"

  /** The validators and what they were read from. */
  export interface ValidatorsRead {
    /** Where they were read. */
    source: StakingSource
    /** The reader every call went through (the operators view continues with it). */
    reader: LiqEthReader
    /** The deployment's events. */
    events: LiqEthEvents.Read
    /** Every validator. */
    validators: StakingValidator[]
  }

  /** What the beacon read gave. */
  export interface BeaconRead {
    /** Whether it was read, and the nodes. */
    read: StakingSource.BeaconRead
    /** The beacon chain's records of the deposited keys. */
    validators: BeaconClient.Validator[]
    /** Its deposit queue, when a deposited key is not on the chain yet. */
    queue?: LiqEthValidators.BeaconQueue
  }

  /**
   * The Ethereum inspector the reads go through.
   *
   * @param inspectorContext - The endpoint and the interfaces.
   * @returns The inspector; the staking inspector closes it.
   */
  export function createInspector(inspectorContext: ChainInspector.Context): ChainInspectorEVM {
    return new ChainInspectorEVM(inspectorContext)
  }
}

