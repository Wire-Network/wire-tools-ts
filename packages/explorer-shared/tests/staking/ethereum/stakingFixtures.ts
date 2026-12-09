import Fs from "node:fs"
import Path from "node:path"

import {
  ContractInterface,
  ContractRegistry,
  InterfaceResolver,
  LiqEthContract,
  LiqEthDeployment,
  StateEntryKind,
  type DecodedEvent,
  type DecodedValue,
  type EthereumStorageLayout,
  type LiqEthYieldSnapshot,
  type RegisteredContract,
  type StateEntry
} from "@wireio/explorer-shared"
import type { ChainInspectorEVM } from "@wireio/explorer-shared/inspectors/evm"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ethers } from "ethers"
import { match, P } from "ts-pattern"

import { FixedRegistry } from "../../platform/registry/registryFixtures.js"

/** KeyBondManager's queue layout as solc reports it (V3 and V4 alike): `pendingKeys` at slot 8. */
export const PendingKeysStorageLayout: EthereumStorageLayout = {
  storage: [
    { label: "UNUSED_pendingKeys", slot: "4", offset: 0, type: "t_struct(Bytes32Deque)_storage" },
    { label: "pendingKeys", slot: "8", offset: 0, type: "t_struct(List)_storage" }
  ],
  types: {
    "t_struct(List)_storage": {
      encoding: "inplace",
      label: "struct Bytes32DoublyLinkedList.List",
      numberOfBytes: "128",
      members: [
        { label: "_nodes", slot: "0", offset: 0, type: "t_mapping(t_bytes32,t_struct(Node)_storage)" },
        { label: "_head", slot: "1", offset: 0, type: "t_bytes32" },
        { label: "_tail", slot: "2", offset: 0, type: "t_bytes32" },
        { label: "_length", slot: "3", offset: 0, type: "t_uint256" }
      ]
    },
    "t_mapping(t_bytes32,t_struct(Node)_storage)": {
      encoding: "mapping",
      label: "mapping(bytes32 => struct Bytes32DoublyLinkedList.Node)",
      numberOfBytes: "32",
      key: "t_bytes32",
      value: "t_struct(Node)_storage"
    },
    "t_struct(Node)_storage": {
      encoding: "inplace",
      label: "struct Bytes32DoublyLinkedList.Node",
      numberOfBytes: "64",
      members: [
        { label: "_prev", slot: "0", offset: 0, type: "t_bytes32" },
        { label: "_next", slot: "1", offset: 0, type: "t_bytes32" }
      ]
    }
  }
}

/** A 32-byte word, hex. */
export function word(value: bigint): string {
  return `0x${value.toString(16).padStart(64, "0")}`
}

/** A node over fixed storage and the reads (address, slot, block) it answered. */
export interface StorageNodeFixture {
  provider: ethers.JsonRpcProvider
  reads: Array<[string, bigint, number]>
}

/** A node whose storage holds `slots` (absent slots read as zero), recording each read. */
export function createStorageNode(slots: Map<bigint, string>): StorageNodeFixture {
  const reads: Array<[string, bigint, number]> = [],
    provider = {
      getStorage: jest.fn(async (address: string, slot: bigint, block: number) => {
        reads.push([address, BigInt(slot), block])
        return slots.get(BigInt(slot)) ?? word(0n)
      })
    } as unknown as ethers.JsonRpcProvider
  return { provider, reads }
}

