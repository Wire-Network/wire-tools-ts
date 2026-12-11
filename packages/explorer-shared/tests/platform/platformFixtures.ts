import {
  CallKind,
  InterfaceResolver,
  TransactionStatus,
  type ActivityOptions,
  type ChainInspector,
  type RegisteredContract,
  type ClusterContractRegistry,
  type DecodedCall,
  type DecodedTransaction,
  type TimeWindow
} from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"

/** A contract of the fake cluster. */
export function createContract(chain: ChainKind, label: string, address: string): RegisteredContract {
  return { chain, label, address, aliases: [] }
}

/** The fake cluster's contracts: two on Ethereum, one on Solana, one on WIRE. */
export const Contracts = [
  createContract(ChainKind.EVM, "OPPInbound", "0x01"),
  createContract(ChainKind.EVM, "SyndicationPool", "0x02"),
  createContract(ChainKind.SVM, "liqsol_core", "Program1111"),
  createContract(ChainKind.WIRE, "sysio.msgch", "sysio.msgch")
]

/**
 * A registry over `contracts` without a cluster behind it: endpoints are
 * placeholders no test dials, `find` matches labels and addresses, and the
 * configuration holds only the cluster path.
 */
export function createFakeRegistry(contracts: RegisteredContract[] = Contracts, clusterPath = "/no-cluster"): ClusterContractRegistry {
  return {
    config: { clusterPath },
    contracts,
    interfaces: new InterfaceResolver(),
    assertEndpoint: (chain: ChainKind) => `${ChainKind[chain]}-endpoint`,
    ofChain: (chain: ChainKind) => contracts.filter(contract => contract.chain === chain),
    find: (query: string) => contracts.filter(contract => contract.label === query || contract.address === query)
  } as unknown as ClusterContractRegistry
}

/** A call to `fn`, with arguments. */
export function createCall(fn: string, args: DecodedCall["arguments"] = []): DecodedCall {
  return {
    kind: CallKind.call,
    to: { address: "0x01" },
    function: fn,
    arguments: args,
    accounts: [],
    result: [],
    events: [],
    calls: [],
    details: []
  }
}

/** A transaction on `chain` at `seconds` past the epoch. */
export function createTransaction(chain: ChainKind, id: string, seconds: number, calls: DecodedCall[] = []): DecodedTransaction {
  return {
    chain,
    id,
    block: seconds,
    time: new Date(seconds * 1_000),
    status: TransactionStatus.success,
    sender: { address: "sender" },
    calls,
    balanceChanges: [],
    details: []
  }
}

/** A window from the epoch to ten seconds past it. */
export function createWindow(follow = false): TimeWindow {
  return { from: new Date(0), to: new Date(10_000), follow }
}

/** An inspector whose activity is `transactions` and whose transaction is the first. */
export function createFakeInspector(chain: ChainKind, transactions: DecodedTransaction[]): jest.Mocked<ChainInspector> {
  return {
    chain,
    interfaces: new InterfaceResolver(),
    state: jest.fn(),
    activity: jest.fn((_window: TimeWindow, _options: ActivityOptions) => yieldTransactions(transactions)),
    transaction: jest.fn(async (_id: string) => transactions[0]),
    close: jest.fn()
  } as jest.Mocked<ChainInspector>
}

/** Yield `transactions`, in order. */
export async function* yieldTransactions(transactions: DecodedTransaction[]): AsyncGenerator<DecodedTransaction> {
  yield* transactions
}

/** Fail with `message` without a transaction. */
export async function* failActivity(message: string): AsyncGenerator<DecodedTransaction> {
  yield* []
  throw new Error(message)
}
