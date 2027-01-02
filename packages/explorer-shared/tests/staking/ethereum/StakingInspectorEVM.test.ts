import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import {
  BeaconBalanceSource,
  BeaconBalanceStore,
  BeaconClient,
  BeaconUnavailableError,
  BeaconValidatorStatus,
  EthereumLogCache,
  EthereumLogScanner,
  EthereumProvider,
  HttpError,
  LiqEthContract,
  LiqEthDiscovery,
  LiqEthPendingKeys,
  LiqEthYieldRounds,
  StakingBalanceRecordOutcome,
  StakingBalanceRecordReason,
  StakingEarningsBasis,
  StakingInspector,
  StakingInspectorEVM,
  StakingOperatorVerdict,
  StakingRoundState,
  StakingSubmittalState,
  StakingYieldWindow,
  StakingValidator,
  StakingValidatorStage,
  type DecodedEvent,
  type DecodedValue,
  type EthereumLog,
  type NetworkProfile,
  type StakingBalanceRecord
} from "@wireio/explorer-shared"
import { ChainInspectorEVM } from "@wireio/explorer-shared/inspectors/evm"
import { ChainKind } from "@wireio/opp-typescript-models"
import { Logger } from "@wireio/shared"
import { ethers } from "ethers"
import { match } from "ts-pattern"

import type { GetLogsFilter } from "../../events/eventFixtures.js"
import { FixedRegistry } from "../../platform/registry/registryFixtures.js"
import {
  Bdj5Snapshot,
  contractAddress,
  createDeployment,
  createFakeInspector,
  LiveAbis,
  PendingKeysStorageLayout,
  word,
  writeKeyBondManagerArtifact,
  type DeploymentFixture,
  type FakeAnswer
} from "./stakingFixtures.js"

const Finalized = 990,
  DeployBlock = 100,
  LogBlock = 500,
  BlockTimestamp = 1_796_000_000,
  Deployer = ethers.getAddress("0x8950f8c02fc146068f05c795b6bc313a90290800"),
  X = ethers.getAddress("0x22abc0da6dd4a6b36c7007ec06fdf8f89552a2e8"),
  Purse = ethers.getAddress("0x00000000000000000000000000000000000000f5"),
  Ether = 10n ** 18n,
  ValidatorIndex = 1_657_045n,
  ActivePubkey = `0x${"aa".repeat(48)}`,
  DepositedPubkey = `0x${"bb".repeat(48)}`,
  RegisteredPubkey = `0x${"cc".repeat(48)}`,
  ActiveDigest = LiqEthDiscovery.pubkeyDigest(ActivePubkey),
  DepositedDigest = LiqEthDiscovery.pubkeyDigest(DepositedPubkey),
  RegisteredDigest = LiqEthDiscovery.pubkeyDigest(RegisteredPubkey),
  UploadHash = `0x${"01".repeat(32)}`,
  DepositHash = `0x${"02".repeat(32)}`,
  DepositedTopic = ethers.id("Deposited(uint256)"),
  UploadedTopic = ethers.id("KeyUploaded(uint256,address)"),
  SubmittedTopic = ethers.id("YieldSubmitted(uint64,address)"),
  FinalizedTopic = ethers.id("Finalized(uint64,address,uint256,int256)"),
  SubmitHash = `0x${"03".repeat(32)}`,
  FinalizeHash = `0x${"04".repeat(32)}`,
  RoundTarget = BigInt(Bdj5Snapshot.ts),
  Genesis = { genesis_time: "1742213400" },
  Spec = { SECONDS_PER_SLOT: "12", SLOTS_PER_EPOCH: "32", [StakingInspectorEVM.ChurnLimitKey]: "256000000000" },
  /** The slot of the finalized epoch the beacon node reports. */
  FinalizedSlot = 4_000_000,
  /** The slot running at {@link BlockTimestamp}. */
  PinnedSlot = Math.floor((BlockTimestamp - Number(Genesis.genesis_time)) / Number(Spec.SECONDS_PER_SLOT))

/** A raw log a contract (the StakingModule unless named) emitted at {@link LogBlock}. */
function rawLog(topic: string, transactionHash: string, logIndex: number, contract = LiqEthContract.StakingModule): EthereumLog {
  return {
    address: contractAddress(contract).toLowerCase(),
    topics: [topic],
    data: "0x",
    blockNumber: ethers.toQuantity(LogBlock),
    blockHash: `0x${"0f".repeat(32)}`,
    transactionHash,
    transactionIndex: "0x0",
    logIndex: ethers.toQuantity(logIndex),
    removed: false
  }
}

