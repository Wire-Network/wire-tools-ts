import Assert from "node:assert"

import { ChainKind } from "@wireio/opp-typescript-models"
import { getLogger } from "@wireio/shared"

import { BeaconClient, BeaconTime, BeaconUnavailableError, EthereumProvider } from "../../clients/index.js"
import { ChainInspectorEVM } from "../../inspectors/evm/index.js"
import type { ChainInspector } from "../../inspectors/index.js"
import {
  DecodedValue,
  StakingSummary,
  type StakingBalanceRecord,
  type StakingFlows,
  type StakingOperator,
  type StakingRound,
  type StakingSubmittal,
  type StakingYield,
  type StakingSource,
  type StakingValidator,
  type StakingValidatorDetail
} from "../../model/index.js"
import { NetworkEndpoint } from "../../profiles/index.js"
import { DefaultConcurrency } from "../../utils/index.js"
import {
  StakingInspector,
  type StakingOperatorsOptions,
  type StakingRoundsOptions,
  type StakingSubmittalOptions,
  type StakingValidatorDetailOptions,
  type StakingValidatorsOptions
} from "../StakingInspector.js"
import { LiqEthBalanceRecorder } from "./LiqEthBalanceRecorder.js"
import { LiqEthContract } from "./LiqEthContract.js"
import { LiqEthDeployment } from "./LiqEthDeployment.js"
import { LiqEthDiscovery } from "./LiqEthDiscovery.js"
import { LiqEthEvents } from "./LiqEthEvents.js"
import { LiqEthFlows } from "./LiqEthFlows.js"
import { LiqEthKeyStatus } from "./LiqEthKeyStatus.js"
import { LiqEthOperators } from "./LiqEthOperators.js"
import { LiqEthPendingKeys } from "./LiqEthPendingKeys.js"
import { LiqEthReader } from "./LiqEthReader.js"
import { LiqEthRounds } from "./LiqEthRounds.js"
import { LiqEthSubmittal } from "./LiqEthSubmittal.js"
import { LiqEthValidatorDetail } from "./LiqEthValidatorDetail.js"
import { LiqEthValidators } from "./LiqEthValidators.js"
import { LiqEthYield } from "./LiqEthYield.js"
import { LiqEthYieldRounds } from "./LiqEthYieldRounds.js"
import { LiqEthYieldSnapshots } from "./LiqEthYieldSnapshots.js"

const log = getLogger(__filename)

