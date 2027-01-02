import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import {
  BeaconBalanceSource,
  CallKind,
  ContractInterface,
  EthereumLogCache,
  EthereumLogCacheStateCodec,
  InterfaceResolver,
  StakingBondState,
  StakingEarningsBasis,
  StakingRoundState,
  StakingSubmittalState,
  StakingSubmittalWindow,
  StakingValidatorStage,
  StakingYieldWindow,
  StateEntryKind,
  TransactionStatus,
  type ChainInspector,
  type RegisteredContract,
  type ClusterContractRegistry,
  type ContractState,
  type DecodedTransaction,
  type NetworkContractRegistry,
  type NetworkProfile,
  type StakingInspector,
  type StakingBalanceRecord,
  type StakingFlows,
  type StakingYield,
  type StakingOperator,
  type StakingRound,
  type StakingSubmittal,
  type StakingSubmittalOptions,
  type StakingSummary,
  type StakingValidator,
  type StakingValidatorDetail,
  type StakingValidatorDetailOptions
} from "@wireio/explorer-shared"
import { ExplorerContext } from "@wireio/explorer-tool-cli"
import { ChainKind } from "@wireio/opp-typescript-models"

/** An Ethereum pool contract's address. */
export const Pool = "0x5FbDB2315678afecb367f032d93F642f64180aa3"

/** Where an event cache in `path` keeps {@link Pool}'s logs. */
export function cachedLogsFile(path: string): string {
  return Path.join(path, `${Pool.toLowerCase()}${EthereumLogCache.LogsExtension}`)
}

/** An event cache in `path` holding {@link Pool}'s logs to block 12, of which there are none. */
export function writeCachedLogs(path: string): EthereumLogCache {
  Fs.mkdirSync(path, { recursive: true })
  Fs.writeFileSync(
    Path.join(path, EthereumLogCache.StateFilename),
    EthereumLogCacheStateCodec.serialize({ addresses: { [Pool.toLowerCase()]: { fromBlock: 1, scannedTo: 12 } } })
  )
  Fs.writeFileSync(cachedLogsFile(path), "")
  return new EthereumLogCache(path)
}

/** A minimal Ethereum ABI. */
export const PoolAbi = ["function epoch() view returns (uint32)"]

/** A decoded Ethereum transaction calling `epoch()`. */
export function createTransaction(id = "0xabc"): DecodedTransaction {
  return {
    chain: ChainKind.EVM,
    id,
    block: 12,
    time: new Date(2026, 11, 4, 18, 35),
    status: TransactionStatus.success,
    sender: { address: Pool },
    calls: [
      {
        kind: CallKind.call,
        to: { address: Pool, label: "Pool" },
        function: "epoch",
        arguments: [],
        accounts: [],
        result: [],
        events: [],
        calls: [],
        details: []
      }
    ],
    balanceChanges: [],
    details: []
  }
}

/** The pool's state: one view. */
export function createState(): ContractState {
  return {
    chain: ChainKind.EVM,
    target: { address: Pool, label: "Pool" },
    block: 40,
    entries: [{ kind: StateEntryKind.view, name: "epoch", value: 9n }]
  }
}

/** A stand-in inspector whose reads resolve to the fixtures above. */
export function createFakeInspector(chain: ChainKind = ChainKind.EVM, transactions: DecodedTransaction[] = []) {
  return {
    chain,
    interfaces: new InterfaceResolver(),
    state: jest.fn(async () => createState()),
    transaction: jest.fn(async (id: string) => createTransaction(id)),
    activity: jest.fn(async function* () {
      yield* transactions
    }),
    close: jest.fn()
  } satisfies ChainInspector
}

/** The fake cluster's contracts: a proxied Ethereum pool, a Solana program, a WIRE contract. */
export const ClusterContracts: RegisteredContract[] = [
  { chain: ChainKind.EVM, label: "Pool", address: Pool, aliases: ["PoolV2"], interfaceName: "PoolV2", implementation: Pool },
  { chain: ChainKind.SVM, label: "liqsol_core", address: "Program1111", aliases: [], interfaceName: "liqsol_core" },
  { chain: ChainKind.WIRE, label: "sysio.msgch", address: "sysio.msgch", aliases: ["msgch"], interfaceSource: "node" }
]

/** A cluster path no test creates, so the fake cluster has no OPP store. */
export const NoClusterPath = Path.join(Os.tmpdir(), "wex-test-cluster-without-store")

