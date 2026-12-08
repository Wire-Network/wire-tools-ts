import Fs from "node:fs"
import Path from "node:path"

import { ProtocolTiming } from "@wireio/cluster-tool"
import { ChainKind } from "@wireio/opp-typescript-models"
import { getLogger } from "@wireio/shared"
import type { ethers } from "ethers"
import { defaults } from "lodash"

import { BeaconClient, BeaconUnavailableError } from "../../clients/index.js"
import { EthereumLog, type EthereumLogCache, EthereumLogScanner } from "../../events/index.js"
import type { ChainInspector } from "../../inspectors/index.js"
import { ChainInspectorEVM } from "../../inspectors/evm/index.js"
import { DecodedEvent, type ContractState, type DecodedValue } from "../../model/index.js"
import { EthereumArtifactIndex, type ContractRegistry } from "../../platform/index.js"
import { NetworkEndpoint, type NetworkProfile } from "../../profiles/index.js"
import { OutputFormat, ExplorerRenderer } from "../../rendering/index.js"
import { jsonUtils, mapConcurrent } from "../../utils/index.js"
import { LiqEthCallPlan } from "./LiqEthCallPlan.js"
import { LiqEthContract } from "./LiqEthContract.js"
import { LiqEthDeployment } from "./LiqEthDeployment.js"
import { LiqEthPendingKeys } from "./LiqEthPendingKeys.js"
import { LiqEthReader } from "./LiqEthReader.js"

const log = getLogger(__filename)

/** What a caller may set on a capture. */
export interface LiqEthCaptureOptions {
  /** The block to read at. */
  block?: number
  /** Calls and transactions in flight at once. */
  concurrency?: number
}

/** The resolved {@link LiqEthCaptureOptions}. */
export interface LiqEthCaptureConfig extends Required<LiqEthCaptureOptions> {}

/**
 * The defaults of a capture: {@link LiqEthCapture.PinDepth} blocks below the
 * node's latest, {@link LiqEthReader.DefaultConcurrency} reads in flight.
 *
 * @param provider - The node.
 * @returns The default options.
 */
export async function createLiqEthCaptureDefaultOptions(provider: ethers.JsonRpcProvider): Promise<LiqEthCaptureOptions> {
  return { block: (await provider.getBlockNumber()) - LiqEthCapture.PinDepth, concurrency: LiqEthReader.DefaultConcurrency }
}

/**
 * A complete copy of a liqETH deployment at one block, written as JSON files:
 * every contract's argument-free views, every per-validator, per-key,
 * per-operator, per-round and per-request view ({@link LiqEthCallPlan}), the
 * pending-key queue from storage, every event since the deploy block with the
 * transactions that emitted them, and the beacon chain's records of the
 * deployment's validators. Read-only: it sends nothing.
 */
export namespace LiqEthCapture {
  /** How many blocks below the latest a capture reads by default, so every read sees the same block on a load-balanced node. */
  export const PinDepth = 3
  /** The manifest. */
  export const ManifestFilename = "manifest.json"
  /** The registry's contracts. */
  export const ContractsFilename = "contracts.json"
  /** Each contract's argument-free views, one file per contract. */
  export const ViewsSubpath = "views"
  /** Every call with arguments, one file per `<contract>.<function>`. */
  export const CallsSubpath = "calls"
  /** The pending-key queue. */
  export const PendingKeysFile = Path.join("storage", "pendingKeys.json")
  /** The raw logs, one per line. */
  export const RawEventsFile = Path.join("events", "raw.jsonl")
  /** The decoded events, one per line. */
  export const DecodedEventsFile = Path.join("events", "decoded.jsonl")
  /** Each event-emitting transaction, decoded, one file per hash. */
  export const TransactionsSubpath = "transactions"
  /** The beacon chain's records. */
  export const BeaconSubpath = "beacon"
  /** The JSON file extension. */
  export const JsonExtension = ".json"
  /** The beacon records, by file. */
  export const BeaconFiles = {
    genesis: "genesis.json",
    spec: "spec.json",
    finalizedHeader: "header-finalized.json",
    pendingDeposits: "pending-deposits-ours.json",
    pendingDepositCount: "pending-deposits-count.json"
  } as const
  /** The beacon states the validator records are read at. */
  export const BeaconStates = [BeaconClient.NamedState.head, BeaconClient.NamedState.finalized] as const
  /** The prefix of a validators file (`validators-<state>.json`). */
  export const ValidatorsFilePrefix = "validators-"
  /** The prefix of a balances file (`balances-<state>.json`). */
  export const BalancesFilePrefix = "balances-"
  /** The block tag of the finalized block. */
  export const FinalizedTag = "finalized"
  /** The beacon error recorded when the profile names no beacon node. */
  export const NoBeaconMessage = "no beacon node configured"

