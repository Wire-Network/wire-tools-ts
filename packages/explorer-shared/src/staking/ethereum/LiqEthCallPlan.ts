import { ethers } from "ethers"
import { match, P } from "ts-pattern"

import type { DecodedEvent, DecodedValue, DecodedValueRecord } from "../../model/index.js"
import { LiqEthContract } from "./LiqEthContract.js"
import type { LiqEthReader } from "./LiqEthReader.js"

/**
 * Every per-validator, per-key, per-operator, per-round and per-request view
 * of a liqETH deployment, read through a {@link LiqEthReader}. Which validators,
 * keys, operators, submitters, holders and requests exist is learned from the
 * deployment's own views, events and pending-key queue as the plan goes: the
 * contracts keep no lists of them.
 */
export namespace LiqEthCallPlan {
  /** StakingModule views read per validator index. */
  export const ValidatorFunctions = ["validatorByIndex", "getExitInfo", "getActivationEpoch", "getWithdrawableEpoch", "maturedTopupsGwei"] as const
  /** WithdrawalVault views read per validator index (V3 and later). */
  export const VaultValidatorFunctions = ["partialExitAvailableGwei", "partialExitMarginGwei"] as const
  /** StakingModule's validator key metadata, per validator index. */
  export const KeyMetaFunction = "getKeyMetaByindex"
  /** StakingModule's list of every validator index it recorded. */
  export const ValidatorIndexesView = "getAllValIndexes"
  /** StakingModule's public arrays, read to their end. */
  export const StakingArrays = ["allValIndexes", "_topups", "_pexits", "exitIndexes"] as const
  /** StakingModule's activation queue, read to its end from {@link ActivationQueueStart}. */
  export const ActivationQueue = "activationAt"
  /** The first index of {@link ActivationQueue}. */
  export const ActivationQueueStart = 1
  /** StakingModule's exit-index page. */
  export const ExitIndexesFunction = "getExitIndexes"
  /** The page {@link ExitIndexesFunction} is read with. */
  export const ExitIndexesPage = [0n, 1_000n]
  /** KeyBondManager's key record of a digest (its public key and operator). */
  export const KeyFunction = "getKey"
  /** KeyBondManager's other views read per key digest. */
  export const KeyDigestFunctions = ["validatorKeys", "retiredPubkeys"] as const
  /** StakingModule's validator index of a key digest. */
  export const ValidatorIndexByKeyFunction = "valIndexByPubkeyHash"
  /** KeyBondManager's count of keys per status. */
  export const StatusCountsFunction = "statusCounts"
  /** The statuses {@link StatusCountsFunction} is read for (`ValidatorKeyStatus` 0–5). */
  export const KeyStatuses = [0n, 1n, 2n, 3n, 4n, 5n]
  /** KeyBondManager views read per operator. */
  export const OperatorFunctions = ["ops", "bondSharesOf", "bondTokensOf", "activeKeysOf", "reservedBond", "excessKeyBondedCapacity"] as const
  /** KeyBondManager's purse of an operator (a holder of liqETH). */
  export const PurseFunction = "getOperatorPurse"
  /** Events whose address arguments are operators. */
  export const OperatorEvents = ["BondLocked", "BondUnlocked", "ValidatorDeposited", "OperatorPurseFunded"] as const
  /** StakingModule's deposit event, whose `id` is a key digest. */
  export const DepositedEvent = "Deposited"
  /** LiqEthToken views read per holder. */
  export const HolderFunctions = ["balanceOf", "sharesOf"] as const
  /** The token transfer event, whose `from` / `to` are holders. */
  export const TransferEvent = "Transfer"
  /** The transfer event's holder arguments. */
  export const TransferHolders = ["from", "to"] as const
  /** YieldOracle's bond of a submitter. */
  export const OracleBondFunction = "bonds"
  /** YieldOracle views read per (round, submitter). */
  export const SubmissionFunctions = ["submissions", "getSubmissionArrays"] as const
  /** YieldOracle's submitters of a round. */
  export const RoundSubmittersFunction = "getRoundSubmitters"
  /** YieldOracle views read per beacon timestamp. */
  export const TimestampFunctions = ["beaconRootAtTs", "isExecPayloadTimestamp"] as const
  /** Events whose address arguments are oracle submitters. */
  export const SubmitterEvents = ["YieldSubmitted", "YieldRevealed", "BondDeposited", "BondLocked", "BondSlashed", "Finalized"] as const
  /** Events whose `ts` is a beacon timestamp. */
  export const TimestampEvents = ["YieldSubmitted", "YieldRevealed", "Finalized"] as const
  /** YieldOracle's round records, each with `round` and `ts`. */
  export const RoundViews = ["curMeta", "prevMeta", "prevFinal"] as const
  /** WithdrawalQueue's existence of a request id. */
  export const ExistsFunction = "exists"
  /** WithdrawalQueue's request record of an id. */
  export const RequestFunction = "requests"
  /** The most withdrawal request ids read. */
  export const MaxRequestIds = 1_000
  /** WithdrawalQueue views read per existing request id. */
  export const ExistingRequestFunctions = ["info", "ownerOf"] as const
  /** WithdrawalQueue's next request id. */
  export const NextRequestView = "nextId"
  /** WithdrawalQueue's token enumeration. */
  export const TokenByIndexFunction = "tokenByIndex"
  /** WithdrawalVault's sweep buckets. */
  export const SweepBucketsFunction = "sweepBuckets"
  /** WithdrawalVault's exit request page (V3 and later). */
  export const ExitRequestsFunction = "getExitRequests"
  /** The page {@link ExitRequestsFunction} is read with. */
  export const ExitRequestsPage = [0n, 1_000n]
  /** DepositManager's fee of a deposit. */
  export const ProcessingFeeFunction = "procFee"
  /** The deposit {@link ProcessingFeeFunction} is read for: 1 ETH. */
  export const ProcessingFeeDeposit = ethers.parseEther("1")
  /** LiqEthAuthority's role membership. */
  export const HasRoleFunction = "hasRole"
  /** LiqEthAuthority's role grant event. */
  export const RoleGrantedEvent = "RoleGranted"
  /** LiqEthAuthority's function role. */
  export const FunctionRoleFunction = "getTargetFunctionRole"
  /** LiqEthAuthority's function-role event. */
  export const FunctionRoleEvent = "TargetFunctionRoleUpdated"
  /** The smallest StakingModule `Deposited` id that is a key digest (smaller ids are counters). */
  export const DigestThreshold = 2n ** 64n
  /** The `ValidatorKey` member holding the public key. */
  export const PubkeyMember = "pubkey"
  /** The `ValidatorKey` member holding the operator. */
  export const OperatorMember = "operator"
  /** The key metadata member holding the key digest. */
  export const IdMember = "id"
  /** A round record's round number. */
  export const RoundMember = "round"
  /** A round record's (or event's) beacon timestamp. */
  export const TimestampMember = "ts"
  /** The ABI type of an address argument. */
  export const AddressType = "address"

