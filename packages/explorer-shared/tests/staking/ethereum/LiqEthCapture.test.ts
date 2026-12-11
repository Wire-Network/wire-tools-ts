import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import {
  BeaconClient,
  BeaconUnavailableError,
  DecodedEvent,
  DefaultConcurrency,
  DirectoryPublication,
  EthereumLogCache,
  EthereumLogScanner,
  EthereumProvider,
  LiqEthCapture,
  LiqEthContract,
  LiqEthDiscovery,
  LiqEthPendingKeys,
  StagedDirectory,
  StateEntryKind,
  TransactionStatus,
  type ContractState,
  type DecodedTransaction,
  type EthereumLog,
  type NetworkProfile,
  type StateOptions
} from "@wireio/explorer-shared"
import { ChainInspectorEVM } from "@wireio/explorer-shared/inspectors/evm"
import { ChainKind } from "@wireio/opp-typescript-models"
import { Deferred } from "@wireio/shared"
import { ethers } from "ethers"

import type { GetLogsFilter } from "../../events/eventFixtures.js"
import { FixedRegistry } from "../../platform/registry/registryFixtures.js"
import { InFlightCounter } from "../../utils/InFlightCounter.js"
import {
  contractAddress,
  createDeployment,
  createFakeInspector,
  PendingKeysStorageLayout,
  word,
  writeKeyBondManagerArtifact
} from "./stakingFixtures.js"

const FixedRegistryEndpoint = FixedRegistry.Endpoint

