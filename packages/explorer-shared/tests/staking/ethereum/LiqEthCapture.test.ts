import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import {
  BeaconClient,
  BeaconUnavailableError,
  DecodedEvent,
  EthereumLogCache,
  EthereumLogScanner,
  EthereumProvider,
  LiqEthCapture,
  LiqEthContract,
  LiqEthDiscovery,
  LiqEthPendingKeys,
  LiqEthReader,
  StagedDirectory,
  StateEntryKind,
  TransactionStatus,
  type ContractState,
  type DecodedTransaction,
  type EthereumLog,
  type NetworkProfile,
  type StateOptions
} from "@wireio/explorer-shared"
import type { ChainInspectorEVM } from "@wireio/explorer-shared/inspectors/evm"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ethers } from "ethers"

import type { GetLogsFilter } from "../../events/eventFixtures.js"
import { FixedRegistry } from "../../platform/registry/registryFixtures.js"
import {
  contractAddress,
  createDeployment,
  createFakeInspector,
  PendingKeysStorageLayout,
  word,
  writeKeyBondManagerArtifact
} from "./stakingFixtures.js"

const FixedRegistryEndpoint = FixedRegistry.Endpoint

const Latest = 1_000,
  Finalized = 990,
  DeployBlock = 100,
  Deployer = "0x8950f8c02FC146068F05C795B6Bc313A90290800",
  KeyDigest = 2n ** 64n + 1n,
  PendingKey = `0x${"77".repeat(32)}`,
  Hash = `0x${"ab".repeat(32)}`

/** One raw log the deployment's StakingModule emitted. */
function createRawLog(): EthereumLog {
  return {
    address: contractAddress(LiqEthContract.StakingModule).toLowerCase(),
    topics: [ethers.id("Deposited(uint256)")],
    data: ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [KeyDigest]),
    blockNumber: "0x1f4",
    blockHash: `0x${"01".repeat(32)}`,
    transactionHash: Hash,
    transactionIndex: "0x0",
    logIndex: "0x0",
    removed: false
  }
}