  /** What the plan starts from. */
  export interface Inputs {
    /** Each contract's argument-free views, by function name (the captured state). */
    views: Map<LiqEthContract, Map<string, DecodedValue>>
    /** Every event the deployment emitted, decoded. */
    events: DecodedEvent[]
    /** The pending-key queue's digests. */
    pendingKeyHashes: string[]
    /** Wallets to read as operators, submitters and holders whatever the events say (the profile's named wallets). */
    knownWallets: string[]
    /** The deployment's contract addresses, read as liqETH holders. */
    contractAddresses: string[]
  }

  /** What the plan learned. */
  export interface Result {
    /** Every validator index StakingModule recorded. */
    validatorIndexes: bigint[]
    /** Every key digest, with its public key when `getKey` gave one. */
    keys: Map<string, string>
    /** The operators read. */
    operators: string[]
  }

  /**
   * Read every view the plan names; the reader keeps the results.
   *
   * @param reader - Reads and records the calls.
   * @param inputs - The views, events, pending keys and known accounts.
   * @returns The validators, keys and operators found.
   */
  export async function read(reader: LiqEthReader, inputs: Inputs): Promise<Result> {
    const validatorIndexes = await readValidators(reader, inputs),
      keys = await readKeys(reader, inputs, validatorIndexes),
      operators = await readOperators(reader, inputs, keys)
    await readOracle(reader, inputs)
    await readWithdrawals(reader, inputs)
    await readAuthority(reader, inputs)
    return { validatorIndexes, keys: new Map([...keys].map(([digest, key]) => [digest, key.pubkey])), operators }
  }

  /** One key: its public key and operator, as `getKey` gave them. */
  interface KeyRecord {
    pubkey?: string
    operator?: string
  }