/**
 * A registry over {@link ClusterContracts} without a cluster behind it: each
 * endpoint is the chain's name, `find` matches labels, aliases and addresses,
 * and its cluster path ({@link NoClusterPath}) holds no OPP store.
 */
export function createFakeRegistry(contracts: RegisteredContract[] = ClusterContracts): ClusterContractRegistry {
  return {
    config: { clusterPath: NoClusterPath },
    contracts,
    interfaces: new InterfaceResolver(),
    assertEndpoint: (chain: ChainKind) => ChainKind[chain],
    ofChain: (chain: ChainKind) => contracts.filter(contract => contract.chain === chain),
    find: (query: string) =>
      contracts.filter(contract => [contract.label, contract.address, ...contract.aliases].includes(query))
  } as unknown as ClusterContractRegistry
}

/** An Ethereum address that is no contract of the fake network registry. */
export const Other = "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512"

/** An Ethereum address, as the fake network registry tells one from a name. */
const FakeAddressPattern = /^0x[0-9a-fA-F]{40}$/

/** Where the fake network registry says an interface it names came from. */
export const FakeInterfaceSource = "fake-network-registry"

/** The block the fake network registry's deployment is resolved at. */
export const FakeNetworkRegistryBlock = 37

/**
 * A network profile's ({@link TestNetworkName}'s) registry resolved at
 * {@link FakeNetworkRegistryBlock}: by default one Ethereum contract, `Pool`
 * (alias `PoolV2`), on the fake endpoint. A query names its contracts'
 * addresses, or itself when it is an address; a name of one of its contracts
 * names an interface of {@link PoolAbi} from {@link FakeInterfaceSource}.
 *
 * @param contracts - The deployment's contracts.
 */
export function createFakeNetworkRegistry(
  contracts: RegisteredContract[] = ClusterContracts.filter(contract => contract.chain === ChainKind.EVM)
): NetworkContractRegistry {
  const registry = createFakeRegistry(contracts)
  return Object.assign(registry, {
    network: { name: TestNetworkName },
    block: FakeNetworkRegistryBlock,
    assertAddresses: (query: string) => {
      const found = registry.find(query)
      if (found.length > 0) return found.map(({ address }) => address)
      if (FakeAddressPattern.test(query)) return [query]
      throw new Error(`no contract named "${query}"`)
    },
    assertInterface: (name: string) => {
      if (registry.find(name).length === 0) throw new Error(`no contract or compiled artifact named "${name}"`)
      return ContractInterface.createEVM({ contractName: name, abi: PoolAbi }, FakeInterfaceSource, name)
    }
  }) as unknown as NetworkContractRegistry
}

/** The source line every fake staking list reads from: {@link TestNetworkName} at block 777, beacon read. */
export function createStakingSource(): Omit<StakingValidator.List, "validators"> {
  return {
    chain: ChainKind.EVM,
    network: TestNetworkName,
    block: 777,
    time: new Date(2026, 11, 8, 12, 0, 0),
    beacon: { nodes: ["beacon.example"], read: true }
  }
}

/** An amount of Ether, in wei. */
function ether(value: bigint) {
  return { value, symbol: "ETH", decimals: 18 }
}

/** A pool's flows with 32 ETH in its reserve for one waiting key, and one claimed withdrawal. */
export function createStakingFlows(): StakingFlows {
  return {
    ...createStakingSource(),
    incoming: {
      depositReserve: ether(32n * 10n ** 18n),
      stakeBuffer: ether(0n),
      depositAmount: ether(32n * 10n ** 18n),
      pendingKeys: 1,
      fundableKeys: 1,
      inFlight: [],
      inFlightAmount: ether(0n)
    },
    outgoing: {
      topUps: [],
      exitRequests: [],
      exiting: [],
      received: ether(0n),
      unswept: ether(0n),
      withdrawals: { requests: [], claimed: 1, covered: ether(0n), needed: ether(0n) }
    }
  }
}

/** The address that wins the fixture yield round (the hoodi deployer). */
export const RoundWinner = "0x8950f8c02FC146068F05C795B6Bc313A90290800"