/** The event a raw log decodes to: V1's upload of the active key, the deposit of the waiting one, or the deployer's submission and win of bdj5's first round. */
function decodeLog(entry: EthereumLog): DecodedEvent {
  const emitter = { address: ethers.getAddress(entry.address) },
    target = { name: LiqEthYieldRounds.TargetMember, type: "uint64", value: RoundTarget }
  return match(entry.topics[0])
    .with(UploadedTopic, () => ({
      emitter,
      name: LiqEthDiscovery.KeyUploadedEvent,
      arguments: [{ name: "id", type: "uint256", value: 1n }, { name: "operator", type: "address", value: Deployer }]
    }))
    .with(SubmittedTopic, () => ({
      emitter,
      name: LiqEthYieldRounds.SubmittedEvent,
      arguments: [target, { name: LiqEthYieldRounds.ProposerMember, type: "address", value: Deployer }]
    }))
    .with(FinalizedTopic, () => ({
      emitter,
      name: LiqEthYieldRounds.FinalizedEvent,
      arguments: [target, { name: LiqEthYieldRounds.WinnerMember, type: "address", value: Deployer }]
    }))
    .otherwise(() => ({ emitter, name: LiqEthDiscovery.DepositedEvent, arguments: [{ name: "id", type: "uint256", value: BigInt(DepositedDigest) }] }))
}

/** Each key KeyBondManager stores, by digest. */
const Keys = new Map<string, DecodedValue>([
  [ActiveDigest, { operator: Deployer, pubkey: ActivePubkey, signature: "0x", status: 1n, activeTime: 0n }],
  [DepositedDigest, { operator: X, pubkey: DepositedPubkey, signature: "0x", status: 1n, activeTime: BigInt(BlockTimestamp) }],
  [RegisteredDigest, { operator: Deployer, pubkey: RegisteredPubkey, signature: "0x", status: 0n, activeTime: 0n }]
])

/** The contracts' answers: the deployer bonded with no spare key, X with no purse. */
function answer(_contract: LiqEthContract, name: string, [first]: DecodedValue[]): FakeAnswer {
  const answers: Record<string, () => FakeAnswer> = {
    getAllValIndexes: () => [ValidatorIndex],
    getKeyMetaByindex: () => ({ exists: true, id: BigInt(ActiveDigest), operator: Deployer, status: 1n }),
    getKey: () => Keys.get(String(first)) ?? { operator: ethers.ZeroAddress, pubkey: "0x", signature: "0x", status: 0n, activeTime: 0n },
    valIndexByPubkeyHash: () => (first === ActiveDigest ? ValidatorIndex : 0n),
    validatorByIndex: () => ({
      activationEpoch: 90n,
      exitEpoch: 0n,
      withdrawableEpoch: 0n,
      withdrawn: false,
      fullExitStakeGwei: 0n,
      exitRequestExpiresAt: 0n
    }),
    ops: () => ({ bondShares: 1n, penalties: 0n, depositFees: 0n, purse: first === Deployer ? Purse : ethers.ZeroAddress }),
    bondTokensOf: () => (first === Deployer ? 64n * Ether : 32n * Ether),
    excessKeyBondedCapacity: () => (first === Deployer ? 0n : { revert: "LIQETH_OperatorNotInitialized" }),
    reservedBond: () => 64n * Ether,
    GENESIS_TIME: () => BigInt(Genesis.genesis_time),
    SECONDS_PER_SLOT: () => BigInt(Spec.SECONDS_PER_SLOT),
    SLOTS_PER_EPOCH: () => BigInt(Spec.SLOTS_PER_EPOCH)
  }
  return answers[name]?.()
}

/** A beacon node running the active key and queueing the deposited one. */
function createBeacon(): BeaconClient {
  return {
    configured: true,
    genesis: jest.fn(async () => Genesis),
    spec: jest.fn(async () => Spec),
    describe: jest.fn(() => "beacon.example"),
    finalityCheckpoints: jest.fn(async () => ({ finalized: { epoch: String(FinalizedSlot / Number(Spec.SLOTS_PER_EPOCH)), root: "0x" } })),
    balances: jest.fn(async () => [{ index: String(ValidatorIndex), balance: "32083000000" }]),
    validators: jest.fn(async () => [
      {
        index: String(ValidatorIndex),
        balance: "32083000000",
        status: BeaconValidatorStatus.active_ongoing,
        validator: {
          pubkey: ActivePubkey,
          withdrawal_credentials: "0x02",
          effective_balance: "32000000000",
          slashed: false,
          activation_eligibility_epoch: "80",
          activation_epoch: "90",
          exit_epoch: "18446744073709551615",
          withdrawable_epoch: "18446744073709551615"
        }
      }
    ]),
    pendingDeposits: jest.fn(async () => [
      { pubkey: `0x${"01".repeat(48)}`, withdrawal_credentials: "0x02", amount: "512000000000", signature: "0x", slot: "1" },
      { pubkey: DepositedPubkey, withdrawal_credentials: "0x02", amount: "32000000000", signature: "0x", slot: "2" }
    ])
  } as unknown as BeaconClient
}

