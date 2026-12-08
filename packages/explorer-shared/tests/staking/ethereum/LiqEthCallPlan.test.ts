import { LiqEthCallPlan, LiqEthContract, LiqEthReader, type DecodedValue } from "@wireio/explorer-shared"
import { ethers } from "ethers"

import { contractAddress, createDeployment, createEvent, createFakeInspector, type FakeAnswer } from "./stakingFixtures.js"

const Deployer = "0x8950f8c02FC146068F05C795B6Bc313A90290800",
  EventOperator = ethers.getAddress("0x00000000000000000000000000000000000000e1"),
  KeyOperator = ethers.getAddress("0x00000000000000000000000000000000000000e2"),
  Submitter = ethers.getAddress("0x00000000000000000000000000000000000000e3"),
  Holder = ethers.getAddress("0x00000000000000000000000000000000000000e4"),
  Purse = ethers.getAddress("0x00000000000000000000000000000000000000e5"),
  Member = ethers.getAddress("0x00000000000000000000000000000000000000e6"),
  PendingKey = `0x${"11".repeat(32)}`,
  DepositedKey = 2n ** 64n + 5n,
  Pubkey = `0x${"aa".repeat(48)}`,
  Indexes = [1_657_045n, 1_657_046n]

/** The key digest StakingModule records for validator `index`. */
function metaId(index: bigint): bigint {
  return 2n ** 200n + index
}

/** Every argument list a recorded function was called with. */
function argumentsOf(reader: LiqEthReader, key: string): DecodedValue[][] {
  return (reader.records.get(key) ?? []).map(record => record.arguments)
}