/** One finalized round targeting slot 4545470, won by the deployer, with one validator's earnings. */
export function createStakingRounds(): StakingRound.List {
  return {
    ...createStakingSource(),
    finalized: 13,
    rounds: [
      {
        target: new Date(2026, 11, 8, 12, 4, 0),
        slot: 4_545_470n,
        state: StakingRoundState.finalized,
        submissions: [{ submitter: { address: RoundWinner, label: "deployer" }, time: new Date(2026, 11, 8, 12, 20, 0), transaction: `0x${"d3".repeat(32)}`, disproved: false }],
        winner: { address: RoundWinner, label: "deployer" },
        finalizedAt: new Date(2026, 11, 8, 12, 32, 0),
        transaction: `0x${"d2".repeat(32)}`,
        yield: ether(176_693_918_000_000_000n),
        index: 1_002_839_973_199_599_462_740_457_358n,
        periodSeconds: 2_308_416,
        stake: ether(96_166_548_000_000_000_000n),
        earnings: [
          {
            validator: { pubkey: `0x${"af".repeat(48)}`, index: 1_657_045n },
            before: ether(32_039_680_301_000_000_000n),
            basis: StakingEarningsBasis.recorded,
            after: ether(32_082_923_579_000_000_000n),
            change: ether(43_243_278_000_000_000n),
            topUps: ether(0n),
            withdrawals: ether(0n),
            earned: ether(43_243_278_000_000_000n)
          }
        ]
      }
    ]
  }
}

/** Validator 1657045 in depth: one deposit event, one stored balance and its earnings in one round. */
export function createStakingValidatorDetail(): StakingValidatorDetail {
  const pubkey = `0xaf74b7b6a6${"00".repeat(41)}50e2`
  return {
    ...createStakingSource(),
    validator: {
      chain: ChainKind.EVM,
      stage: StakingValidatorStage.active,
      id: `0x${"3c".repeat(32)}`,
      pubkey,
      operator: { address: "0x8950f8c02FC146068F05C795B6Bc313A90290800", label: "deployer" },
      index: 1_657_045n,
      indexRecorded: true
    },
    epochTimes: {},
    lifecycle: [
      {
        emitter: { address: "0x00000000000000000000000000000000000000a3", label: "StakingModule" },
        name: "Deposited",
        arguments: [{ name: "id", type: "bytes32", value: `0x${"3c".repeat(32)}` }],
        time: new Date(2026, 9, 12, 17, 11),
        block: 1_300_000,
        transaction: `0x${"02".repeat(32)}`,
        naming: ["id"]
      }
    ],
    balances: {
      readings: [{ slot: 4_545_470n, time: new Date(2026, 11, 8, 13, 44), balance: ether(32_082_800_000_000_000_000n), source: BeaconBalanceSource.snapshot }],
      stored: 1
    },
    rounds: [
      {
        target: new Date(2026, 11, 8, 13, 44),
        slot: 4_545_470n,
        earnings: { validator: { pubkey, index: 1_657_045n }, topUps: ether(0n), withdrawals: ether(0n), earned: ether(82_800_000_000_000_000n) }
      }
    ]
  }
}

/** A summary of a pool with five validators, two operators and thirteen rounds. */
export function createStakingSummary(): StakingSummary {
  return {
    ...createStakingSource(),
    validators: { total: 5, stages: { [StakingValidatorStage.deposited]: 2, [StakingValidatorStage.active]: 3 } },
    operators: { total: 2, canAddKey: 1, spareKeys: 2 },
    flows: {
      depositReserve: ether(0n),
      pendingKeys: 0,
      fundableKeys: 0,
      inFlight: 2,
      inFlightAmount: ether(64_000_000_000_000_000_000n),
      topUps: 0,
      exitRequests: 0,
      exiting: 0,
      received: ether(0n),
      unswept: ether(0n),
      withdrawalRequests: 0,
      withdrawalsNeeded: ether(0n)
    },
    yield: {
      rounds: 13,
      total: ether(198_000_000_000_000_000n),
      subsidyRateBasisPoints: 300,
      rates: [{ window: StakingYieldWindow.lastRound, validatorRate: 0.025099, holderRate: 0.01733 }]
    }
  }
}

/** 13 rounds' yield (0.198 ETH), with the last round's and 30 days' rates and a 3% configured subsidy. */
export function createStakingYield(): StakingYield {
  const to = new Date(2026, 11, 8, 12, 39, 36)
  return {
    ...createStakingSource(),
    rounds: 13,
    total: ether(198_000_000_000_000_000n),
    averagePerRound: ether(15_230_769_230_769_230n),
    index: 1_002_839_973_199_599_462_740_457_358n,
    subsidyRateBasisPoints: 300,
    start: new Date(2026, 9, 14, 9, 30, 0),
    windows: [
      {
        window: StakingYieldWindow.lastRound,
        from: new Date(2026, 10, 11, 20, 53, 0),
        to: new Date(2026, 11, 8, 12, 32, 0),
        rounds: 1,
        validatorYield: ether(176_693_918_000_000_000n),
        validatorRate: 0.025099,
        holderRate: 0.01733,
        shifted: ether(0n),
        depositFees: ether(0n)
      },
      {
        window: StakingYieldWindow.month,
        from: new Date(2026, 10, 8, 12, 39, 36),
        to,
        rounds: 3,
        validatorYield: ether(178_091_049_000_000_000n),
        validatorRate: 0.0251,
        holderRate: 0.0174,
        shifted: ether(0n),
        depositFees: ether(2_000_000_000_000_000n)
      }
    ]
  }
}