/** Human-readable ABIs of a liqETH deployment on the live versions (KeyBondManagerV3, StakingModuleV3, YieldOracleV2, WithdrawalVaultV2). */
export const LiveAbis: Partial<Record<LiqEthContract, string[]>> = {
  [LiqEthContract.StakingModule]: [
    "function getAllValIndexes() view returns (uint64[])",
    "function validatorByIndex(uint64) view returns (bytes)",
    "function getExitInfo(uint64) view returns (uint64)",
    "function getActivationEpoch(uint64) view returns (uint64)",
    "function getWithdrawableEpoch(uint64) view returns (uint64)",
    "function getKeyMetaByindex(uint64) view returns (bool exists, uint256 id, address operator, uint8 status)",
    "function allValIndexes(uint256) view returns (uint64)",
    "function _topups(uint256) view returns (uint64)",
    "function _pexits(uint256) view returns (uint64)",
    "function exitIndexes(uint256) view returns (uint64)",
    "function activationAt(uint256) view returns (uint64)",
    "function getExitIndexes(uint256,uint256) view returns (uint64[])",
    "function valIndexByPubkeyHash(bytes32) view returns (uint64)",
    "function GENESIS_TIME() view returns (uint64)",
    "function SECONDS_PER_SLOT() view returns (uint64)",
    "function SLOTS_PER_EPOCH() view returns (uint64)",
    "event Deposited(uint256 id)"
  ],
  [LiqEthContract.KeyBondManager]: [
    "function getKey(bytes32 id) view returns (tuple(address operator, bytes pubkey, bytes signature, uint8 status, uint256 activeTime))",
    "function validatorKeys(bytes32) view returns (uint8)",
    "function statusCounts(uint256) view returns (uint256)",
    "function ops(address) view returns (uint256)",
    "function bondSharesOf(address) view returns (uint256)",
    "function bondTokensOf(address) view returns (uint256)",
    "function activeKeysOf(address) view returns (uint256)",
    "function reservedBond(address) view returns (uint256)",
    "function excessKeyBondedCapacity(address) view returns (uint256)",
    "function getOperatorPurse(address) view returns (address)",
    "event BondLocked(address operator, uint256 amount)"
  ],
  [LiqEthContract.YieldOracle]: [
    "function curMeta() view returns (uint64 firstSubmissionTs, uint64 ts, bytes32 beaconRoot, bool finalized, uint64 round)",
    "function bonds(address) view returns (uint256)",
    "function submissions(uint64,address) view returns (bytes32)",
    "function getSubmissionArrays(uint64,address) view returns (uint256[])",
    "function getRoundSubmitters(uint64) view returns (address[])",
    "function beaconRootAtTs(uint64) view returns (bytes32)",
    "function isExecPayloadTimestamp(uint64) view returns (bool)",
    "event YieldSubmitted(uint64 ts, address proposer)"
  ],
  [LiqEthContract.LiqEthToken]: [
    "function balanceOf(address) view returns (uint256)",
    "function sharesOf(address) view returns (uint256)",
    "event Transfer(address indexed from, address indexed to, uint256 value)"
  ],
  [LiqEthContract.WithdrawalQueue]: [
    "function nextId() view returns (uint256)",
    "function exists(uint256) view returns (bool)",
    "function requests(uint256) view returns (uint256)",
    "function info(uint256) view returns (uint256)",
    "function ownerOf(uint256) view returns (address)",
    "function tokenByIndex(uint256) view returns (uint256)"
  ],
  [LiqEthContract.WithdrawalVault]: ["function sweepBuckets(uint256) view returns (uint256)"],
  [LiqEthContract.DepositManager]: ["function procFee(uint256) view returns (uint256)"],
  [LiqEthContract.LiqEthAuthority]: [
    "function hasRole(uint64,address) view returns (bool, uint32)",
    "function getTargetFunctionRole(address,bytes4) view returns (uint64)",
    "event RoleGranted(uint64 roleId, address account, uint32 delay, uint48 since, bool newMember)"
  ]
}

/** The address each fixture contract lives at. */
export function contractAddress(contract: LiqEthContract): string {
  return ethers.getAddress(`0x${(Object.values(LiqEthContract).indexOf(contract) + 0xa0).toString(16).padStart(40, "0")}`)
}

/** A registry over fake liqETH contracts, the deployment it describes, and its contracts. */
export interface DeploymentFixture {
  registry: FixedRegistry
  deployment: LiqEthDeployment
  contracts: RegisteredContract[]
}

/**
 * A registry and deployment over `abis`: each contract at {@link contractAddress},
 * its interface named `<Contract>V<version>` and sourced from `<Contract>V<version>.json`.
 */
export function createDeployment(
  abis: Partial<Record<LiqEthContract, string[]>> = LiveAbis,
  version = 3
): DeploymentFixture {
  const contracts = Object.keys(abis).map(name => {
      const contract = name as LiqEthContract,
        interfaceName = `${contract}V${version}`
      return {
        chain: ChainKind.EVM,
        label: contract,
        address: contractAddress(contract),
        aliases: [interfaceName],
        interfaceName,
        interfaceSource: `${interfaceName}.json`
      } as RegisteredContract
    }),
    interfaces = ContractRegistry.register(new InterfaceResolver(), {
      contracts: contracts.map(registered => ({
        contract: registered,
        contractInterface: ContractInterface.createEVM(
          { contractName: registered.label, abi: abis[registered.label as LiqEthContract] },
          registered.interfaceSource,
          registered.label
        )
      })),
      labels: []
    }),
    registry = new FixedRegistry(contracts, [ChainKind.EVM], interfaces)
  return { registry, deployment: LiqEthDeployment.create(registry), contracts }
}

