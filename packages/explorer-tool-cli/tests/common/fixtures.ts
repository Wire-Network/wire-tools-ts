import Fs from "node:fs"
import Os from "node:os"
import Path from "node:path"

import {
  CallKind,
  InterfaceResolver,
  StateEntryKind,
  TransactionStatus,
  type ChainInspector,
  type ClusterContract,
  type ClusterContractRegistry,
  type ContractState,
  type DecodedTransaction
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
export const ClusterContracts: ClusterContract[] = [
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
export function createFakeRegistry(contracts: ClusterContract[] = ClusterContracts): ClusterContractRegistry {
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

/** A run whose output is captured, whose inspector is `inspector` and whose cluster is `registry`. */
export function createTestContext(inspector: ChainInspector, registry: ClusterContractRegistry = createFakeRegistry()) {
  const written: string[] = [],
    createInspector = jest.fn((_chain: ChainKind, _context: ChainInspector.Context) => inspector),
    createRegistry = jest.fn(async (_clusterPath: string) => registry),
    context = new ExplorerContext({ write: text => written.push(text), createInspector, createRegistry, stdoutIsTTY: false })
  return { context, written, createInspector, createRegistry, registry }
}

/** A temporary directory holding `files` (name → JSON content). */
export function createInterfaceDirectory(files: Record<string, unknown>): string {
  const directory = Fs.mkdtempSync(Path.join(Os.tmpdir(), "wex-interfaces-"))
  Object.entries(files).forEach(([name, content]) =>
    Fs.writeFileSync(Path.join(directory, name), JSON.stringify(content))
  )
  return directory
}
