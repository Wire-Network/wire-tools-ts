import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import {
  CallKind,
  InterfaceResolver,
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
  type StakingOperator,
  type StakingValidator
} from "@wireio/explorer-shared"
import { ExplorerContext } from "@wireio/explorer-tool-cli"
import { ChainKind } from "@wireio/opp-typescript-models"

/** An Ethereum pool contract's address. */
export const Pool = "0x5FbDB2315678afecb367f032d93F642f64180aa3"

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

/** A network profile's registry: one Ethereum contract on the fake endpoint. */
export function createFakeNetworkRegistry(): NetworkContractRegistry {
  return createFakeRegistry(ClusterContracts.filter(contract => contract.chain === ChainKind.EVM)) as unknown as NetworkContractRegistry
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

/** A staking inspector answering with `validators`, `operators` and a recording run of `records`. */
export function createFakeStakingInspector(
  validators: StakingValidator[] = [],
  operators: StakingOperator[] = [],
  records: StakingBalanceRecord[] = []
) {
  return {
    chain: ChainKind.EVM,
    validators: jest.fn(async () => ({ ...createStakingSource(), validators })),
    operators: jest.fn(async () => ({ ...createStakingSource(), operators })),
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
    createNetworkRegistry = jest.fn(async (_network: NetworkProfile.Named, _environment: NodeJS.ProcessEnv) => networkRegistry),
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
 * @returns The document's file and its directory.
 */
export function createNetworksFile(): NetworksFileFixture {
  const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-networks-")),
    file = Path.join(directory, "networks.json")
  Fs.writeFileSync(
    file,
    JSON.stringify({
      networks: {
        [TestNetworkName]: {
          ethereum: {
            chainId: 560_048,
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

/** A temporary directory holding `files` (name → JSON content). */
export function createInterfaceDirectory(files: Record<string, unknown>): string {
  const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-interfaces-"))
  Object.entries(files).forEach(([name, content]) =>
    Fs.writeFileSync(Path.join(directory, name), JSON.stringify(content))
  )
  return directory
}