  /** Validators: every recorded index's views, the staking arrays, and the exit page. */
  async function readValidators(reader: LiqEthReader, inputs: Inputs): Promise<bigint[]> {
    const indexes = asList(inputs.views.get(LiqEthContract.StakingModule)?.get(ValidatorIndexesView)).map(value => BigInt(value as bigint)),
      perIndex = indexes.map(index => [index])
    for (const name of ValidatorFunctions) await reader.callEach(LiqEthContract.StakingModule, name, perIndex)
    for (const name of VaultValidatorFunctions) await reader.callEach(LiqEthContract.WithdrawalVault, name, perIndex)
    await reader.callEach(LiqEthContract.StakingModule, KeyMetaFunction, perIndex)
    for (const name of StakingArrays) await reader.callUntilError(LiqEthContract.StakingModule, name)
    await reader.callUntilError(LiqEthContract.StakingModule, ActivationQueue, ActivationQueueStart)
    await reader.call(LiqEthContract.StakingModule, ExitIndexesFunction, ExitIndexesPage)
    return indexes
  }

  /** Keys: every digest the pending queue, the key metadata and the deposit events name. */
  async function readKeys(reader: LiqEthReader, inputs: Inputs, indexes: bigint[]): Promise<Map<string, KeyRecord>> {
    const metas = await reader.callEach(
        LiqEthContract.StakingModule,
        KeyMetaFunction,
        indexes.map(index => [index])
      ),
      deposited = argumentValues(inputs.events, [DepositedEvent], IdMember).filter(
        value => typeof value === "bigint" && value >= DigestThreshold
      ),
      digests = unique(
        [...inputs.pendingKeyHashes, ...metas.map(meta => member(meta?.value, IdMember)), ...deposited]
          .filter(value => value != null)
          .map(toWord)
      ),
      perDigest = digests.map(digest => [digest]),
      records = await reader.callEach(LiqEthContract.KeyBondManager, KeyFunction, perDigest)
    for (const name of KeyDigestFunctions) await reader.callEach(LiqEthContract.KeyBondManager, name, perDigest)
    await reader.callEach(LiqEthContract.StakingModule, ValidatorIndexByKeyFunction, perDigest)
    await reader.callEach(LiqEthContract.KeyBondManager, StatusCountsFunction, KeyStatuses.map(status => [status]))
    return new Map(
      digests.map((digest, position) => [
        digest,
        {
          pubkey: member(records[position]?.value, PubkeyMember) as string,
          operator: member(records[position]?.value, OperatorMember) as string
        }
      ])
    )
  }

  /** Operators (bonds, purses) and the liqETH holders they and the events name. */
  async function readOperators(reader: LiqEthReader, inputs: Inputs, keys: Map<string, KeyRecord>): Promise<string[]> {
    const operators = uniqueAddresses([
        ...inputs.knownWallets,
        ...addressArguments(inputs.events, OperatorEvents),
        ...[...keys.values()].map(key => key.operator)
      ]),
      perOperator = operators.map(operator => [operator])
    for (const name of OperatorFunctions) await reader.callEach(LiqEthContract.KeyBondManager, name, perOperator)
    const purses = await reader.callEach(LiqEthContract.KeyBondManager, PurseFunction, perOperator)
    await reader.callEach(LiqEthContract.YieldOracle, OracleBondFunction, perOperator)
    const holders = uniqueAddresses([
      ...operators,
      ...inputs.contractAddresses,
      ...purses.map(purse => purse?.value as string),
      ...TransferHolders.flatMap(name => argumentValues(inputs.events, [TransferEvent], name) as string[])
    ]).filter(holder => holder !== ethers.ZeroAddress)
    for (const name of HolderFunctions) await reader.callEach(LiqEthContract.LiqEthToken, name, holders.map(holder => [holder]))
    return operators
  }

  /** The oracle: submitters' bonds and submissions in the current and previous rounds, and the beacon timestamps it recorded. */
  async function readOracle(reader: LiqEthReader, inputs: Inputs): Promise<void> {
    const oracleViews = inputs.views.get(LiqEthContract.YieldOracle),
      submitters = uniqueAddresses([...inputs.knownWallets, ...addressArguments(inputs.events, SubmitterEvents)]),
      rounds = unique(RoundViews.map(name => member(oracleViews?.get(name), RoundMember)).filter(value => value != null).map(String)).map(BigInt),
      timestamps = unique(
        [
          ...RoundViews.map(name => member(oracleViews?.get(name), TimestampMember)),
          ...argumentValues(inputs.events, TimestampEvents, TimestampMember)
        ]
          .filter(value => value != null && BigInt(value as bigint) !== 0n)
          .map(String)
      ).map(BigInt)
    await reader.callEach(LiqEthContract.YieldOracle, OracleBondFunction, submitters.map(submitter => [submitter]))
    for (const name of SubmissionFunctions)
      await reader.callEach(
        LiqEthContract.YieldOracle,
        name,
        rounds.flatMap(round => submitters.map(submitter => [round, submitter]))
      )
    await reader.callEach(LiqEthContract.YieldOracle, RoundSubmittersFunction, rounds.map(round => [round]))
    for (const name of TimestampFunctions)
      await reader.callEach(LiqEthContract.YieldOracle, name, timestamps.map(timestamp => [timestamp]))
  }