describe("LiqEthCallPlan", () => {
  const { deployment } = createDeployment()
  let reader: LiqEthReader, result: LiqEthCallPlan.Result

  beforeAll(async () => {
    const { inspector } = createFakeInspector((contract, name, [first]) => {
      const index = typeof first === "bigint" ? first : 0n
      return (
        {
          getKeyMetaByindex: { exists: true, id: metaId(index), operator: KeyOperator, status: 3n },
          getKey: { operator: KeyOperator, pubkey: Pubkey, signature: "0x", status: 2n, activeTime: 0n },
          getOperatorPurse: first === Deployer ? Purse : ethers.ZeroAddress,
          allValIndexes: index < 2n ? Indexes[Number(index)] : { revert: "Panic" },
          activationAt: index < 2n ? index : { revert: "LIQETH_StakeActivationIndexOutOfBounds" },
          exists: index === 1n,
          tokenByIndex: { revert: "ERC721OutOfBoundsIndex" },
          sweepBuckets: { revert: "Panic" },
          _topups: { revert: "Panic" },
          _pexits: { revert: "Panic" },
          exitIndexes: { revert: "Panic" }
        } as Record<string, FakeAnswer>
      )[name] ?? 1n
    })
    reader = new LiqEthReader(inspector, deployment, 4_173_006)
    result = await LiqEthCallPlan.read(reader, {
      views: new Map([
        [LiqEthContract.StakingModule, new Map<string, DecodedValue>([["getAllValIndexes", Indexes]])],
        [LiqEthContract.YieldOracle, new Map<string, DecodedValue>([["curMeta", { firstSubmissionTs: 0n, ts: 1_000n, beaconRoot: "0x", finalized: false, round: 12n }]])],
        [LiqEthContract.WithdrawalQueue, new Map<string, DecodedValue>([["nextId", 2n]])]
      ]),
      events: [
        createEvent("Deposited", [["id", "uint256", DepositedKey]]),
        createEvent("Deposited", [["id", "uint256", 7n]]),
        createEvent("BondLocked", [["operator", "address", EventOperator], ["amount", "uint256", 5n]]),
        createEvent("YieldSubmitted", [["ts", "uint64", 900n], ["proposer", "address", Submitter]]),
        createEvent("Transfer", [["from", "address", ethers.ZeroAddress], ["to", "address", Holder], ["value", "uint256", 5n]]),
        createEvent("RoleGranted", [["roleId", "uint64", 1n], ["account", "address", Member], ["delay", "uint32", 0n], ["since", "uint48", 0n], ["newMember", "bool", true]])
      ],
      pendingKeyHashes: [PendingKey],
      knownWallets: [Deployer.toLowerCase()],
      contractAddresses: [contractAddress(LiqEthContract.LiqEthToken)]
    })
  })

  it("reads every validator index's views and the staking arrays to their end", () => {
    expect(result.validatorIndexes).toEqual(Indexes)
    expect(argumentsOf(reader, "StakingModule.validatorByIndex")).toEqual(Indexes.map(index => [index]))
    expect(argumentsOf(reader, "StakingModule.getKeyMetaByindex")).toEqual(Indexes.map(index => [index]))
    expect(argumentsOf(reader, "StakingModule.allValIndexes")).toEqual([[0n], [1n], [2n]])
    expect(argumentsOf(reader, "StakingModule.activationAt")).toEqual([[1n], [2n]])
    expect(argumentsOf(reader, "StakingModule.getExitIndexes")).toEqual([LiqEthCallPlan.ExitIndexesPage])
  })

  it("reads every key the pending queue, the key metadata and large deposit ids name, with its public key", () => {
    const digests = [PendingKey, ...Indexes.map(index => LiqEthCallPlan.toWord(metaId(index))), LiqEthCallPlan.toWord(DepositedKey)]
    expect([...result.keys.keys()]).toEqual(digests)
    expect([...result.keys.values()].every(pubkey => pubkey === Pubkey)).toBe(true)
    expect(argumentsOf(reader, "KeyBondManager.getKey")).toEqual(digests.map(digest => [digest]))
    expect(argumentsOf(reader, "StakingModule.valIndexByPubkeyHash")).toEqual(digests.map(digest => [digest]))
    expect(argumentsOf(reader, "KeyBondManager.statusCounts")).toEqual(LiqEthCallPlan.KeyStatuses.map(status => [status]))
  })

  it("reads the known wallets, event operators and key operators as operators, and every holder's balance", () => {
    expect(result.operators).toEqual([ethers.getAddress(Deployer), EventOperator, KeyOperator])
    expect(argumentsOf(reader, "KeyBondManager.excessKeyBondedCapacity")).toEqual(result.operators.map(operator => [operator]))
    expect(argumentsOf(reader, "LiqEthToken.balanceOf")).toEqual(
      [...result.operators, contractAddress(LiqEthContract.LiqEthToken), Purse, Holder].map(holder => [holder])
    )
  })

  it("reads the oracle's submitters (known wallets and every bond or round event's address), their submissions in the known rounds, and the beacon timestamps", () => {
    const submitters = [ethers.getAddress(Deployer), EventOperator, Submitter]
    expect(argumentsOf(reader, "YieldOracle.bonds")).toEqual([...result.operators, Submitter].map(account => [account]))
    expect(argumentsOf(reader, "YieldOracle.submissions")).toEqual(submitters.map(submitter => [12n, submitter]))
    expect(argumentsOf(reader, "YieldOracle.getRoundSubmitters")).toEqual([[12n]])
    expect(argumentsOf(reader, "YieldOracle.beaconRootAtTs")).toEqual([[1_000n], [900n]])
  })

  it("reads every withdrawal request id, and the details of the existing ones", () => {
    expect(argumentsOf(reader, "WithdrawalQueue.exists")).toEqual([[0n], [1n], [2n]])
    expect(argumentsOf(reader, "WithdrawalQueue.info")).toEqual([[1n]])
    expect(argumentsOf(reader, "WithdrawalQueue.ownerOf")).toEqual([[1n]])
    expect(argumentsOf(reader, "DepositManager.procFee")).toEqual([[LiqEthCallPlan.ProcessingFeeDeposit]])
  })

  it("reads each role grant the authority's events name", () => {
    expect(argumentsOf(reader, "LiqEthAuthority.hasRole")).toEqual([[1n, Member]])
  })

  it("skips the calls the live versions lack", () => {
    expect([...reader.skipped].sort()).toEqual([
      "KeyBondManager.retiredPubkeys/1",
      "StakingModule.maturedTopupsGwei/1",
      "WithdrawalVault.getExitRequests/2",
      "WithdrawalVault.partialExitAvailableGwei/1",
      "WithdrawalVault.partialExitMarginGwei/1"
    ])
  })

  it("spells a key digest as a 32-byte word whatever form a contract gave it in", () => {
    expect(LiqEthCallPlan.toWord(5n)).toBe(`0x${"0".repeat(63)}5`)
    expect(LiqEthCallPlan.toWord(5)).toBe(`0x${"0".repeat(63)}5`)
    expect(LiqEthCallPlan.toWord(`0x${"AB".repeat(32)}`)).toBe(`0x${"ab".repeat(32)}`)
    expect(LiqEthCallPlan.toWord("0x05")).toBe(`0x${"0".repeat(63)}5`)
  })

  it("reads the arguments of each event with a name", () => {
    expect(LiqEthCallPlan.eventRecords([createEvent("Deposited", [["id", "uint256", 7n]])], "Deposited")).toEqual([{ id: 7n }])
  })
})