/** The error a call the fake inspector has no answer for reverts with. */
export const UnansweredError = "Unanswered"

/** A view's revert, by its error's name. */
export interface FakeRevert {
  revert: string
}

/** A view's answer: a value, or a revert. */
export type FakeAnswer = DecodedValue | FakeRevert

/** A fake inspector and the calls (contract, function, arguments, block) it answered. */
export interface FakeInspectorFixture {
  inspector: ChainInspectorEVM
  calls: Array<[LiqEthContract, string, DecodedValue[], number]>
}

/**
 * An inspector whose `readFunction` answers from `answer(contract, function, arguments)`
 * (`undefined` answers a revert named `Unanswered`), recording each call.
 */
export function createFakeInspector(
  answer: (contract: LiqEthContract, name: string, callArguments: DecodedValue[]) => FakeAnswer
): FakeInspectorFixture {
  const byAddress = new Map(Object.values(LiqEthContract).map(contract => [contractAddress(contract), contract])),
    calls: Array<[LiqEthContract, string, DecodedValue[], number]> = [],
    inspector = {
      readFunction: jest.fn(async (address: string, name: string, callArguments: DecodedValue[], block: number): Promise<StateEntry> => {
        const contract = byAddress.get(address)
        calls.push([contract, name, callArguments, block])
        return match(answer(contract, name, callArguments) as unknown)
          .with({ revert: P.string }, ({ revert }): StateEntry => ({ kind: StateEntryKind.view, name, error: { name: revert, arguments: [] } }))
          .with(P.nullish, (): StateEntry => ({ kind: StateEntryKind.view, name, error: { name: UnansweredError, arguments: [] } }))
          .otherwise((value): StateEntry => ({ kind: StateEntryKind.view, name, value: value as DecodedValue }))
      })
    } as unknown as ChainInspectorEVM
  return { inspector, calls }
}

/** A decoded event with typed arguments. */
export function createEvent(name: string, args: Array<[string, string, DecodedValue]>, emitter = ethers.ZeroAddress): DecodedEvent {
  return { emitter: { address: emitter }, name, arguments: args.map(([argument, type, value]) => ({ name: argument, type, value })) }
}

/**
 * KeyBondManager's compiled artifact, debug file and build info under
 * `directory`, giving the pending-key layout ({@link PendingKeysStorageLayout}).
 *
 * @param directory - Where to write them.
 * @returns The artifact file (a registered contract's `interfaceSource`).
 */
export function writeKeyBondManagerArtifact(directory: string): string {
  const file = Path.join(directory, "KeyBondManager.sol", "KeyBondManagerV3.json"),
    sourceName = "contracts/liqEth/v3/KeyBondManager.sol"
  Fs.mkdirSync(Path.dirname(file), { recursive: true })
  Fs.writeFileSync(file, JSON.stringify({ contractName: "KeyBondManagerV3", sourceName, abi: [], deployedBytecode: "0x" }))
  Fs.writeFileSync(file.replace(".json", ".dbg.json"), JSON.stringify({ buildInfo: "../build-info.json" }))
  Fs.writeFileSync(
    Path.join(directory, "build-info.json"),
    JSON.stringify({ output: { contracts: { [sourceName]: { KeyBondManagerV3: { storageLayout: PendingKeysStorageLayout } } } } })
  )
  return file
}

/** bdj5's first V3 round's snapshot (the fields the balance import reads): validators 1657045–1657047 at slot 4545470. */
export const Bdj5Snapshot: LiqEthYieldSnapshot = {
  ts: 1_796_759_040,
  slot: 4_545_470,
  yieldRoot: "0xf57c7d5dbaa3e3cf7bc09b5ab218350918541512c963a9f299e1169ddeecda3a",
  indexes: ["1657045", "1657046", "1657047"],
  curBalances: ["32082923579", "32177591923", "32082725999"]
}