describe("LiqEthCapture", () => {
  let directory: string,
    outputPath: string,
    context: LiqEthCapture.Context,
    provider: Record<string, jest.Mock>,
    fake: ChainInspectorEVM

  beforeEach(() => {
    directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-capture-"))
    outputPath = Path.join(directory, "out")
    const artifact = writeKeyBondManagerArtifact(directory),
      { registry, contracts } = createDeployment()
    contracts.find(contract => contract.label === LiqEthContract.KeyBondManager).interfaceSource = artifact
    const layout = LiqEthPendingKeys.layoutOf(PendingKeysStorageLayout),
      storage = new Map([
        [layout.headSlot, PendingKey],
        [layout.lengthSlot, word(1n)]
      ]),
      { inspector } = createFakeInspector((_contract, name) => (name === "getKey" ? { operator: Deployer, pubkey: `0x${"cc".repeat(48)}` } : 1n)),
      views: Partial<Record<LiqEthContract, ContractState["entries"]>> = {
        [LiqEthContract.StakingModule]: [{ kind: StateEntryKind.view, name: "getAllValIndexes", value: [42n] }],
        [LiqEthContract.WithdrawalQueue]: [{ kind: StateEntryKind.view, name: "nextId", value: 0n }],
        [LiqEthContract.LiqEthToken]: [{ kind: StateEntryKind.view, name: "paused", error: { name: "Unreadable", arguments: [] } }]
      }
    provider = {
      getBlockNumber: jest.fn(async () => Latest),
      getBlock: jest.fn(async (tag: number | string) => ({ number: tag === LiqEthCapture.FinalizedTag ? Finalized : tag, timestamp: 1_700_000_000 })),
      getStorage: jest.fn(async (_address: string, slot: bigint) => storage.get(BigInt(slot)) ?? word(0n)),
      send: jest.fn(async (method: string, [filter]: [GetLogsFilter]) =>
        method === EthereumLogScanner.GetLogsMethod && Number(filter.fromBlock) <= 500 ? [createRawLog()] : []
      )
    }
    Object.assign(inspector, {
      provider,
      state: jest.fn(async (address: string, options: StateOptions): Promise<ContractState> => ({
        chain: ChainKind.EVM,
        target: { address },
        block: options.block,
        entries: views[contracts.find(contract => contract.address === address).label as LiqEthContract] ?? []
      })),
      decodeLog: jest.fn(() => ({
        emitter: { address: contractAddress(LiqEthContract.StakingModule) },
        name: "Deposited",
        arguments: [{ name: "id", type: "uint256", value: KeyDigest }]
      })),
      transaction: jest.fn(async (id: string): Promise<DecodedTransaction> => ({
        chain: ChainKind.EVM,
        id,
        block: 500,
        time: new Date(1_700_000_000_000),
        status: TransactionStatus.success,
        sender: { address: Deployer },
        calls: [],
        balanceChanges: [],
        details: []
      }))
    })
    const network: NetworkProfile.Named = {
      name: "hoodi-test",
      profile: {
        ethereum: {
          chainId: 560_048,
          rpc: { url: "https://rpc.example/key/secret" },
          beacon: [],
          addressBook: Path.join(directory, "book.json"),
          deployBlock: DeployBlock,
          labels: { [Deployer]: "deployer" }
        }
      }
    }
    fake = inspector as ChainInspectorEVM
    Object.assign(fake, { close: jest.fn() })
    context = {
      network,
      registry,
      createInspector: jest.fn(() => fake),
      beacon: BeaconClient.create([]),
      logs: new EthereumLogCache(Path.join(directory, "cache")),
      environment: {}
    }
  })

  afterEach(() => {
    jest.useRealTimers()
    Fs.rmSync(directory, { recursive: true, force: true })
  })

  /** A written file, parsed. */
  function read(file: string): any {
    return JSON.parse(Fs.readFileSync(Path.join(outputPath, file), "utf8"))
  }

  it("writes every part of the deployment at a block a few below the latest, and a manifest of it", async () => {
    const manifest = await LiqEthCapture.run(context, outputPath)
    expect(manifest).toMatchObject({
      network: "hoodi-test",
      chainId: 560_048,
      rpc: "rpc.example",
      block: Latest - LiqEthReader.PinDepth,
      finalizedBlock: Finalized,
      deployBlock: DeployBlock,
      blockTime: new Date(1_700_000_000_000).toISOString(),
      beaconErrors: [LiqEthCapture.NoBeaconMessage]
    })
    expect(manifest.contracts.map(contract => [contract.contract, contract.version])).toContainEqual([LiqEthContract.KeyBondManager, 3])
    expect(manifest.counts).toMatchObject({ events: 1, unknownEvents: 0, transactions: 1, transactionErrors: 0, pendingKeys: 1, validators: 1, viewErrors: 1 })
    expect(read(LiqEthCapture.ManifestFilename)).toMatchObject({ block: manifest.block, counts: manifest.counts })
    expect(read(LiqEthCapture.ContractsFilename)).toHaveLength(manifest.contracts.length)
    expect(read(Path.join(LiqEthCapture.ViewsSubpath, "StakingModule.json"))).toMatchObject({
      chain: "EVM",
      block: manifest.block,
      entries: [{ name: "getAllValIndexes", value: ["42"] }]
    })
    expect(read(LiqEthCapture.PendingKeysFile)).toMatchObject({ pubkeyHashes: [PendingKey], length: 1, artifact: "KeyBondManagerV3" })
    expect(read(Path.join(LiqEthCapture.TransactionsSubpath, `${Hash}.json`))).toMatchObject({ id: Hash, chain: "EVM" })
    expect(Fs.readFileSync(Path.join(outputPath, LiqEthCapture.RawEventsFile), "utf8").trim().split("\n")).toHaveLength(1)
    expect(JSON.parse(Fs.readFileSync(Path.join(outputPath, LiqEthCapture.DecodedEventsFile), "utf8"))).toMatchObject({
      name: "Deposited",
      block: 500,
      transactionHash: Hash,
      arguments: [{ value: KeyDigest.toString() }]
    })
  })

  it("writes each call with arguments, keyed by contract and function, including the keys the events and the queue name", async () => {
    const manifest = await LiqEthCapture.run(context, outputPath, { block: 777, concurrency: 1 })
    expect(manifest.block).toBe(777)
    expect(read(Path.join(LiqEthCapture.CallsSubpath, "KeyBondManager.getKey.json")).map((record: any) => record.arguments[0])).toEqual([
      PendingKey,
      `0x${KeyDigest.toString(16).padStart(64, "0")}`
    ])
    expect(read(Path.join(LiqEthCapture.CallsSubpath, "KeyBondManager.ops.json"))).toEqual([
      { arguments: [ethers.getAddress(Deployer)], entry: { kind: "view", name: "ops", value: "1" } }
    ])
    expect(manifest.skippedCalls).toContain("KeyBondManager.retiredPubkeys/1")
  })

  it("reads the keys V1 took from the calls its upload events name", async () => {
    const pubkey = `0x${"dd".repeat(48)}`
    Object.assign(fake, {
      decodeLog: jest.fn(() => ({
        emitter: { address: contractAddress(LiqEthContract.StakingModule) },
        name: LiqEthDiscovery.KeyUploadedEvent,
        arguments: [{ name: "id", type: "uint256", value: 1n }]
      })),
      transactionCall: jest.fn(async () => ({
        function: LiqEthDiscovery.UploadKeyFunction,
        arguments: [{ name: LiqEthDiscovery.PubkeyMember, type: "bytes", value: pubkey }],
        accounts: []
      }))
    })
    await LiqEthCapture.run(context, outputPath)
    expect(fake.transactionCall).toHaveBeenCalledWith(Hash)
    expect(read(Path.join(LiqEthCapture.CallsSubpath, "KeyBondManager.getKey.json")).map((record: any) => record.arguments[0])).toEqual([
      PendingKey,
      LiqEthDiscovery.pubkeyDigest(pubkey)
    ])
  })

  it("reads through an inspector on the registry's Ethereum endpoint, and closes it", async () => {
    await LiqEthCapture.run(context, outputPath)
    expect(context.createInspector).toHaveBeenCalledWith({ endpoint: FixedRegistryEndpoint, interfaces: context.registry.interfaces })
    expect(fake.close).toHaveBeenCalledTimes(1)
  })

  it("closes the inspector when the capture fails", async () => {
    provider.getBlock.mockRejectedValue(new Error("node gone"))
    await expect(LiqEthCapture.run(context, outputPath)).rejects.toThrow("node gone")
    expect(fake.close).toHaveBeenCalledTimes(1)
  })

  it("fails, naming the block, when the node does not have it", async () => {
    provider.getBlock.mockResolvedValue(null)
    jest.useFakeTimers()
    const failure = expect(LiqEthCapture.run(context, outputPath, { block: 999_999 })).rejects.toThrow("the node has no block 999999")
    await jest.advanceTimersByTimeAsync(EthereumProvider.DefaultTransientAttempts * EthereumProvider.DefaultTransientDelayMs)
    await failure
  })

  it("never writes a keyed endpoint's path into the manifest", async () => {
    await LiqEthCapture.run(context, outputPath)
    expect(Fs.readFileSync(Path.join(outputPath, LiqEthCapture.ManifestFilename), "utf8")).not.toContain("secret")
  })

  it("logs and counts a transaction it cannot decode, and carries on", async () => {
    ;(fake.transaction as jest.Mock).mockRejectedValue(new Error("node gone"))
    const manifest = await LiqEthCapture.run(context, outputPath)
    expect(manifest.counts).toMatchObject({ transactions: 0, transactionErrors: 1 })
  })

  it("reads the beacon chain's records of the validators and keys it found, keeping only the pending deposits that are ours", async () => {
    const pubkey = `0x${"cc".repeat(48)}`,
      beacon = {
        configured: true,
        genesis: jest.fn(async () => ({ genesis_time: "1" })),
        spec: jest.fn(async () => ({ SECONDS_PER_SLOT: "12" })),
        finalityCheckpoints: jest.fn(async () => ({ finalized: { epoch: "142046", root: "0x" } })),
        validators: jest.fn(async () => [{ index: "42" }]),
        balances: jest.fn(async () => [{ index: "42", balance: "32000000000" }]),
        pendingDeposits: jest.fn(async () => [{ pubkey: `0x${"dd".repeat(48)}` }, { pubkey: pubkey.toUpperCase().replace("0X", "0x") }])
      }
    context.beacon = beacon as unknown as BeaconClient
    const manifest = await LiqEthCapture.run(context, outputPath)
    expect(beacon.validators).toHaveBeenCalledWith(BeaconClient.NamedState.head, ["42", pubkey])
    expect(beacon.balances).toHaveBeenCalledWith(BeaconClient.NamedState.finalized, ["42"])
    expect(beacon.finalityCheckpoints).toHaveBeenCalledWith(BeaconClient.NamedState.head)
    expect(read(Path.join(LiqEthCapture.BeaconSubpath, LiqEthCapture.BeaconFiles.finalityCheckpoints))).toEqual({ finalized: { epoch: "142046", root: "0x" } })
    expect(read(Path.join(LiqEthCapture.BeaconSubpath, LiqEthCapture.BeaconFiles.pendingDeposits))).toEqual([
      { position: 1, pubkey: pubkey.toUpperCase().replace("0X", "0x") }
    ])
    expect(read(Path.join(LiqEthCapture.BeaconSubpath, LiqEthCapture.BeaconFiles.pendingDepositCount))).toEqual({ total: 2 })
    expect(manifest.counts.beaconRecords).toBe(8)
    expect(manifest.beaconErrors).toEqual([])
  })

  it("records a beacon read no node answered, and carries on", async () => {
    const beacon = {
        configured: true,
        genesis: jest.fn(async () => {
          throw new BeaconUnavailableError("beacon unavailable: no node answered /eth/v1/beacon/genesis (beacon.example)")
        }),
        spec: jest.fn(async () => ({})),
        finalityCheckpoints: jest.fn(async () => ({})),
        validators: jest.fn(async () => []),
        balances: jest.fn(async () => []),
        pendingDeposits: jest.fn(async () => [])
      }
    context.beacon = beacon as unknown as BeaconClient
    const manifest = await LiqEthCapture.run(context, outputPath)
    expect(manifest.beaconErrors).toEqual([`${LiqEthCapture.BeaconFiles.genesis}: beacon unavailable: no node answered /eth/v1/beacon/genesis (beacon.example)`])
    expect(manifest.counts.beaconRecords).toBe(7)
  })

  describe("into a directory that holds an earlier capture", () => {
    /** A beacon chain every read of which answers. */
    const answering = {
      configured: true,
      genesis: async () => ({}),
      spec: async () => ({}),
      finalityCheckpoints: async () => ({}),
      validators: async () => [],
      balances: async () => [],
      pendingDeposits: async () => []
    } as unknown as BeaconClient

    /** Every file in the directory, as paths under it, sorted. */
    function files(): string[] {
      return (Fs.readdirSync(outputPath, { recursive: true }) as string[]).filter(file => Fs.statSync(Path.join(outputPath, file)).isFile()).sort()
    }

    it("leaves only the files its manifest lists, and those no capture wrote", async () => {
      const transactionFile = Path.join(LiqEthCapture.TransactionsSubpath, `${Hash}.json`),
        genesisFile = Path.join(LiqEthCapture.BeaconSubpath, LiqEthCapture.BeaconFiles.genesis),
        ownFiles = ["notes.txt", Path.join(LiqEthCapture.TransactionsSubpath, "mine.json")],
        earlier = await LiqEthCapture.run({ ...context, beacon: answering }, outputPath)
      ownFiles.forEach(file => Fs.writeFileSync(Path.join(outputPath, file), "mine"))
      expect(earlier.files).toEqual(expect.arrayContaining([LiqEthCapture.ContractsFilename, transactionFile, genesisFile]))
      expect(files()).toEqual([...earlier.files, ...ownFiles, LiqEthCapture.ManifestFilename].sort())

      provider.send.mockResolvedValue([])
      const { files: written } = await LiqEthCapture.run({ ...context, logs: new EthereumLogCache(Path.join(directory, "empty")) }, outputPath, { block: 400 })
      expect(written).not.toContain(transactionFile)
      expect(written).not.toContain(genesisFile)
      expect(files()).toEqual([...written, ...ownFiles, LiqEthCapture.ManifestFilename].sort())
      expect(read(LiqEthCapture.ManifestFilename)).toMatchObject({ block: 400, files: written })
    })

    it("leaves the earlier capture as it was when it fails", async () => {
      const earlier = await LiqEthCapture.run(context, outputPath)
      provider.getStorage.mockRejectedValue(new Error("node gone"))
      await expect(LiqEthCapture.run(context, outputPath, { block: 400 })).rejects.toThrow("node gone")
      expect(files()).toEqual([...earlier.files, LiqEthCapture.ManifestFilename].sort())
      expect(read(LiqEthCapture.ManifestFilename)).toMatchObject({ block: earlier.block })
      expect(read(Path.join(LiqEthCapture.ViewsSubpath, "StakingModule.json"))).toMatchObject({ block: earlier.block })
      expect(Fs.existsSync(Path.join(outputPath, StagedDirectory.StagingSubpath))).toBe(false)
    })

    it("removes nothing a manifest that is not a capture's lists", async () => {
      Fs.mkdirSync(outputPath)
      Fs.writeFileSync(Path.join(outputPath, "notes.txt"), "mine")
      Fs.writeFileSync(Path.join(outputPath, LiqEthCapture.ManifestFilename), JSON.stringify({ files: ["notes.txt"] }))
      await LiqEthCapture.run(context, outputPath)
      expect(Fs.readFileSync(Path.join(outputPath, "notes.txt"), "utf8")).toBe("mine")
    })
  })

  it("creates no directory when it fails before it writes anything", async () => {
    provider.getBlock.mockRejectedValue(new Error("node gone"))
    await expect(LiqEthCapture.run(context, outputPath)).rejects.toThrow("node gone")
    expect(Fs.existsSync(outputPath)).toBe(false)
  })

  it("counts an undecodable event as unknown", async () => {
    ;(fake.decodeLog as jest.Mock).mockReturnValue({ emitter: { address: Deployer }, name: DecodedEvent.UnknownName, arguments: [] })
    expect((await LiqEthCapture.run(context, outputPath)).counts.unknownEvents).toBe(1)
  })
})