/**
 * Ethereum's staking views (liqETH): every contract read at the block its
 * interface was resolved at,
 * the events from the profile's cache, the pending-key queue from storage, and
 * — when the profile names a beacon node — the beacon chain's records of the
 * deposited keys and its deposit queue; and the recording of the validators'
 * balances into the profile's store. Read-only on every chain.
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

  /** {@inheritDoc StakingInspector.validator} */
  async validator(id: string, options: StakingValidatorDetailOptions = {}): Promise<StakingValidatorDetail> {
    const read = await this.readValidators(),
      validator = StakingInspector.findValidator(read.validators, id)
    Assert.ok(validator != null, `${this.context.network.name} has no validator ${id} (an index, a public key, or a key's id)`)
    const inputs = await LiqEthValidatorDetail.read(
      read.reader,
      this.inspector,
      read.events.decoded,
      read.validators,
      validator,
      read.uploads,
      this.context.balances,
      this.context.registry.interfaces.addressBook,
      options
    )
    return { ...read.source, ...LiqEthValidatorDetail.build(inputs) }
  }

  /** {@inheritDoc StakingInspector.operators} */
  async operators(options: StakingOperatorsOptions = {}): Promise<StakingOperator.List> {
    const read = await this.readValidators()
    return { ...read.source, operators: StakingInspector.selectOperators(await this.operatorsOf(read), options) }
  }

  /** {@inheritDoc StakingInspector.flows} */
  async flows(): Promise<StakingFlows> {
    const read = await this.readValidators()
    return { ...read.source, ...(await this.flowsOf(read)) }
  }

  /** {@inheritDoc StakingInspector.rounds} */
  async rounds(options: StakingRoundsOptions = {}): Promise<StakingRound.List> {
    const read = await this.readValidators()
    return { ...read.source, ...(await this.roundsOf(read, options)) }
  }

  /** {@inheritDoc StakingInspector.submittal} */
  async submittal(options: StakingSubmittalOptions = {}): Promise<StakingSubmittal> {
    const { provider } = this.inspector,
      { block } = this.context.registry,
      { concurrency = DefaultConcurrency } = this.options,
      { at = new Date() } = options,
      pinned = await EthereumProvider.awaitBlock(provider, block),
      finalized = await EthereumProvider.awaitBlock(provider, StakingInspectorEVM.FinalizedTag),
      deployment = LiqEthDeployment.create(this.context.registry)
    StakingInspectorEVM.SubmittalContracts.forEach(contract =>
      Assert.ok(deployment.has(contract), `${this.context.network.name} has no ${contract} with a known interface at block ${block}`)
    )
    log.info(`[explorer] reading ${this.context.network.name}'s yield oracle at block ${block}`)
    const events = await LiqEthEvents.read(this.context, this.inspector, block, finalized.number),
      reader = new LiqEthReader(this.inspector, deployment, block, concurrency),
      time = BeaconTime.toDate(BigInt(pinned.timestamp)),
      inputs = await LiqEthSubmittal.read(reader, this.inspector, events.decoded, this.context.registry.interfaces.addressBook, at, time)
    return { chain: ChainKind.EVM, network: this.context.network.name, block, time, ...LiqEthSubmittal.build(inputs) }
  }

  /** {@inheritDoc StakingInspector.yield} */
  async yield(): Promise<StakingYield> {
    const read = await this.readValidators()
    return { ...read.source, ...(await this.yieldOf(read)) }
  }

  /** {@inheritDoc StakingInspector.summary} */
  async summary(): Promise<StakingSummary> {
    const read = await this.readValidators(),
      operators = await this.operatorsOf(read),
      flows = await this.flowsOf(read),
      yieldRead = read.reader.deployment.has(LiqEthContract.YieldOracle) ? await this.yieldOf(read) : undefined
    return {
      ...read.source,
      ...StakingSummary.create({ validators: read.validators, operators, flows, ...(yieldRead != null && { yield: yieldRead }) })
    }
  }

  /** {@inheritDoc StakingInspector.record} */
  async record(): Promise<StakingBalanceRecord.List> {
    const { block } = this.context.registry,
      { concurrency = DefaultConcurrency } = this.options,
      pinned = await EthereumProvider.awaitBlock(this.inspector.provider, block),
      deployment = LiqEthDeployment.create(this.context.registry)
    Assert.ok(
      deployment.has(LiqEthContract.StakingModule),
      `${this.context.network.name} has no ${LiqEthContract.StakingModule} with a known interface`
    )
    log.info(`[explorer] recording ${this.context.network.name}'s validator balances (contracts read at block ${block})`)
    const reader = new LiqEthReader(this.inspector, deployment, block, concurrency),
      indexes = await StakingInspectorEVM.readIndexes(reader),
      targets = await StakingInspectorEVM.readTargets(reader),
      snapshots = await this.readSnapshots(reader),
      result = await LiqEthBalanceRecorder.record(
        { beacon: this.context.beacon, store: this.context.balances },
        { indexes, targets, storedAt: new Date(), ...(snapshots != null && { snapshots }) }
      )
    return {
      chain: ChainKind.EVM,
      network: this.context.network.name,
      block,
      time: BeaconTime.toDate(BigInt(pinned.timestamp)),
      beacon: { nodes: this.beaconNodes, ...result.beacon },
      validators: indexes.length,
      records: result.records,
      ...(result.snapshots != null && { snapshots: result.snapshots }),
      ...(result.recent != null && { recent: result.recent })
    }
  }

  /** Release the node connection. */
  close(): void {
    this.inspector.close()
  }

  /** The profile's beacon nodes, by host or variable. */
  private get beaconNodes(): string[] {
    return this.context.network.profile.ethereum.beacon.map(NetworkEndpoint.describe)
  }

  /**
   * The crank snapshots to import, when the profile names a directory: what
   * it holds, the chain's slot clock, and every round the oracle finalized in
   * Ethereum's finalized blocks — never in a later one, which may still be
   * reorganized away while the balances it confirmed stay stored.
   */
  private async readSnapshots(reader: LiqEthReader): Promise<LiqEthBalanceRecorder.Snapshots> {
    const { yieldSnapshotsPath: path } = this.context.network.profile.ethereum
    if (path == null) return undefined
    const { deployment, block } = reader,
      finalized = await EthereumProvider.awaitBlock(this.inspector.provider, StakingInspectorEVM.FinalizedTag),
      events = await LiqEthEvents.read(this.context, this.inspector, Math.min(block, finalized.number), finalized.number),
      rounds = deployment.has(LiqEthContract.YieldOracle)
        ? LiqEthYieldRounds.finalizedRounds(events.decoded, deployment.assert(LiqEthContract.YieldOracle).registered.address)
        : []
    return {
      path,
      directory: LiqEthYieldSnapshots.read(path),
      rounds,
      time: await LiqEthRounds.readClock(reader),
      inspector: this.inspector
    }
  }

  /**
   * The views' recording pass: the pool's balances the store lacks that beacon
   * nodes still serve (no snapshots). A failure is logged and the view goes on.
   */
  private async recordMissing(reader: LiqEthReader): Promise<void> {
    try {
      const { records } = await LiqEthBalanceRecorder.record(
        { beacon: this.context.beacon, store: this.context.balances },
        {
          indexes: await StakingInspectorEVM.readIndexes(reader),
          targets: await StakingInspectorEVM.readTargets(reader),
          storedAt: new Date()
        }
      )
      records
        .filter(record => record.stored > 0)
        .forEach(record => log.info(`[explorer] stored ${record.stored} validator balance(s) at slot ${record.slot}`))
    } catch (error) {
      log.warn(`[explorer] recording validator balances failed: ${(error as Error).message}`)
    }
  }

  /** Every operator, with its bond, reservation and verdict, from a validators' read. */
  private async operatorsOf(read: StakingInspectorEVM.ValidatorsRead): Promise<StakingOperator[]> {
    const { reader, events, validators } = read,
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
    return built
  }

  /** The funds coming in and going out, from a validators' read. */
  private async flowsOf(read: StakingInspectorEVM.ValidatorsRead): Promise<Omit<StakingFlows, keyof StakingSource>> {
    const { source, reader, events, validators } = read,
      inputs = await LiqEthFlows.read(
        reader,
        this.inspector,
        events.decoded,
        validators,
        source.time,
        this.context.registry.interfaces.addressBook
      )
    return LiqEthFlows.build(inputs)
  }

  /** The pool's yield over every finalized round, from a validators' read. */
  private async yieldOf(read: StakingInspectorEVM.ValidatorsRead): Promise<Omit<StakingYield, keyof StakingSource>> {
    const rounds = await this.roundsOf(read, { last: Number.MAX_SAFE_INTEGER }),
      inputs = await LiqEthYield.read(read.reader, this.inspector, read.events.decoded, rounds.rounds, read.source.time)
    return LiqEthYield.build(inputs)
  }

  /** The yield rounds the options select, from a validators' read. */
  private async roundsOf(
    read: StakingInspectorEVM.ValidatorsRead,
    options: StakingRoundsOptions
  ): Promise<Omit<StakingRound.List, keyof StakingSource>> {
    Assert.ok(
      read.reader.deployment.has(LiqEthContract.YieldOracle),
      `${this.context.network.name} has no ${LiqEthContract.YieldOracle} with a known interface`
    )
    const inputs = await LiqEthRounds.read(
      read.reader,
      this.inspector,
      read.events.decoded,
      read.validators,
      this.context.balances,
      this.context.registry.interfaces.addressBook,
      options
    )
    return LiqEthRounds.build(inputs)
  }

  /** Every validator, with what it was read from (the other views continue with its reader, events and uploads). */
  private async readValidators(): Promise<StakingInspectorEVM.ValidatorsRead> {
    const { provider } = this.inspector,
      { block } = this.context.registry,
      { concurrency = DefaultConcurrency } = this.options,
      pinned = await EthereumProvider.awaitBlock(provider, block),
      finalized = await EthereumProvider.awaitBlock(provider, StakingInspectorEVM.FinalizedTag),
      deployment = LiqEthDeployment.create(this.context.registry)
    StakingInspectorEVM.RequiredContracts.forEach(contract =>
      Assert.ok(deployment.has(contract), `${this.context.network.name} has no ${contract} with a known interface at block ${block}`)
    )
    log.info(`[explorer] reading ${this.context.network.name}'s validators at block ${block}`)
    const events = await LiqEthEvents.read(this.context, this.inspector, block, finalized.number),
      pending = await LiqEthPendingKeys.readDeployment(provider, deployment, block),
      reader = new LiqEthReader(this.inspector, deployment, block, concurrency),
      uploads = await LiqEthDiscovery.readUploads(this.inspector, events.decoded, concurrency),
      keys = await this.readKeys(reader, events, pending?.snapshot, uploads),
      blockTime = BeaconTime.toDate(BigInt(pinned.timestamp)),
      beacon = await this.readBeacon(keys, block, blockTime)
    if (beacon.read.read) await this.recordMissing(reader)
    const validators = LiqEthValidators.build({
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
      uploads,
      validators
    }
  }

  /** Every key the deployment knows, with its validator index and record. */
  private async readKeys(
    reader: LiqEthReader,
    events: LiqEthEvents.Read,
    pending: LiqEthPendingKeys.Snapshot,
    uploads: LiqEthDiscovery.Upload[]
  ): Promise<LiqEthValidators.KeyRead[]> {
    const indexes = LiqEthValidators.indexesOf(await reader.call(LiqEthContract.StakingModule, LiqEthValidators.IndexesView)).map(
        index => [index]
      ),
      metas = await reader.callEach(LiqEthContract.StakingModule, LiqEthValidators.KeyMetaFunction, indexes),
      digests = LiqEthDiscovery.keyDigests({
        pendingKeyHashes: pending?.pubkeyHashes ?? [],
        keyMetas: metas,
        events: events.decoded,
        uploadedPubkeys: uploads.map(upload => upload.pubkey)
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
   * a deposited key is not on the chain yet, both at the pinned block's slot, so
   * they describe the moment the contracts are read at. No node configured, none
   * answering, or none that still has that slot's state leaves both empty and
   * says why.
   */
  private async readBeacon(
    keys: LiqEthValidators.KeyRead[],
    block: number,
    blockTime: Date
  ): Promise<StakingInspectorEVM.BeaconRead> {
    const { beacon } = this.context,
      nodes = this.beaconNodes,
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
    let slot: bigint
    try {
      const [genesis, spec] = [await beacon.genesis(), await beacon.spec()],
        time = BeaconTime.fromBeacon(genesis, spec)
      slot = time.slotAt(blockTime)
      const validators = deposited.length > 0 ? await beacon.validators(Number(slot), deposited) : [],
        known = new Set(validators.map(validator => validator.validator.pubkey.toLowerCase())),
        waiting = deposited.filter(pubkey => !known.has(pubkey)),
        queue =
          waiting.length > 0
            ? {
                deposits: await beacon.pendingDeposits(Number(slot)),
                churnPerEpochGwei: BigInt(spec[StakingInspectorEVM.ChurnLimitKey] ?? 0),
                time,
                readAt: time.slotTime(slot)
              }
            : undefined
      return { read: { nodes, read: true }, validators, ...(queue != null && { queue }) }
    } catch (error) {
      if (!(error instanceof BeaconUnavailableError)) throw error
      const reason =
        slot == null ? error.message : `${error.message}; beacon nodes keep recent states only, and may not have that of block ${block} (slot ${slot})`
      log.warn(`[explorer] ${reason}; the beacon columns are left out`)
      return unread(reason)
    }
  }
}

export namespace StakingInspectorEVM {
  /** The contracts the views cannot be read without. */
  export const RequiredContracts = [LiqEthContract.KeyBondManager, LiqEthContract.StakingModule] as const
  /** The contracts the submittal view cannot be read without: the oracle, and StakingModule's record of the beacon chain's clock. */
  export const SubmittalContracts = [LiqEthContract.YieldOracle, LiqEthContract.StakingModule] as const
  /** The key statuses of a key that has never been deposited (the beacon chain cannot know it). */
  export const QueuedStatuses: readonly LiqEthKeyStatus[] = [LiqEthKeyStatus.PENDING, LiqEthKeyStatus.UNREGISTERED]
  /** The block tag of the finalized block (the event cache holds logs up to it). */
  export const FinalizedTag = "finalized"
  /** Why a view cannot be read when the deployed contract does not have it. */
  export const MissingViewNote = "the deployed contract has no such view"
  /** The token's symbol view. */
  export const SymbolView = "symbol"
  /** The beacon spec key of the most the chain applies of its deposit queue per epoch, in gwei. */
  export const ChurnLimitKey = "MAX_PER_EPOCH_ACTIVATION_EXIT_CHURN_LIMIT"

  /** The validators and what they were read from. */
  export interface ValidatorsRead {
    /** Where they were read. */
    source: StakingSource
    /** The reader every call went through (the other views continue with it). */
    reader: LiqEthReader
    /** The deployment's events. */
    events: LiqEthEvents.Read
    /** The keys V1 took, with their transactions. */
    uploads: LiqEthDiscovery.Upload[]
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
   * The pool's validator indexes (StakingModule's {@link LiqEthValidators.IndexesView}).
   *
   * @param reader - Reads the deployment at its pinned block.
   * @returns The indexes, as decimal strings, in the contract's order; none for a pool with no validator.
   * @throws When the contract does not answer: a pool whose validators are unknown is not one without any.
   */
  export async function readIndexes(reader: LiqEthReader): Promise<string[]> {
    const entry = await reader.call(LiqEthContract.StakingModule, LiqEthValidators.IndexesView),
      reason = entry == null ? MissingViewNote : entry.error?.name
    Assert.ok(
      Array.isArray(entry?.value),
      `the pool's validators (${LiqEthContract.StakingModule}.${LiqEthValidators.IndexesView}) cannot be read: ${reason}`
    )
    return LiqEthValidators.indexesOf(entry).map(String)
  }

  /**
   * The oracle's open and last round targets; none when the deployment has no oracle.
   *
   * @param reader - Reads the deployment at its pinned block.
   * @returns The targets.
   */
  export async function readTargets(reader: LiqEthReader): Promise<LiqEthYieldRounds.Targets> {
    return reader.deployment.has(LiqEthContract.YieldOracle) ? LiqEthYieldRounds.readTargets(reader) : {}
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