  /** Withdrawal requests (every id up to `nextId`), the queue's tokens, the vault's sweeps and exit requests, and the deposit fee. */
  async function readWithdrawals(reader: LiqEthReader, inputs: Inputs): Promise<void> {
    const nextId = Number(inputs.views.get(LiqEthContract.WithdrawalQueue)?.get(NextRequestView) ?? 0n),
      ids = Array.from({ length: Math.min(nextId + 1, MaxRequestIds) }, (_unused, id) => [BigInt(id)]),
      exists = await reader.callEach(LiqEthContract.WithdrawalQueue, ExistsFunction, ids)
    await reader.callEach(LiqEthContract.WithdrawalQueue, RequestFunction, ids)
    const existing = ids.filter((_id, position) => exists[position]?.value === true)
    for (const name of ExistingRequestFunctions) await reader.callEach(LiqEthContract.WithdrawalQueue, name, existing)
    await reader.callUntilError(LiqEthContract.WithdrawalQueue, TokenByIndexFunction)
    await reader.callUntilError(LiqEthContract.WithdrawalVault, SweepBucketsFunction)
    await reader.call(LiqEthContract.WithdrawalVault, ExitRequestsFunction, ExitRequestsPage)
    await reader.call(LiqEthContract.DepositManager, ProcessingFeeFunction, [ProcessingFeeDeposit])
  }

  /** The authority: each role grant and function role its events name. */
  async function readAuthority(reader: LiqEthReader, inputs: Inputs): Promise<void> {
    const grants = eventRecords(inputs.events, RoleGrantedEvent).map(record => [record.roleId, record.account]),
      functionRoles = eventRecords(inputs.events, FunctionRoleEvent).map(record => [record.target, record.selector])
    await reader.callEach(LiqEthContract.LiqEthAuthority, HasRoleFunction, grants)
    await reader.callEach(LiqEthContract.LiqEthAuthority, FunctionRoleFunction, functionRoles)
  }

  /**
   * A value as a 32-byte word: a key digest whether a contract gave it as
   * `bytes32` or `uint256`.
   *
   * @param value - A bigint or hex string.
   * @returns `0x` + 64 lower-case hex digits.
   */
  export function toWord(value: DecodedValue): string {
    // Matched as `unknown`: narrowing the recursive DecodedValue union is too deep for tsc.
    return match(value as unknown)
      .with(P.bigint, big => ethers.toBeHex(big, 32))
      .with(P.number, number => ethers.toBeHex(number, 32))
      .otherwise(text => ethers.zeroPadValue(String(text), 32).toLowerCase())
  }

  /** The arguments of each event with a name, as name → value records. */
  export function eventRecords(events: DecodedEvent[], name: string): DecodedValueRecord[] {
    return events
      .filter(event => event.name === name)
      .map(event => Object.fromEntries(event.arguments.map(argument => [argument.name, argument.value])))
  }

  /** One argument's value in every event with one of the names. */
  function argumentValues(events: DecodedEvent[], names: readonly string[], argument: string): DecodedValue[] {
    return names.flatMap(name => eventRecords(events, name).map(record => record[argument])).filter(value => value !== undefined)
  }

  /** Every address-typed argument of the events with one of the names. */
  function addressArguments(events: DecodedEvent[], names: readonly string[]): string[] {
    return events
      .filter(event => names.includes(event.name))
      .flatMap(event => event.arguments.filter(argument => argument.type === AddressType).map(argument => argument.value as string))
  }

  /** A record member, when the value is a record. */
  function member(value: DecodedValue, name: string): DecodedValue {
    return isRecord(value) ? value[name] : undefined
  }

  /** A list value's elements; an empty list for anything else. */
  function asList(value: DecodedValue): DecodedValue[] {
    return Array.isArray(value) ? value : []
  }

  /** Whether a value is a record. */
  function isRecord(value: DecodedValue): value is DecodedValueRecord {
    return typeof value === "object" && value != null && !Array.isArray(value)
  }

  /** Distinct strings, in first-seen order. */
  function unique(values: string[]): string[] {
    return [...new Set(values)]
  }

  /** Distinct addresses, checksummed, in first-seen order; anything that is not an address is dropped. */
  function uniqueAddresses(values: string[]): string[] {
    return unique(values.filter(value => value != null && ethers.isAddress(value)).map(value => ethers.getAddress(value.toLowerCase())))
  }
}