  /** Where the capture reads from. */
  export interface Context {
    /** The network profile. */
    network: NetworkProfile.Named
    /** Its contracts, interfaces and Ethereum endpoint. */
    registry: ContractRegistry
    /** Creates the inspector the capture reads through (default {@link LiqEthCapture.createInspector}; tests substitute one). */
    createInspector?: (inspectorContext: ChainInspector.Context) => ChainInspectorEVM
    /** The beacon nodes (possibly none). */
    beacon: BeaconClient
    /** The profile's event cache. */
    logs: EthereumLogCache
    /** The environment the profile's endpoint variables are read from. */
    environment: NodeJS.ProcessEnv
  }

  /** One liqETH contract of a capture, with the interface and version it was matched to. */
  export interface ManifestContract {
    /** The contract. */
    contract: LiqEthContract
    /** Its address. */
    address: string
    /** The interface (artifact) that decodes it. */
    interfaceName: string
    /** Its version (1 when the artifact names none). */
    version: number
  }

  /** The events a capture read: as the node returned them, and decoded. */
  interface EventsRead {
    raw: EthereumLog[]
    decoded: DecodedEvent[]
  }

  /** The transactions a capture decoded and wrote, and those it could not decode. */
  interface TransactionsWritten {
    written: number
    failed: number
  }

  /** The beacon records a capture wrote, and the reads that failed. */
  interface BeaconWritten {
    written: number
    errors: string[]
  }

  /** How much of each kind a capture wrote. */
  export interface Counts {
    /** Argument-free views read. */
    views: number
    /** Of those, the ones that reverted. */
    viewErrors: number
    /** Calls with arguments made. */
    calls: number
    /** Of those, the ones that reverted (each array read ends with one). */
    callErrors: number
    /** Events read. */
    events: number
    /** Of those, the ones no interface decodes. */
    unknownEvents: number
    /** Event-emitting transactions decoded. */
    transactions: number
    /** Transactions that could not be decoded. */
    transactionErrors: number
    /** Keys in the pending-key queue. */
    pendingKeys: number
    /** Validator indexes StakingModule recorded. */
    validators: number
    /** Key digests read. */
    keys: number
    /** Operators read. */
    operators: number
    /** Beacon records written. */
    beaconRecords: number
  }

  /** What a capture wrote. */
  export interface Manifest {
    /** The profile. */
    network: string
    /** The chain id. */
    chainId: number
    /** The node, by host (or its variable). */
    rpc: string
    /** The beacon nodes, by host (or variable). */
    beacon: string[]
    /** The block read at. */
    block: number
    /** Its time. */
    blockTime: string
    /** The finalized block when the capture ran. */
    finalizedBlock: number
    /** The first block the events were read from. */
    deployBlock: number
    /** When the capture ran. */
    capturedAt: string
    /** The liqETH contracts, with the interface and version each was matched to. */
    contracts: ManifestContract[]
    /** How much of each kind was written. */
    counts: Counts
    /** Calls the deployment's versions lack (`<contract>.<function>/<arity>`). */
    skippedCalls: string[]
    /** The beacon reads that failed, with the reason. */
    beaconErrors: string[]
  }

  /**
   * Capture a deployment into a directory.
   *
   * @param context - Where to read from.
   * @param outputPath - The directory (created; files in it are replaced).
   * @param options - Overrides of {@link createLiqEthCaptureDefaultOptions}.
   * @returns The manifest (also written as {@link ManifestFilename}).
   */
  export async function run(context: Context, outputPath: string, options: LiqEthCaptureOptions = {}): Promise<Manifest> {
    const { registry, createInspector: create = createInspector } = context,
      inspector = create({ endpoint: registry.assertEndpoint(ChainKind.EVM), interfaces: registry.interfaces })
    try {
      return await capture(context, inspector, outputPath, options)
    } finally {
      inspector.close()
    }
  }

  /**
   * The Ethereum inspector a capture reads through.
   *
   * @param inspectorContext - The endpoint and the interfaces.
   * @returns The inspector; the capture closes it.
   */
  export function createInspector(inspectorContext: ChainInspector.Context): ChainInspectorEVM {
    return new ChainInspectorEVM(inspectorContext)
  }