describe("StakingInspectorEVM", () => {
  let directory: string, fixture: DeploymentFixture, fake: ChainInspectorEVM, context: StakingInspector.Context

  beforeEach(() => {
    directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-staking-"))
    fixture = createDeployment()
    fixture.contracts.find(contract => contract.label === LiqEthContract.KeyBondManager).interfaceSource = writeKeyBondManagerArtifact(directory)
    const layout = LiqEthPendingKeys.layoutOf(PendingKeysStorageLayout),
      storage = new Map([
        [layout.headSlot, RegisteredDigest],
        [layout.lengthSlot, word(1n)]
      ]),
      { inspector } = createFakeInspector(answer)
    fake = Object.assign(inspector, {
      provider: {
        getBlock: jest.fn(async (tag: number | string) => ({
          number: tag === StakingInspectorEVM.FinalizedTag ? Finalized : tag,
          timestamp: BlockTimestamp
        })),
        getStorage: jest.fn(async (_address: string, slot: bigint) => storage.get(BigInt(slot)) ?? word(0n)),
        getBalance: jest.fn(async (address: string) => (address === contractAddress(LiqEthContract.StakingModule) ? 5n * Ether : 0n)),
        send: jest.fn(async (method: string, [filter]: [GetLogsFilter]) =>
          method === EthereumLogScanner.GetLogsMethod && Number(filter.fromBlock) <= LogBlock
            ? [
                rawLog(UploadedTopic, UploadHash, 0),
                rawLog(DepositedTopic, DepositHash, 1),
                rawLog(SubmittedTopic, SubmitHash, 2, LiqEthContract.YieldOracle),
                rawLog(FinalizedTopic, FinalizeHash, 3, LiqEthContract.YieldOracle)
              ].filter(entry => filter.address.map(address => address.toLowerCase()).includes(entry.address))
            : []
        )
      },
      decodeLog: jest.fn(decodeLog),
      transactionCall: jest.fn(async (hash: string) =>
        hash === SubmitHash
          ? { function: "submitDailyYield", arguments: [{ name: LiqEthYieldRounds.RootArgument, type: "bytes32", value: Bdj5Snapshot.yieldRoot }], accounts: [] }
          : {
              function: LiqEthDiscovery.UploadKeyFunction,
              arguments: [{ name: LiqEthDiscovery.PubkeyMember, type: "bytes", value: ActivePubkey }],
              accounts: []
            }
      ),
      close: jest.fn()
    }) as unknown as ChainInspectorEVM
    const network: NetworkProfile.Named = {
      name: "hoodi-test",
      profile: {
        ethereum: {
          chainId: 560_048,
          rpc: { url: "https://rpc.example" },
          beacon: [{ url: "https://beacon.example/eth" }],
          addressBook: Path.join(directory, "book.json"),
          deployBlock: DeployBlock,
          labels: {}
        }
      }
    }
    fixture.registry.interfaces.addressBook.set(ChainKind.EVM, Deployer, "deployer").set(ChainKind.EVM, X, "X")
    context = {
      network,
      registry: fixture.registry,
      beacon: createBeacon(),
      logs: new EthereumLogCache(Path.join(directory, "cache")),
      balances: new BeaconBalanceStore(Path.join(directory, BeaconBalanceStore.BalancesSubpath)),
      createInspector: jest.fn(() => fake)
    }
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
    Fs.rmSync(directory, { recursive: true, force: true })
  })

  describe("validators", () => {
    it("lists every key in its stage: queued in the pool, waiting in the beacon queue, and active, a V1 key found from its upload call", async () => {
      const list = await new StakingInspectorEVM(context).validators()
      expect(list).toMatchObject({
        chain: ChainKind.EVM,
        network: "hoodi-test",
        block: FixedRegistry.Block,
        time: new Date(BlockTimestamp * 1_000),
        beacon: { nodes: ["beacon.example"], read: true }
      })
      expect(list.validators.map(validator => [validator.stage, validator.id, validator.operator.label])).toEqual([
        [StakingValidatorStage.registered, RegisteredDigest, "deployer"],
        [StakingValidatorStage.deposited, DepositedDigest, "X"],
        [StakingValidatorStage.active, ActiveDigest, "deployer"]
      ])
      const [registered, deposited, active] = list.validators
      expect(registered.queue).toEqual({ queue: StakingValidator.Queue.pool, position: 1, length: 1 })
      expect(deposited.queue).toMatchObject({ queue: StakingValidator.Queue.beacon, position: 2, length: 2, ahead: { value: 512n * Ether } })
      expect(deposited.depositedAt).toEqual(new Date(BlockTimestamp * 1_000))
      expect(active).toMatchObject({ index: ValidatorIndex, indexRecorded: true, activationEpoch: 90n, beacon: { status: BeaconValidatorStatus.active_ongoing } })
      expect(fake.transactionCall).toHaveBeenCalledWith(UploadHash)
      expect(context.beacon.validators).toHaveBeenCalledWith(PinnedSlot, [ActivePubkey, DepositedPubkey])
      expect(context.beacon.pendingDeposits).toHaveBeenCalledWith(PinnedSlot)
    })

    it("reads at the block its contracts are as of, and keeps the stages and operators asked for", async () => {
      const list = await new StakingInspectorEVM({ ...context, registry: fixture.registry.at(777) }, { concurrency: 1 }).validators({
        stages: [StakingValidatorStage.registered, StakingValidatorStage.deposited],
        operators: ["x"]
      })
      expect(list.block).toBe(777)
      expect(list.validators.map(validator => validator.id)).toEqual([DepositedDigest])
    })

    it("reads the beacon chain at the slot of the block its contracts are as of, not at its head", async () => {
      const slotsBack = 900,
        timestamp = BlockTimestamp - slotsBack * Number(Spec.SECONDS_PER_SLOT)
      jest.mocked(fake.provider.getBlock).mockImplementation(
        async tag => ({ number: tag === StakingInspectorEVM.FinalizedTag ? Finalized : tag, timestamp: tag === 777 ? timestamp : BlockTimestamp }) as ethers.Block
      )
      const list = await new StakingInspectorEVM({ ...context, registry: fixture.registry.at(777) }).validators()
      expect(list.time).toEqual(new Date(timestamp * 1_000))
      expect(context.beacon.validators).toHaveBeenCalledWith(PinnedSlot - slotsBack, [ActivePubkey, DepositedPubkey])
      expect(context.beacon.pendingDeposits).toHaveBeenCalledWith(PinnedSlot - slotsBack)
    })

    it("leaves the beacon columns out, naming the block and slot, when no beacon node has that block's state any more", async () => {
      jest.mocked(context.beacon.validators).mockRejectedValue(new BeaconUnavailableError("no beacon node answers", { cause: new HttpError(404, "Not Found") }))
      const list = await new StakingInspectorEVM({ ...context, registry: fixture.registry.at(777) }).validators()
      expect(list.beacon).toEqual({
        nodes: ["beacon.example"],
        read: false,
        error: expect.stringMatching(new RegExp(`no beacon node answers.*block 777 \\(slot ${PinnedSlot}\\)`))
      })
      expect(list.validators.every(validator => validator.beacon == null)).toBe(true)
      expect(list.validators.map(validator => validator.stage)).toContain(StakingValidatorStage.active)
    })

    it("fails, naming the block, when the node does not have it", async () => {
      jest.mocked(fake.provider.getBlock).mockResolvedValue(null)
      jest.useFakeTimers()
      const inspector = new StakingInspectorEVM({ ...context, registry: fixture.registry.at(999_999) }),
        failures = [inspector.validators(), inspector.record()].map(read => expect(read).rejects.toThrow("the node has no block 999999"))
      await jest.advanceTimersByTimeAsync(EthereumProvider.DefaultTransientAttempts * EthereumProvider.DefaultTransientDelayMs)
      await Promise.all(failures)
    })

    it("leaves the beacon columns out when the profile names no beacon node", async () => {
      context.beacon = BeaconClient.create([])
      const list = await new StakingInspectorEVM(context).validators()
      expect(list.beacon).toEqual({ nodes: ["beacon.example"], read: false })
      expect(list.validators.map(validator => validator.stage)).toEqual([
        StakingValidatorStage.registered,
        StakingValidatorStage.deposited,
        StakingValidatorStage.active
      ])
      expect(list.validators.every(validator => validator.beacon == null)).toBe(true)
      expect(list.validators[1].queue).toBeUndefined()
    })

    it("leaves the beacon columns out with the reason, and warns, when no beacon node answers", async () => {
      const record = jest.spyOn(Logger.prototype, "log")
      jest.mocked(context.beacon.genesis).mockRejectedValue(new BeaconUnavailableError("no beacon node answers", { cause: new Error("ECONNREFUSED") }))
      const list = await new StakingInspectorEVM(context).validators()
      expect(list.beacon).toMatchObject({ read: false, error: expect.stringMatching(/^no beacon node answers$/) })
      expect(record.mock.calls.some(([level, message]) => level === "warn" && String(message).includes("the beacon columns are left out"))).toBe(true)
    })

    it("stores the pool's balances at the finalized epoch while it reads, once", async () => {
      await new StakingInspectorEVM(context).validators()
      await new StakingInspectorEVM(context).validators()
      expect(context.beacon.finalityCheckpoints).toHaveBeenCalledWith(BeaconClient.NamedState.head)
      expect(context.beacon.balances).toHaveBeenCalledTimes(1)
      expect(context.beacon.balances).toHaveBeenCalledWith(FinalizedSlot, [String(ValidatorIndex)])
      expect(context.balances.balancesAt(FinalizedSlot)).toEqual(new Map([[String(ValidatorIndex), 32_083_000_000n]]))
    })

    it("goes on with a warning when storing the balances fails, and stores nothing when no beacon node answered", async () => {
      const record = jest.spyOn(Logger.prototype, "log")
      jest.mocked(context.beacon.balances).mockRejectedValueOnce(new Error("state pruned"))
      expect((await new StakingInspectorEVM(context).validators()).validators).toHaveLength(3)
      expect(record.mock.calls.some(([level, message]) => level === "warn" && String(message).includes("recording validator balances failed: state pruned"))).toBe(
        true
      )
      jest.mocked(context.beacon.balances).mockClear()
      jest.mocked(context.beacon.genesis).mockRejectedValueOnce(new BeaconUnavailableError("no beacon node answers"))
      await new StakingInspectorEVM(context).validators()
      expect(context.beacon.balances).not.toHaveBeenCalled()
    })

    it("fails on any other beacon error", async () => {
      jest.mocked(context.beacon.spec).mockRejectedValue(new Error("malformed spec"))
      await expect(new StakingInspectorEVM(context).validators()).rejects.toThrow("malformed spec")
    })

    it("refuses a deployment without a KeyBondManager or StakingModule it can read", async () => {
      const { registry } = createDeployment({ [LiqEthContract.KeyBondManager]: LiveAbis[LiqEthContract.KeyBondManager] })
      await expect(new StakingInspectorEVM({ ...context, registry }).validators()).rejects.toThrow(
        "hoodi-test has no StakingModule with a known interface"
      )
    })
  })

  describe("operators", () => {
    it("gives each operator its bond, reservation and verdict, counting its keys by stage", async () => {
      const list = await new StakingInspectorEVM(context).operators()
      expect(list).toMatchObject({ network: "hoodi-test", block: FixedRegistry.Block, beacon: { read: true } })
      expect(list.operators.map(operator => [operator.operator.label, operator.verdict, operator.keys])).toEqual([
        ["deployer", StakingOperatorVerdict.fullyReserved, { [StakingValidatorStage.registered]: 1, [StakingValidatorStage.active]: 1 }],
        ["X", StakingOperatorVerdict.notBonded, { [StakingValidatorStage.deposited]: 1 }]
      ])
      const [deployer, x] = list.operators
      expect(deployer).toMatchObject({ bond: { value: 64n * Ether, symbol: "liqETH" }, reserved: { value: 64n * Ether }, purse: { address: Purse } })
      expect(x.reserved.value).toBe(0n)
      expect(jest.mocked(fake.readFunction).mock.calls.filter(([, name]) => name === "reservedBond").map(([, , args]) => args)).toEqual([[Deployer]])
    })

    it("keeps only the operators that can add a key when asked", async () => {
      expect((await new StakingInspectorEVM(context).operators({ canAddOnly: true })).operators).toEqual([])
    })
  })

  describe("flows", () => {
    it("reads the funds coming in and going out at the pinned block, with the deposits on their way", async () => {
      const flows = await new StakingInspectorEVM(context).flows()
      expect(flows).toMatchObject({ network: "hoodi-test", block: FixedRegistry.Block, beacon: { read: true } })
      expect(flows.incoming.inFlight.map(validator => validator.pubkey)).toEqual([DepositedPubkey])
      expect(flows.incoming.inFlightAmount.value).toBe(32n * Ether)
      expect(flows.incoming.stakeBuffer.value).toBe(5n * Ether)
      expect(flows.outgoing.withdrawals).toMatchObject({ requests: [], claimed: 0 })
      expect(jest.mocked(fake.provider.getBalance).mock.calls.every(([, block]) => block === FixedRegistry.Block)).toBe(true)
    })
  })

  describe("rounds", () => {
    it("lists the oracle's finalized round with the winner, and the earnings from the balances stored at its target", async () => {
      await context.balances.store({
        slot: Bdj5Snapshot.slot,
        source: BeaconBalanceSource.snapshot,
        from: "snapshot",
        storedAt: new Date().toISOString(),
        balances: { [String(ValidatorIndex)]: "32082923579" }
      })
      const list = await new StakingInspectorEVM(context).rounds({ allEarnings: true })
      expect(list).toMatchObject({ network: "hoodi-test", block: FixedRegistry.Block, finalized: 1 })
      expect(list.rounds).toHaveLength(1)
      const [round] = list.rounds
      expect(round).toMatchObject({
        slot: BigInt(Bdj5Snapshot.slot),
        state: StakingRoundState.finalized,
        winner: { address: Deployer, label: "deployer" },
        transaction: FinalizeHash
      })
      expect(round.earnings.map(entry => [entry.validator.index, entry.basis, entry.earned?.value])).toEqual([
        [ValidatorIndex, StakingEarningsBasis.deposit, 82_923_579n * 10n ** 9n]
      ])
    })

    it("totals every finalized round's yield and rates it over each period, from the same read", async () => {
      const read = await new StakingInspectorEVM(context).yield()
      expect(read).toMatchObject({ network: "hoodi-test", block: FixedRegistry.Block, rounds: 1 })
      expect(read.windows.map(window => window.window)).toEqual([
        StakingYieldWindow.lastRound,
        StakingYieldWindow.week,
        StakingYieldWindow.month,
        StakingYieldWindow.sinceStart
      ])
      expect(read.windows[0].rounds).toBe(1)
      expect(read).not.toHaveProperty("subsidyRateBasisPoints")
    })

    it("refuses a deployment without a yield oracle it can read", async () => {
      const abis = { ...LiveAbis }
      delete abis[LiqEthContract.YieldOracle]
      const without = createDeployment(abis)
      without.contracts.find(contract => contract.label === LiqEthContract.KeyBondManager).interfaceSource = writeKeyBondManagerArtifact(directory)
      const inspector = new StakingInspectorEVM({ ...context, registry: without.registry })
      await expect(inspector.rounds()).rejects.toThrow(`hoodi-test has no ${LiqEthContract.YieldOracle} with a known interface`)
      await expect(inspector.yield()).rejects.toThrow(`hoodi-test has no ${LiqEthContract.YieldOracle} with a known interface`)
    })
  })

  describe("submittal", () => {
    /** The fake node also answering each transaction's sender and call. */
    function withSentCalls(): jest.Mock {
      const sentCall = jest.fn(async (hash: string) => ({
        sender: Deployer,
        call:
          hash === SubmitHash
            ? { function: "submitDailyYield", arguments: [{ name: LiqEthYieldRounds.RootArgument, type: "bytes32", value: Bdj5Snapshot.yieldRoot }], accounts: [] }
            : { function: "resolveChallenge", arguments: [], accounts: [] }
      }))
      Object.assign(fake, { sentCall })
      return sentCall
    }

    it("shows the round open at a time, else the last to end before it, read at the pinned block without the beacon chain", async () => {
      const sentCall = withSentCalls(),
        view = await new StakingInspectorEVM(context).submittal({ at: new Date((BlockTimestamp + 60) * 1_000) })
      expect(view).toMatchObject({ chain: ChainKind.EVM, network: "hoodi-test", block: FixedRegistry.Block, time: new Date(BlockTimestamp * 1_000), rounds: 1 })
      expect(view).not.toHaveProperty("beacon")
      expect(view.oracle.address).toBe(contractAddress(LiqEthContract.YieldOracle))
      expect(view.round).toMatchObject({
        number: 1n,
        target: new Date(Number(RoundTarget) * 1_000),
        state: StakingSubmittalState.finalized,
        startTransaction: SubmitHash,
        endTransaction: FinalizeHash,
        winner: { address: Deployer, label: "deployer" }
      })
      expect(view.round.reports.map(report => [report.submitter.label, report.root])).toEqual([["deployer", Bdj5Snapshot.yieldRoot.toLowerCase()]])
      expect(view.round.resolves.map(resolve => [resolve.transaction, resolve.finalized])).toEqual([[FinalizeHash, true]])
      expect(sentCall).toHaveBeenCalledTimes(2)
      expect(context.beacon.genesis).not.toHaveBeenCalled()
    })

    it("has no round before the oracle's first, and reads now without a time", async () => {
      withSentCalls()
      const before = await new StakingInspectorEVM(context).submittal({ at: new Date((BlockTimestamp - 1) * 1_000) }),
        now = await new StakingInspectorEVM(context).submittal()
      expect(before.rounds).toBe(1)
      expect(before.round).toBeUndefined()
      expect(now.round.state).toBe(StakingSubmittalState.finalized)
    })

    it("refuses a deployment without a yield oracle it can read", async () => {
      const abis = { ...LiveAbis }
      delete abis[LiqEthContract.YieldOracle]
      const without = createDeployment(abis)
      await expect(new StakingInspectorEVM({ ...context, registry: without.registry }).submittal()).rejects.toThrow(
        `hoodi-test has no ${LiqEthContract.YieldOracle} with a known interface`
      )
    })
  })

  describe("validator", () => {
    it("reads a version-1 key in depth: its upload by sequence number, its epochs' times, its stored balances and its round earnings", async () => {
      await context.balances.store({
        slot: Bdj5Snapshot.slot,
        source: BeaconBalanceSource.snapshot,
        from: "snapshot",
        storedAt: new Date().toISOString(),
        balances: { [String(ValidatorIndex)]: "32082923579" }
      })
      const detail = await new StakingInspectorEVM(context).validator(String(ValidatorIndex), { readings: 1 })
      expect(detail).toMatchObject({ network: "hoodi-test", block: FixedRegistry.Block, validator: { pubkey: ActivePubkey, index: ValidatorIndex } })
      expect(detail.lifecycle.map(event => [event.name, event.naming, event.transaction, event.time])).toEqual([
        [LiqEthDiscovery.KeyUploadedEvent, ["id"], UploadHash, new Date(BlockTimestamp * 1_000)]
      ])
      expect(detail.epochTimes.activation).toEqual(new Date((Number(Genesis.genesis_time) + 90 * 32 * 12) * 1_000))
      expect(detail.balances.stored).toBeGreaterThanOrEqual(1)
      expect(detail.balances.readings).toHaveLength(1)
      expect(detail.rounds.map(round => [round.slot, round.transaction, round.earnings.earned?.value])).toEqual([
        [BigInt(Bdj5Snapshot.slot), FinalizeHash, 82_923_579n * 10n ** 9n]
      ])
    })

    it("finds a deposited key by its public key, its events by its digest, with no balances before it has an index", async () => {
      const detail = await new StakingInspectorEVM(context).validator(DepositedPubkey)
      expect(detail.validator.stage).toBe(StakingValidatorStage.deposited)
      expect(detail.lifecycle.map(event => [event.name, event.transaction])).toEqual([[LiqEthDiscovery.DepositedEvent, DepositHash]])
      expect(detail.balances).toEqual({ readings: [], stored: 0 })
      expect(detail.rounds).toEqual([])
    })

    it("refuses an id no validator of the pool has", async () => {
      await expect(new StakingInspectorEVM(context).validator("0x99")).rejects.toThrow("hoodi-test has no validator 0x99")
    })
  })

  describe("summary", () => {
    it("gives the validators by stage, the operators, the flows and the yield from one read", async () => {
      const summary = await new StakingInspectorEVM(context).summary()
      expect(summary).toMatchObject({ network: "hoodi-test", block: FixedRegistry.Block, beacon: { read: true } })
      expect(summary.validators).toMatchObject({
        total: 3,
        stages: { [StakingValidatorStage.registered]: 1, [StakingValidatorStage.deposited]: 1, [StakingValidatorStage.active]: 1 },
        onBeacon: 1
      })
      expect(summary.operators).toEqual({ total: 2, canAddKey: 0, spareKeys: 0 })
      expect(summary.flows).toMatchObject({ inFlight: 1, inFlightAmount: { value: 32n * Ether }, depositReserve: { value: 0n } })
      expect(summary.yield).toMatchObject({ rounds: 1 })
      expect(jest.mocked(context.createInspector)).toHaveBeenCalledTimes(1)
      expect(jest.mocked(fake.transactionCall).mock.calls.filter(([hash]) => hash === UploadHash)).toHaveLength(1)
    })

    it("has no yield without a yield oracle", async () => {
      const abis = { ...LiveAbis }
      delete abis[LiqEthContract.YieldOracle]
      const without = createDeployment(abis)
      without.contracts.find(contract => contract.label === LiqEthContract.KeyBondManager).interfaceSource = writeKeyBondManagerArtifact(directory)
      expect(await new StakingInspectorEVM({ ...context, registry: without.registry }).summary()).not.toHaveProperty("yield")
    })
  })

  describe("record", () => {
    it("stores the finalized epoch's balances and imports the snapshot whose root the round's winner committed", async () => {
      const snapshotsPath = Path.join(directory, "snapshots")
      Fs.mkdirSync(snapshotsPath)
      Fs.writeFileSync(Path.join(snapshotsPath, `snapshot_${Bdj5Snapshot.ts}.json`), JSON.stringify(Bdj5Snapshot))
      const network = { ...context.network, profile: { ethereum: { ...context.network.profile.ethereum, yieldSnapshotsPath: snapshotsPath } } },
        list = await new StakingInspectorEVM({ ...context, network }).record()
      expect(list).toMatchObject({
        chain: ChainKind.EVM,
        network: "hoodi-test",
        block: FixedRegistry.Block,
        beacon: { nodes: ["beacon.example"], read: true },
        validators: 1,
        snapshots: { path: snapshotsPath, files: 1, unreadable: 0 },
        recent: { epochs: 0, missed: [] }
      })
      expect(list.records.map(record => [record.slot, record.reason, record.outcome, record.stored])).toEqual([
        [FinalizedSlot, StakingBalanceRecordReason.finalizedEpoch, StakingBalanceRecordOutcome.stored, 1],
        [Bdj5Snapshot.slot, StakingBalanceRecordReason.snapshot, StakingBalanceRecordOutcome.stored, 3]
      ])
      expect(fake.transactionCall).toHaveBeenCalledWith(SubmitHash)
      expect(context.balances.balancesAt(Bdj5Snapshot.slot).size).toBe(3)
    })

    it("imports no snapshot on a round finalized in a block Ethereum has not finalized", async () => {
      const snapshotsPath = Path.join(directory, "snapshots")
      Fs.mkdirSync(snapshotsPath)
      Fs.writeFileSync(Path.join(snapshotsPath, `snapshot_${Bdj5Snapshot.ts}.json`), JSON.stringify(Bdj5Snapshot))
      jest.mocked(fake.provider.getBlock).mockImplementation(
        async tag => ({ number: tag === StakingInspectorEVM.FinalizedTag ? LogBlock - 1 : tag, timestamp: BlockTimestamp }) as ethers.Block
      )
      const network = { ...context.network, profile: { ethereum: { ...context.network.profile.ethereum, yieldSnapshotsPath: snapshotsPath } } },
        record = async (): Promise<StakingBalanceRecord> => {
          const { records } = await new StakingInspectorEVM({ ...context, network }).record()
          return records.find(({ reason }) => reason === StakingBalanceRecordReason.snapshot)
        }
      expect(await record()).toMatchObject({ outcome: StakingBalanceRecordOutcome.unconfirmed, stored: 0 })
      expect(context.balances.balancesAt(Bdj5Snapshot.slot).size).toBe(0)
      jest.mocked(fake.provider.getBlock).mockImplementation(
        async tag => ({ number: tag === StakingInspectorEVM.FinalizedTag ? LogBlock : tag, timestamp: BlockTimestamp }) as ethers.Block
      )
      expect(await record()).toMatchObject({ outcome: StakingBalanceRecordOutcome.stored, stored: 3 })
    })

    it("imports nothing when the profile names no snapshot directory", async () => {
      const list = await new StakingInspectorEVM(context).record()
      expect(list.snapshots).toBeUndefined()
      expect(list.records.map(record => record.reason)).toEqual([StakingBalanceRecordReason.finalizedEpoch])
    })

    it("fails when the pool's validators cannot be read, but not for a pool with none", async () => {
      const through = (indexes: () => FakeAnswer) =>
        new StakingInspectorEVM({
          ...context,
          createInspector: () =>
            Object.assign(
              createFakeInspector((contract, name, callArguments) => (name === "getAllValIndexes" ? indexes() : answer(contract, name, callArguments))).inspector,
              { provider: fake.provider }
            )
        }).record()
      await expect(through(() => ({ revert: "LIQETH_Paused" }))).rejects.toThrow(
        "the pool's validators (StakingModule.getAllValIndexes) cannot be read: LIQETH_Paused"
      )
      await expect(through(() => undefined)).rejects.toThrow("the pool's validators (StakingModule.getAllValIndexes) cannot be read")
      expect(await through(() => [])).toMatchObject({ validators: 0, records: [] })
    })

    it("refuses a deployment without a StakingModule it can read", async () => {
      const { registry } = createDeployment({ [LiqEthContract.KeyBondManager]: LiveAbis[LiqEthContract.KeyBondManager] })
      await expect(new StakingInspectorEVM({ ...context, registry }).record()).rejects.toThrow("hoodi-test has no StakingModule with a known interface")
    })
  })

  it("reads through an inspector on the registry's Ethereum endpoint, and closes it", () => {
    const staking = new StakingInspectorEVM(context)
    expect(context.createInspector).toHaveBeenCalledWith({ endpoint: FixedRegistry.Endpoint, interfaces: fixture.registry.interfaces })
    staking.close()
    expect(fake.close).toHaveBeenCalledTimes(1)
    expect(staking.chain).toBe(ChainKind.EVM)
  })

  it("creates an Ethereum inspector by default", () => {
    const inspector = StakingInspectorEVM.createInspector({ endpoint: FixedRegistry.Endpoint, interfaces: fixture.registry.interfaces })
    expect(inspector).toBeInstanceOf(ChainInspectorEVM)
    inspector.close()
  })
})