/** The oracle the submittal fixture reads. */
export const SubmittalOracle = "0x00000000000000000000000000000000000000a1"
/** The report that wins the submittal fixture's round. */
export const SubmittalWinner = "0x00000000000000000000000000000000000000b1"
/** The report disproved in the submittal fixture's round. */
export const SubmittalLoser = "0x00000000000000000000000000000000000000b2"
/** The transaction that finalized the submittal fixture's round. */
export const SubmittalResolveTransaction = `0x${"f".repeat(64)}`

/** A UTC time on 13 December 2026. */
function december13(hours: number, minutes: number, seconds = 0): Date {
  return new Date(Date.UTC(2026, 11, 13, hours, minutes, seconds))
}

/**
 * A finalized, contested round for the target 06:00 UTC on 13 December 2026:
 * two reports, the second disproved and slashed, the first revealed and
 * applied by one resolve call.
 */
export function createStakingSubmittal(): StakingSubmittal {
  const { beacon: _beacon, ...source } = createStakingSource(),
    transaction = (digit: string) => `0x${digit.repeat(64)}`
  return {
    ...source,
    at: december13(6, 30),
    oracle: { address: SubmittalOracle, label: "YieldOracle" },
    windowSeconds: {
      [StakingSubmittalWindow.challenge]: 1_200,
      [StakingSubmittalWindow.reveal]: 600,
      [StakingSubmittalWindow.resolution]: 600
    },
    bond: ether(1_000_000_000_000_000_000n),
    rounds: 37,
    round: {
      number: 1n,
      target: december13(6, 0),
      slot: 4_550_000n,
      state: StakingSubmittalState.finalized,
      start: december13(6, 4, 12),
      startTransaction: transaction("1"),
      end: december13(6, 44, 13),
      endTransaction: SubmittalResolveTransaction,
      pausedSeconds: 0,
      windows: [
        { window: StakingSubmittalWindow.challenge, from: december13(6, 4, 12), to: december13(6, 24, 12) },
        { window: StakingSubmittalWindow.reveal, from: december13(6, 24, 13), to: december13(6, 34, 12) },
        { window: StakingSubmittalWindow.resolution, from: december13(6, 34, 13), to: december13(6, 44, 12) }
      ],
      contested: true,
      reports: [
        {
          submitter: { address: SubmittalWinner, label: "op.one" },
          time: december13(6, 4, 12),
          transaction: transaction("1"),
          root: `0x${"ab".repeat(32)}`,
          gain: ether(12_345_000_000_000_000n),
          loss: ether(1_000_000_000_000_000n),
          activations: 2n,
          revealOwed: true,
          reveal: { time: december13(6, 25, 0), transaction: transaction("3") },
          bond: { state: StakingBondState.returned, amount: ether(1_000_000_000_000_000_000n), settled: { time: december13(6, 44, 13), transaction: SubmittalResolveTransaction } }
        },
        {
          submitter: { address: SubmittalLoser, label: "op.two" },
          time: december13(6, 10, 0),
          transaction: transaction("2"),
          root: `0x${"cd".repeat(32)}`,
          gain: ether(99_000_000_000_000_000n),
          loss: ether(0n),
          activations: 2n,
          revealOwed: true,
          reveal: { time: december13(6, 26, 0), transaction: transaction("4") },
          disproof: {
            time: december13(6, 40, 0),
            transaction: transaction("5"),
            challenger: { address: SubmittalWinner, label: "op.one" },
            validator: 1_234_567n,
            claimed: ether(32_100_000_000_000_000_000n)
          },
          bond: { state: StakingBondState.slashed, amount: ether(1_000_000_000_000_000_000n), settled: { time: december13(6, 40, 0), transaction: transaction("5") } }
        }
      ],
      resolves: [
        { time: december13(6, 44, 13), transaction: SubmittalResolveTransaction, sender: { address: SubmittalWinner, label: "op.one" }, finalized: true, returned: 1, slashed: 0, awarded: 0 }
      ],
      winner: { address: SubmittalWinner, label: "op.one" },
      reward: ether(1_000_000_000_000_000_000n),
      yield: ether(11_345_000_000_000_000n)
    }
  }
}