  /** The capture itself, through one inspector. */
  async function capture(
    context: Context,
    inspector: ChainInspectorEVM,
    outputPath: string,
    options: LiqEthCaptureOptions
  ): Promise<Manifest> {
    const { network, registry } = context,
      { provider } = inspector,
      config = defaults({ ...options }, await createLiqEthCaptureDefaultOptions(provider)) as LiqEthCaptureConfig,
      { block } = config,
      [pinned, finalized] = [await provider.getBlock(block), await provider.getBlock(FinalizedTag)],
      deployment = LiqEthDeployment.create(registry),
      write = (file: string, value: unknown) => writeFile(outputPath, file, jsonUtils.toDocument(value))
    log.info(`[explorer] capturing ${network.name} at block ${block} into ${outputPath}`)
    Fs.mkdirSync(outputPath, { recursive: true })
    write(ContractsFilename, registry.ofChain(ChainKind.EVM))

    const states = await captureViews(context, inspector, block, write),
      views = new Map(
        deployment.contracts.map(member => [member.contract, viewValues(states.get(member.registered.address))])
      ),
      events = await captureEvents(context, inspector, block, finalized.number, outputPath),
      transactions = await captureTransactions(inspector, events, config.concurrency, write),
      pending = await capturePendingKeys(inspector, deployment, block, write),
      reader = new LiqEthReader(inspector, deployment, block, config.concurrency),
      found = await LiqEthCallPlan.read(reader, {
        views,
        events: events.decoded,
        pendingKeyHashes: pending?.pubkeyHashes ?? [],
        knownWallets: Object.keys(network.profile.ethereum.labels),
        contractAddresses: registry.ofChain(ChainKind.EVM).map(contract => contract.address)
      })
    ;[...reader.records].forEach(([key, records]) => write(Path.join(CallsSubpath, `${key}${JsonExtension}`), records))
    const beacon = await captureBeacon(context.beacon, found, write),
      manifest: Manifest = {
        network: network.name,
        chainId: network.profile.ethereum.chainId,
        rpc: NetworkEndpoint.describe(network.profile.ethereum.rpc),
        beacon: network.profile.ethereum.beacon.map(NetworkEndpoint.describe),
        block,
        blockTime: new Date(pinned.timestamp * ProtocolTiming.MsPerSecond).toISOString(),
        finalizedBlock: finalized.number,
        deployBlock: network.profile.ethereum.deployBlock,
        capturedAt: new Date().toISOString(),
        contracts: deployment.contracts.map(member => ({
          contract: member.contract,
          address: member.registered.address,
          interfaceName: member.registered.interfaceName,
          version: member.version
        })),
        counts: {
          views: [...states.values()].reduce((sum, state) => sum + state.entries.length, 0),
          viewErrors: [...states.values()].reduce((sum, state) => sum + state.entries.filter(entry => entry.error != null).length, 0),
          calls: reader.callCount,
          callErrors: reader.errorCount,
          events: events.raw.length,
          unknownEvents: events.decoded.filter(event => event.name === DecodedEvent.UnknownName).length,
          transactions: transactions.written,
          transactionErrors: transactions.failed,
          pendingKeys: pending?.pubkeyHashes.length ?? 0,
          validators: found.validatorIndexes.length,
          keys: found.keys.size,
          operators: found.operators.length,
          beaconRecords: beacon.written
        },
        skippedCalls: [...reader.skipped].sort(),
        beaconErrors: beacon.errors
      }
    write(ManifestFilename, manifest)
    log.info(`[explorer] captured ${network.name} at block ${block}: ${JSON.stringify(manifest.counts)}`)
    return manifest
  }

  /** Every registry contract's argument-free views, by address; one file per contract. */
  async function captureViews(
    context: Context,
    inspector: ChainInspectorEVM,
    block: number,
    write: (file: string, value: unknown) => void
  ): Promise<Map<string, ContractState>> {
    const contracts = context.registry
        .ofChain(ChainKind.EVM)
        .filter(contract => context.registry.interfaces.forAddress(ChainKind.EVM, contract.address) != null),
      states = new Map<string, ContractState>()
    for (const contract of contracts) {
      const state = await inspector.state(contract.address, { block })
      states.set(contract.address, state)
      write(Path.join(ViewsSubpath, `${contract.label}${JsonExtension}`), JSON.parse(ExplorerRenderer.state(OutputFormat.json, state)))
    }
    return states
  }

  /** A state's view values, by function name (reverted views left out). */
  function viewValues(state: ContractState): Map<string, DecodedValue> {
    return new Map((state?.entries ?? []).filter(entry => entry.error == null).map(entry => [entry.name, entry.value]))
  }

  /** Every log the registry's contracts emitted from the deploy block, raw and decoded. */
  async function captureEvents(
    context: Context,
    inspector: ChainInspectorEVM,
    block: number,
    finalizedBlock: number,
    outputPath: string
  ): Promise<EventsRead> {
    const addresses = context.registry.ofChain(ChainKind.EVM).map(contract => contract.address),
      raw = await context.logs.logs(
        new EthereumLogScanner(inspector.provider),
        addresses,
        context.network.profile.ethereum.deployBlock,
        block,
        finalizedBlock
      ),
      decoded = raw.map(entry => ({
        ...inspector.decodeLog(entry),
        block: EthereumLog.blockOf(entry),
        transactionHash: entry.transactionHash,
        logIndex: Number(entry.logIndex)
      }))
    writeFile(outputPath, RawEventsFile, raw.map(jsonUtils.toLine).join(""))
    writeFile(outputPath, DecodedEventsFile, decoded.map(jsonUtils.toLine).join(""))
    return { raw, decoded }
  }