const Finalized = 990,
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
    registry: FixedRegistry,
    provider: Record<string, jest.Mock>,
    fake: ChainInspectorEVM

  beforeEach(() => {
    directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-capture-"))
    outputPath = Path.join(directory, "out")
    const artifact = writeKeyBondManagerArtifact(directory),
      { registry: fixed, contracts } = createDeployment()
    registry = fixed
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
    jest.restoreAllMocks()
    Fs.rmSync(directory, { recursive: true, force: true })
  })

  /** {@link context} as of `block`. */
  function contextAt(block: number): LiqEthCapture.Context {
    return { ...context, registry: registry.at(block) }
  }

  /** A written file, parsed. */
  function read(file: string): any {
    return JSON.parse(Fs.readFileSync(Path.join(outputPath, file), "utf8"))
  }

  it("writes every part of the deployment at the block its contracts are as of, and a manifest of it", async () => {
    const manifest = await LiqEthCapture.run(context, outputPath)
    expect(manifest).toMatchObject({
      network: "hoodi-test",
      chainId: 560_048,
      rpc: "rpc.example",
      block: FixedRegistry.Block,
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
    const manifest = await LiqEthCapture.run(contextAt(777), outputPath, { concurrency: 1 })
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

  it.each([
    [undefined, DefaultConcurrency],
    [1, 1],
    [3, 3]
  ])("reads a contract's views, at most %s at once", async (concurrency, peak) => {
    const counter = new InFlightCounter(),
      views = new ChainInspectorEVM({ endpoint: FixedRegistryEndpoint, interfaces: registry.interfaces })
    jest.spyOn(ethers.JsonRpcProvider.prototype, "call").mockImplementation(counter.count(() => word(0n)))
    Object.assign(fake, { state: jest.fn((address: string, options: StateOptions) => views.state(address, options)) })
    await LiqEthCapture.run(context, outputPath, { concurrency })
    views.close()
    expect(counter.peak).toBe(peak)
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
    const failure = expect(LiqEthCapture.run(contextAt(999_999), outputPath)).rejects.toThrow("the node has no block 999999")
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
      const { files: written } = await LiqEthCapture.run({ ...contextAt(400), logs: new EthereumLogCache(Path.join(directory, "empty")) }, outputPath)
      expect(written).not.toContain(transactionFile)
      expect(written).not.toContain(genesisFile)
      expect(files()).toEqual([...written, ...ownFiles, LiqEthCapture.ManifestFilename].sort())
      expect(read(LiqEthCapture.ManifestFilename)).toMatchObject({ block: 400, files: written })
    })

    it("leaves the earlier capture as it was when it fails", async () => {
      const earlier = await LiqEthCapture.run(context, outputPath)
      provider.getStorage.mockRejectedValue(new Error("node gone"))
      await expect(LiqEthCapture.run(contextAt(400), outputPath)).rejects.toThrow("node gone")
      expect(files()).toEqual([...earlier.files, LiqEthCapture.ManifestFilename].sort())
      expect(read(LiqEthCapture.ManifestFilename)).toMatchObject({ block: earlier.block })
      expect(read(Path.join(LiqEthCapture.ViewsSubpath, "StakingModule.json"))).toMatchObject({ block: earlier.block })
      expect(Fs.readdirSync(outputPath).filter(StagedDirectory.isReserved)).toEqual([])
    })

    it("fails when it cannot write a transaction, leaving the earlier capture as it was", async () => {
      const earlier = await LiqEthCapture.run(context, outputPath),
        { write } = StagedDirectory.prototype,
        transactionFile = Path.join(LiqEthCapture.TransactionsSubpath, `${Hash}.json`),
        transaction = read(transactionFile)
      jest.spyOn(StagedDirectory.prototype, "write").mockImplementation(function (this: StagedDirectory, file, content) {
        if (file === transactionFile) throw new Error("no space left on device")
        write.call(this, file, content)
      })
      await expect(LiqEthCapture.run(contextAt(600), outputPath)).rejects.toThrow("no space left on device")
      expect(files()).toEqual([...earlier.files, LiqEthCapture.ManifestFilename].sort())
      expect(read(transactionFile)).toEqual(transaction)
      expect(read(LiqEthCapture.ManifestFilename)).toMatchObject({ block: earlier.block, counts: { transactionErrors: 0 } })
    })

    it("waits, when it fails, for the transactions it was reading, and writes none of them", async () => {
      const earlier = await LiqEthCapture.run(context, outputPath),
        { write } = StagedDirectory.prototype,
        heldHash = `0x${"cd".repeat(32)}`,
        decode = jest.mocked(fake.transaction).getMockImplementation(),
        held = new Deferred<DecodedTransaction>(),
        refused = new Deferred<void>(),
        written: string[] = []
      provider.send.mockImplementation(async (method: string, [filter]: [GetLogsFilter]) =>
        method === EthereumLogScanner.GetLogsMethod && Number(filter.fromBlock) <= 500
          ? [createRawLog(), { ...createRawLog(), transactionHash: heldHash, logIndex: "0x1" }]
          : []
      )
      jest.mocked(fake.transaction).mockImplementation(id => (id === heldHash ? held.promise : decode(id)))
      jest.spyOn(StagedDirectory.prototype, "write").mockImplementation(function (this: StagedDirectory, file, content) {
        if (file.includes(Hash)) {
          refused.resolve()
          throw new Error("no space left on device")
        }
        write.call(this, file, content)
        written.push(file)
      })
      let settled = false
      const failing = LiqEthCapture.run({ ...contextAt(600), logs: new EthereumLogCache(Path.join(directory, "empty")) }, outputPath).finally(() => {
          settled = true
        }),
        failure = expect(failing).rejects.toThrow("no space left on device")
      await refused.promise
      await new Promise(resolve => setImmediate(resolve))
      expect(settled).toBe(false)
      expect(fake.close).toHaveBeenCalledTimes(1)
      held.resolve(await decode(heldHash))
      await failure
      expect(written).toContain(Path.join(LiqEthCapture.TransactionsSubpath, `${heldHash}.json`))
      expect(fake.close).toHaveBeenCalledTimes(2)
      expect(Fs.readdirSync(outputPath).filter(StagedDirectory.isReserved)).toEqual([])
      expect(files()).toEqual([...earlier.files, LiqEthCapture.ManifestFilename].sort())
      expect(read(LiqEthCapture.ManifestFilename)).toMatchObject({ block: earlier.block })
    })

    it("leaves the earlier capture as it was when a file cannot be put in place", async () => {
      const earlier = await LiqEthCapture.run({ ...context, beacon: answering }, outputPath),
        contentsOf = () => files().map(file => [file, Fs.readFileSync(Path.join(outputPath, file), "utf8")]),
        before = contentsOf(),
        contractsFile = Path.join(outputPath, LiqEthCapture.ContractsFilename),
        { rename } = Fs.promises,
        placed: string[] = []
      jest.spyOn(Fs.promises, "rename").mockImplementation(async (from, to) => {
        const place = !String(to).includes(DirectoryPublication.WorkSubpath)
        // One failure: the move after the first new file is in place.
        if (place && placed.length === 1) {
          placed.push("failed")
          throw new Error("disk full")
        }
        if (place) placed.push(String(to))
        return rename(from, to)
      })
      await expect(LiqEthCapture.run(contextAt(400), outputPath)).rejects.toThrow("which holds what it held before")
      expect(placed.slice(0, 2)).toEqual([contractsFile, "failed"])
      expect(earlier.files).toContain(Path.join(LiqEthCapture.TransactionsSubpath, `${Hash}.json`))
      expect(contentsOf()).toEqual(before)
    })

    it("puts back the earlier capture a killed one was replacing, even when it fails itself", async () => {
      await LiqEthCapture.run(context, outputPath)
      const contentsOf = () => files().map(file => [file, Fs.readFileSync(Path.join(outputPath, file), "utf8")]),
        before = contentsOf(),
        { rename } = Fs.promises
      let moves = 3
      jest.spyOn(Fs.promises, "rename").mockImplementation(async (from, to) => {
        moves -= 1
        if (moves < 0) throw new Error("killed")
        return rename(from, to)
      })
      await expect(LiqEthCapture.run(contextAt(400), outputPath)).rejects.toThrow()
      jest.restoreAllMocks()
      expect(files()).not.toContain(LiqEthCapture.ManifestFilename)
      provider.getBlock.mockRejectedValue(new Error("node gone"))
      await expect(LiqEthCapture.run(contextAt(400), outputPath)).rejects.toThrow("node gone")
      expect(contentsOf()).toEqual(before)
    })

    it("removes what the capture that published meanwhile wrote, not what was there when it began", async () => {
      provider.send.mockResolvedValue([])
      const manifests = await Promise.all([
          LiqEthCapture.run({ ...context, logs: new EthereumLogCache(Path.join(directory, "empty")) }, outputPath),
          LiqEthCapture.run({ ...contextAt(400), beacon: answering }, outputPath)
        ]),
        { block } = read(LiqEthCapture.ManifestFilename),
        last = manifests.find(manifest => manifest.block === block)
      expect(files()).toEqual([...last.files, LiqEthCapture.ManifestFilename].sort())
    })

    it("refuses a subdirectory that is a link to another directory, changing nothing there", async () => {
      const elsewherePath = Path.join(directory, "elsewhere")
      ;[outputPath, elsewherePath].forEach(path => Fs.mkdirSync(path))
      Fs.writeFileSync(Path.join(elsewherePath, `${Hash}.json`), "theirs")
      Fs.symlinkSync(elsewherePath, Path.join(outputPath, LiqEthCapture.TransactionsSubpath))
      await expect(LiqEthCapture.run(context, outputPath)).rejects.toThrow(`${LiqEthCapture.TransactionsSubpath} is a symbolic link`)
      expect(Fs.readdirSync(elsewherePath)).toEqual([`${Hash}.json`])
      expect(Fs.readFileSync(Path.join(elsewherePath, `${Hash}.json`), "utf8")).toBe("theirs")
      expect(Fs.readdirSync(outputPath)).toEqual([LiqEthCapture.TransactionsSubpath])
    })

    it("fails when it cannot tell whether there is one, leaving it as it was", async () => {
      const earlier = await LiqEthCapture.run(context, outputPath),
        { lstatSync } = Fs,
        manifestFile = Path.join(outputPath, LiqEthCapture.ManifestFilename)
      jest.spyOn(Fs, "lstatSync").mockImplementation(((file: string) => {
        if (file === manifestFile) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" })
        return lstatSync(file)
      }) as typeof Fs.lstatSync)
      await expect(LiqEthCapture.run(contextAt(400), outputPath)).rejects.toThrow("EIO")
      expect(files()).toEqual([...earlier.files, LiqEthCapture.ManifestFilename].sort())
      expect(read(LiqEthCapture.ManifestFilename)).toMatchObject({ block: earlier.block })
    })

    it.each([
      ["its manifest", LiqEthCapture.ManifestFilename, "readFileSync" as const, "cannot be read"],
      ["a file it lists", Path.join(LiqEthCapture.TransactionsSubpath, `${Hash}.json`), "lstatSync" as const, "EIO"]
    ])("fails when it cannot read %s, so that the next one still removes its files", async (_what, file, operation, message) => {
      const earlier = await LiqEthCapture.run(context, outputPath),
        unreadable = Path.join(outputPath, file),
        original = Fs[operation] as (path: string, ...rest: unknown[]) => unknown
      expect(earlier.files).toContain(Path.join(LiqEthCapture.TransactionsSubpath, `${Hash}.json`))
      jest.spyOn(Fs, operation).mockImplementation(((path: string, ...rest: unknown[]) => {
        if (path === unreadable) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" })
        return original(path, ...rest)
      }) as never)
      await expect(LiqEthCapture.run(contextAt(400), outputPath)).rejects.toThrow(message)
      jest.mocked(Fs[operation]).mockRestore()
      expect(files()).toEqual([...earlier.files, LiqEthCapture.ManifestFilename].sort())
      expect(read(LiqEthCapture.ManifestFilename)).toMatchObject({ block: earlier.block })

      const next = await LiqEthCapture.run(contextAt(400), outputPath)
      expect(next.counts.transactions).toBe(0)
      expect(files()).toEqual([...next.files, LiqEthCapture.ManifestFilename].sort())
    })

    it("stays as it was when the number of reads in flight is none", async () => {
      const earlier = await LiqEthCapture.run(context, outputPath)
      await expect(LiqEthCapture.run(context, outputPath, { concurrency: Number.NaN })).rejects.toThrow("concurrency must be")
      expect(files()).toEqual([...earlier.files, LiqEthCapture.ManifestFilename].sort())
      expect(read(LiqEthCapture.ManifestFilename)).toMatchObject({ counts: { transactions: 1 } })
    })

    it("changes nothing when a file that is not the earlier one's has the name of one it writes", async () => {
      provider.send.mockResolvedValueOnce([])
      const transactionFile = Path.join(LiqEthCapture.TransactionsSubpath, `${Hash}.json`),
        earlier = await LiqEthCapture.run(contextAt(400), outputPath)
      expect(earlier.files).not.toContain(transactionFile)
      Fs.mkdirSync(Path.join(outputPath, LiqEthCapture.TransactionsSubpath), { recursive: true })
      Fs.writeFileSync(Path.join(outputPath, transactionFile), "mine")
      await expect(LiqEthCapture.run(context, outputPath)).rejects.toThrow(`holds ${transactionFile}, which no earlier run wrote`)
      expect(files()).toEqual([...earlier.files, transactionFile, LiqEthCapture.ManifestFilename].sort())
      expect(Fs.readFileSync(Path.join(outputPath, transactionFile), "utf8")).toBe("mine")
      expect(read(LiqEthCapture.ManifestFilename)).toMatchObject({ block: earlier.block })
    })
  })

  describe("into a directory that holds no capture", () => {
    it.each([
      ["a file of the name of one it writes", LiqEthCapture.ContractsFilename, "mine"],
      ["a manifest that is not a capture's", LiqEthCapture.ManifestFilename, JSON.stringify({ files: ["notes.txt"] })]
    ])("changes nothing when there is %s", async (_what, file, content) => {
      const own = { [file]: content, "notes.txt": "mine" }
      Fs.mkdirSync(outputPath)
      Object.entries(own).forEach(([name, text]) => Fs.writeFileSync(Path.join(outputPath, name), text))
      await expect(LiqEthCapture.run(context, outputPath)).rejects.toThrow(`${outputPath} holds ${file}, which no earlier run wrote`)
      expect(Fs.readdirSync(outputPath).sort()).toEqual(Object.keys(own).sort())
      Object.entries(own).forEach(([name, text]) => expect(Fs.readFileSync(Path.join(outputPath, name), "utf8")).toBe(text))
    })

    it("leaves the files there that have other names", async () => {
      Fs.mkdirSync(outputPath)
      Fs.writeFileSync(Path.join(outputPath, "notes.txt"), "mine")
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