/** A staking inspector answering with `validators`, `operators`, a recording run of `records`, `flows`, `rounds`, `yieldRead`, `detail`, `summary` and `submittal`. */
export function createFakeStakingInspector(
  validators: StakingValidator[] = [],
  operators: StakingOperator[] = [],
  records: StakingBalanceRecord[] = [],
  flows: StakingFlows = createStakingFlows(),
  rounds: StakingRound.List = createStakingRounds(),
  yieldRead: StakingYield = createStakingYield(),
  detail: StakingValidatorDetail = createStakingValidatorDetail(),
  summary: StakingSummary = createStakingSummary(),
  submittal: StakingSubmittal = createStakingSubmittal()
) {
  return {
    chain: ChainKind.EVM,
    validators: jest.fn(async () => ({ ...createStakingSource(), validators })),
    validator: jest.fn(async (_id: string, _options?: StakingValidatorDetailOptions) => detail),
    operators: jest.fn(async () => ({ ...createStakingSource(), operators })),
    flows: jest.fn(async () => flows),
    rounds: jest.fn(async () => rounds),
    submittal: jest.fn(async (_options?: StakingSubmittalOptions) => submittal),
    yield: jest.fn(async () => yieldRead),
    summary: jest.fn(async () => summary),
    record: jest.fn(async (): Promise<StakingBalanceRecord.List> => ({ ...createStakingSource(), validators: 3, records })),
    close: jest.fn()
  } satisfies StakingInspector
}

/**
 * A run whose output is captured, whose inspector is `inspector`, whose cluster
 * is `registry`, whose network profiles read `networkRegistry`, and whose
 * staking views read through `stakingInspector`.
 */
export function createTestContext(
  inspector: ChainInspector,
  registry: ClusterContractRegistry = createFakeRegistry(),
  networkRegistry: NetworkContractRegistry = createFakeNetworkRegistry(),
  stakingInspector: StakingInspector = createFakeStakingInspector()
) {
  const written: string[] = [],
    createInspector = jest.fn((_chain: ChainKind, _context: ChainInspector.Context) => inspector),
    createRegistry = jest.fn(async (_clusterPath: string) => registry),
    createNetworkRegistry = jest.fn(
      async (_network: NetworkProfile.Named, _environment: NodeJS.ProcessEnv, _block?: number, _concurrency?: number) => networkRegistry
    ),
    createStakingInspector = jest.fn(
      (_chain: ChainKind, _context: StakingInspector.Context, _options: StakingInspector.ReadOptions) => stakingInspector
    ),
    context = new ExplorerContext({
      write: text => written.push(text),
      createInspector,
      createRegistry,
      createNetworkRegistry,
      createStakingInspector,
      stdoutIsTTY: false
    })
  return {
    context,
    written,
    createInspector,
    createRegistry,
    createNetworkRegistry,
    createStakingInspector,
    registry,
    networkRegistry,
    stakingInspector
  }
}

/** A temporary network profiles document and the directory holding it. */
export interface NetworksFileFixture {
  file: string
  directory: string
}

/**
 * A temporary network profiles document holding one profile, `test-net`,
 * whose addresses and artifacts live beside it.
 *
 * @param chainId - The chain the profile's network is on.
 * @returns The document's file and its directory.
 */
export function createNetworksFile(chainId = TestChainId): NetworksFileFixture {
  const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-networks-")),
    file = Path.join(directory, "networks.json")
  Fs.writeFileSync(
    file,
    JSON.stringify({
      networks: {
        [TestNetworkName]: {
          ethereum: {
            chainId,
            rpc: { url: "https://rpc.example/key/secret" },
            beacon: [{ url: "https://beacon.example" }],
            addressBook: "./book.json",
            deployBlock: 100,
            artifactsPath: "./artifacts"
          }
        }
      }
    })
  )
  return { file, directory }
}

/** The one profile {@link createNetworksFile} writes. */
export const TestNetworkName = "test-net"

/** The chain {@link TestNetworkName}'s network is on, unless a test names another. */
export const TestChainId = 560_048

/** A temporary directory holding `files` (name → JSON content). */
export function createInterfaceDirectory(files: Record<string, unknown>): string {
  const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-interfaces-"))
  Object.entries(files).forEach(([name, content]) =>
    Fs.writeFileSync(Path.join(directory, name), JSON.stringify(content))
  )
  return directory
}