  /** Each transaction that emitted an event, decoded; a failure is logged and counted. */
  async function captureTransactions(
    inspector: ChainInspectorEVM,
    events: EventsRead,
    concurrency: number,
    write: (file: string, value: unknown) => void
  ): Promise<TransactionsWritten> {
    const hashes = [...new Set(events.raw.map(entry => entry.transactionHash.toLowerCase()))],
      outcomes = await mapConcurrent(
        hashes,
        concurrency,
        hash =>
          inspector
            .transaction(hash)
            .then(transaction => {
              write(Path.join(TransactionsSubpath, `${hash}${JsonExtension}`), JSON.parse(ExplorerRenderer.transaction(OutputFormat.json, transaction)))
              return true
            })
            .catch(error => {
              log.warn(`[explorer] transaction ${hash} could not be decoded: ${error instanceof Error ? error.message : String(error)}`)
              return false
            })
      )
    return { written: outcomes.filter(Boolean).length, failed: outcomes.filter(outcome => !outcome).length }
  }

  /** The pending-key queue, read from KeyBondManager's storage at the slots its artifact's layout gives. */
  async function capturePendingKeys(
    inspector: ChainInspectorEVM,
    deployment: LiqEthDeployment,
    block: number,
    write: (file: string, value: unknown) => void
  ): Promise<LiqEthPendingKeys.Snapshot> {
    if (!deployment.has(LiqEthContract.KeyBondManager)) return undefined
    const { registered } = deployment.assert(LiqEthContract.KeyBondManager),
      layout = LiqEthPendingKeys.layoutOf(EthereumArtifactIndex.readStorageLayout(registered.interfaceSource)),
      snapshot = await LiqEthPendingKeys.read(inspector.provider, registered.address, layout, block)
    if (snapshot.length !== snapshot.pubkeyHashes.length)
      log.warn(`[explorer] ${LiqEthPendingKeys.ListVariable} records ${snapshot.length} keys but its links hold ${snapshot.pubkeyHashes.length}`)
    write(LiqEthCapture.PendingKeysFile, { ...snapshot, layout, artifact: registered.interfaceName })
    return snapshot
  }

  /** The beacon chain's genesis, spec, finalized header, and records of every validator and key the plan found. */
  async function captureBeacon(
    beacon: BeaconClient,
    found: LiqEthCallPlan.Result,
    write: (file: string, value: unknown) => void
  ): Promise<BeaconWritten> {
    const errors: string[] = []
    let written = 0
    if (!beacon.configured) return { written, errors: [NoBeaconMessage] }
    const indexes = found.validatorIndexes.map(String),
      pubkeys = [...found.keys.values()].filter(pubkey => pubkey != null && pubkey.length > 0).map(pubkey => pubkey.toLowerCase()),
      ids = [...new Set([...indexes, ...pubkeys])],
      read = async (file: string, request: () => Promise<unknown>) => {
        await request()
          .then(value => {
            write(Path.join(BeaconSubpath, file), value)
            written++
          })
          .catch(error => {
            if (!(error instanceof BeaconUnavailableError)) throw error
            log.warn(`[explorer] beacon ${file}: ${error.message}`)
            errors.push(`${file}: ${error.message}`)
          })
      }
    await read(BeaconFiles.genesis, () => beacon.genesis())
    await read(BeaconFiles.spec, () => beacon.spec())
    await read(BeaconFiles.finalizedHeader, () => beacon.header(BeaconClient.NamedState.finalized))
    for (const state of BeaconStates) {
      await read(`${ValidatorsFilePrefix}${state}${JsonExtension}`, () => beacon.validators(state, ids))
      await read(`${BalancesFilePrefix}${state}${JsonExtension}`, () => beacon.balances(state, indexes))
    }
    await read(BeaconFiles.pendingDeposits, async () => {
      const deposits = await beacon.pendingDeposits(BeaconClient.NamedState.head),
        ours = new Set(pubkeys)
      write(Path.join(BeaconSubpath, BeaconFiles.pendingDepositCount), { total: deposits.length })
      return deposits.map((deposit, position) => ({ position, ...deposit })).filter(deposit => ours.has(deposit.pubkey.toLowerCase()))
    })
    return { written, errors }
  }

  /** Write a file under the output directory, creating its directory. */
  function writeFile(outputPath: string, file: string, content: string): void {
    const path = Path.join(outputPath, file)
    Fs.mkdirSync(Path.dirname(path), { recursive: true })
    Fs.writeFileSync(path, content)
  }
}
