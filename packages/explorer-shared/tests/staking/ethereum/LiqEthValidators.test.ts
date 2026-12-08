import {
  AddressBook,
  BeaconTime,
  BeaconValidatorStatus,
  LiqEthKeyStatus,
  LiqEthValidators,
  StakingValidator,
  StakingValidatorStage,
  StateEntryKind,
  type BeaconClient,
  type DecodedValue,
  type StateEntry
} from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ethers } from "ethers"

const Operator = ethers.getAddress("0x00000000000000000000000000000000000000e1"),
  BlockTime = new Date("2026-12-08T12:00:00Z"),
  HeadTime = new Date("2026-12-08T12:00:12Z"),
  Time = new BeaconTime(1_742_213_400n, 12n, 32n),
  ChurnGwei = 256_000_000_000n,
  DepositGwei = 32_000_000_000n

/** A key's public key: 48 bytes of `byte`. */
function pubkey(byte: string): string {
  return `0x${byte.repeat(48)}`
}

/** A key's digest: 32 bytes of `byte`. */
function digest(byte: string): string {
  return `0x${byte.repeat(32)}`
}

/** A view entry answering `value`. */
function entry(name: string, value: DecodedValue): StateEntry {
  return { kind: StateEntryKind.view, name, value }
}

/** What differs between the keys the tests read. */
interface KeyFields {
  byte: string
  status: LiqEthKeyStatus
  operator?: string
  activeTime?: bigint
  index?: bigint
  record?: DecodedValue
}

/** One key as the reader returns it. */
function keyRead(fields: KeyFields): LiqEthValidators.KeyRead {
  const { byte, status, operator = Operator, activeTime = 0n, index = 0n, record } = fields
  return {
    digest: digest(byte),
    key: entry(LiqEthValidators.KeyFunction, { operator, pubkey: pubkey(byte), signature: "0x", status: BigInt(status), activeTime }),
    recordedIndex: entry(LiqEthValidators.IndexFunction, index),
    ...(record != null && { record: entry(LiqEthValidators.RecordFunction, record) })
  }
}

/** A recorded validator: `members` over an active one with no exit. */
function record(members: Record<string, DecodedValue> = {}): DecodedValue {
  return {
    activationEpoch: 100n,
    exitEpoch: BeaconTime.FarFutureEpoch,
    withdrawableEpoch: BeaconTime.FarFutureEpoch,
    withdrawn: false,
    fullExitStakeGwei: 0n,
    exitRequestExpiresAt: 0n,
    ...members
  }
}

/** The beacon chain's record of the validator of key `byte`. */
function beaconValidator(byte: string, index: number, status: BeaconValidatorStatus, balanceGwei = 32_083_000_000n): BeaconClient.Validator {
  return {
    index: String(index),
    balance: String(balanceGwei),
    status,
    validator: {
      pubkey: pubkey(byte).toUpperCase().replace("0X", "0x"),
      withdrawal_credentials: "0x02",
      effective_balance: String(DepositGwei),
      slashed: false,
      activation_eligibility_epoch: "90",
      activation_epoch: "95",
      exit_epoch: String(BeaconTime.FarFutureEpoch),
      withdrawable_epoch: String(BeaconTime.FarFutureEpoch)
    }
  }
}

/** A deposit waiting in the beacon chain's queue. */
function pendingDeposit(byte: string, amountGwei = DepositGwei): BeaconClient.PendingDeposit {
  return { pubkey: pubkey(byte), withdrawal_credentials: "0x02", amount: String(amountGwei), signature: "0x", slot: "1" }
}

/** Build the validators of `keys` with the inputs' defaults. */
function build(keys: LiqEthValidators.KeyRead[], inputs: Partial<LiqEthValidators.Inputs> = {}): StakingValidator[] {
  return LiqEthValidators.build({
    keys,
    pendingKeyHashes: [],
    beaconValidators: [],
    blockTime: BlockTime,
    addressBook: new AddressBook().set(ChainKind.EVM, Operator, "deployer"),
    ...inputs
  })
}

describe("LiqEthValidators", () => {
  describe("registered keys", () => {
    it("gives each its place in the pool's queue, and none when the queue does not hold it", () => {
      const [first, second, unqueued] = build(
        [keyRead({ byte: "aa", status: LiqEthKeyStatus.PENDING }), keyRead({ byte: "bb", status: LiqEthKeyStatus.PENDING }), keyRead({ byte: "cc", status: LiqEthKeyStatus.PENDING })],
        { pendingKeyHashes: [digest("bb"), digest("AA")] }
      )
      expect(first).toMatchObject({
        stage: StakingValidatorStage.registered,
        id: digest("bb"),
        operator: { address: Operator, label: "deployer" },
        indexRecorded: false,
        queue: { queue: StakingValidator.Queue.pool, position: 1, length: 2 }
      })
      expect(second).toMatchObject({ id: digest("aa"), queue: { position: 2 } })
      expect(unqueued.id).toBe(digest("cc"))
      expect(unqueued.queue).toBeUndefined()
      expect(first.depositedAt).toBeUndefined()
    })
  })

  describe("deposited keys", () => {
    it("places a key the beacon chain has not taken in its deposit queue: the ETH ahead, and the earliest activation at the churn cap", () => {
      const [validator] = build([keyRead({ byte: "aa", status: LiqEthKeyStatus.ACTIVE, activeTime: 1_796_000_000n })], {
          beaconQueue: {
            deposits: [pendingDeposit("01", 400_000_000_000n), pendingDeposit("02", 200_000_000_000n), pendingDeposit("aa"), pendingDeposit("03")],
            churnPerEpochGwei: ChurnGwei,
            time: Time,
            headTime: HeadTime
          }
        }),
        // 600 ETH ahead + its own 32 = 632 ETH, three epochs of 256 ETH, 384 s each.
        earliestAt = new Date(HeadTime.getTime() + 3 * 384 * 1_000)
      expect(validator).toMatchObject({
        stage: StakingValidatorStage.deposited,
        depositedAt: new Date(1_796_000_000_000),
        queue: { queue: StakingValidator.Queue.beacon, position: 3, length: 4, ahead: { value: 600n * 10n ** 18n, symbol: "ETH" }, earliestAt }
      })
      expect(validator.index).toBeUndefined()
      expect(validator.beacon).toBeUndefined()
    })

    it("gives no place to a deposit the beacon queue does not hold, or when the queue was not read", () => {
      const queue = { deposits: [pendingDeposit("01")], churnPerEpochGwei: ChurnGwei, time: Time, headTime: HeadTime },
        [missing] = build([keyRead({ byte: "aa", status: LiqEthKeyStatus.ACTIVE })], { beaconQueue: queue }),
        [unread] = build([keyRead({ byte: "aa", status: LiqEthKeyStatus.ACTIVE })])
      expect(missing).toMatchObject({ stage: StakingValidatorStage.deposited })
      expect(missing.queue).toBeUndefined()
      expect(missing.depositedAt).toBeUndefined()
      expect(unread.queue).toBeUndefined()
    })

    it("names no earliest activation without a churn", () => {
      const [validator] = build([keyRead({ byte: "aa", status: LiqEthKeyStatus.ACTIVE })], {
        beaconQueue: { deposits: [pendingDeposit("aa")], churnPerEpochGwei: 0n, time: Time, headTime: HeadTime }
      })
      expect(validator.queue).toMatchObject({ position: 1, ahead: { value: 0n } })
      expect(validator.queue.earliestAt).toBeUndefined()
    })

    it("calls a key active but unrecorded when the beacon chain runs it and the pool has not recorded its index", () => {
      const [validator] = build([keyRead({ byte: "aa", status: LiqEthKeyStatus.ACTIVE })], {
        beaconValidators: [beaconValidator("aa", 1_657_045, BeaconValidatorStatus.active_ongoing)]
      })
      expect(validator).toMatchObject({
        stage: StakingValidatorStage.activeUnrecorded,
        index: 1_657_045n,
        indexRecorded: false,
        activationEpoch: 95n,
        beacon: {
          status: BeaconValidatorStatus.active_ongoing,
          balance: { value: 32_083_000_000n * 10n ** 9n },
          effectiveBalance: { value: 32n * 10n ** 18n },
          slashed: false
        }
      })
      expect(validator.exitEpoch).toBeUndefined()
    })

    it("keeps a key the beacon chain has but has not activated in the deposited stage", () => {
      const [validator] = build([keyRead({ byte: "aa", status: LiqEthKeyStatus.ACTIVE })], {
        beaconValidators: [beaconValidator("aa", 9, BeaconValidatorStatus.pending_queued)]
      })
      expect(validator).toMatchObject({ stage: StakingValidatorStage.deposited, index: 9n, beacon: { status: BeaconValidatorStatus.pending_queued } })
    })

    it("calls a key active when the pool recorded its index, taking the recorded epochs first", () => {
      const [validator] = build([keyRead({ byte: "aa", status: LiqEthKeyStatus.ACTIVE, index: 1_657_046n, record: record() })], {
        beaconValidators: [beaconValidator("aa", 1_657_046, BeaconValidatorStatus.active_ongoing)]
      })
      expect(validator).toMatchObject({ stage: StakingValidatorStage.active, index: 1_657_046n, indexRecorded: true, activationEpoch: 100n })
    })
  })

  describe("exits", () => {
    it("calls a key exiting when the pool recorded an exit or withdrawable epoch, or holds an open full-exit request", () => {
      const stages = build(
        [
          keyRead({ byte: "aa", status: LiqEthKeyStatus.ACTIVE, index: 1n, record: record({ exitEpoch: 500n }) }),
          keyRead({ byte: "bb", status: LiqEthKeyStatus.ACTIVE, index: 2n, record: record({ withdrawableEpoch: 600n }) }),
          keyRead({
            byte: "cc",
            status: LiqEthKeyStatus.ACTIVE,
            index: 3n,
            record: record({ fullExitStakeGwei: DepositGwei, exitRequestExpiresAt: BigInt(BlockTime.getTime() / 1_000 + 60) })
          }),
          keyRead({
            byte: "dd",
            status: LiqEthKeyStatus.ACTIVE,
            index: 4n,
            record: record({ fullExitStakeGwei: DepositGwei, exitRequestExpiresAt: BigInt(BlockTime.getTime() / 1_000 - 60) })
          })
        ]
      ).map(validator => [validator.index, validator.stage])
      expect(stages).toEqual([
        [4n, StakingValidatorStage.active],
        [1n, StakingValidatorStage.exiting],
        [2n, StakingValidatorStage.exiting],
        [3n, StakingValidatorStage.exiting]
      ])
    })

    it("calls a key exiting when the beacon chain is taking it out, even unrecorded", () => {
      const [validator] = build([keyRead({ byte: "aa", status: LiqEthKeyStatus.ACTIVE })], {
        beaconValidators: [beaconValidator("aa", 7, BeaconValidatorStatus.withdrawal_done, 0n)]
      })
      expect(validator).toMatchObject({ stage: StakingValidatorStage.exiting, index: 7n, beacon: { balance: { value: 0n } } })
    })

    it("calls a key withdrawn once the pool recorded its withdrawal, whatever its exit", () => {
      const [validator] = build([keyRead({ byte: "aa", status: LiqEthKeyStatus.ACTIVE, index: 1n, record: record({ withdrawn: true, exitEpoch: 500n }) })])
      expect(validator).toMatchObject({ stage: StakingValidatorStage.withdrawn, exitEpoch: 500n })
    })
  })

  describe("stageOf", () => {
    it("takes the stage of a key in any status but ACTIVE from its status alone", () => {
      expect(
        [LiqEthKeyStatus.PENDING, LiqEthKeyStatus.SLASHED, LiqEthKeyStatus.WITHDRAWN, LiqEthKeyStatus.UNREGISTERED, LiqEthKeyStatus.INVALID].map(
          status => LiqEthValidators.stageOf(status, undefined, undefined, BlockTime)
        )
      ).toEqual([
        StakingValidatorStage.registered,
        StakingValidatorStage.slashed,
        StakingValidatorStage.withdrawn,
        StakingValidatorStage.unregistered,
        StakingValidatorStage.invalid
      ])
    })
  })

  it("orders by stage, then index, then queue place, then id", () => {
    const ids = build(
      [
        keyRead({ byte: "ff", status: LiqEthKeyStatus.ACTIVE, index: 2n, record: record() }),
        keyRead({ byte: "ee", status: LiqEthKeyStatus.ACTIVE, index: 1n, record: record() }),
        keyRead({ byte: "dd", status: LiqEthKeyStatus.SLASHED }),
        keyRead({ byte: "cc", status: LiqEthKeyStatus.PENDING }),
        keyRead({ byte: "bb", status: LiqEthKeyStatus.PENDING })
      ],
      { pendingKeyHashes: [digest("cc")] }
    ).map(validator => validator.id)
    expect(ids).toEqual([digest("cc"), digest("bb"), digest("ee"), digest("ff"), digest("dd")])
  })

  it("leaves out a digest the contract stores no key for, and a key it could not read", () => {
    const unreadable: LiqEthValidators.KeyRead = {
      ...keyRead({ byte: "bb", status: LiqEthKeyStatus.PENDING }),
      key: { kind: StateEntryKind.view, name: LiqEthValidators.KeyFunction, error: { name: "Panic", arguments: [] } }
    }
    expect(build([keyRead({ byte: "aa", status: LiqEthKeyStatus.PENDING, operator: ethers.ZeroAddress }), unreadable])).toEqual([])
    expect(LiqEthValidators.isStored({ operator: Operator })).toBe(true)
    expect(LiqEthValidators.isStored({ operator: ethers.ZeroAddress })).toBe(false)
    expect(LiqEthValidators.isStored([Operator])).toBe(false)
  })

  it("reads the pool's validator indexes from its view, and none from an entry without a list", () => {
    expect(LiqEthValidators.indexesOf({ kind: StateEntryKind.view, name: LiqEthValidators.IndexesView, value: [1_657_045n, 1_657_046, "x"] })).toEqual([
      1_657_045n,
      1_657_046n
    ])
    expect(LiqEthValidators.indexesOf({ kind: StateEntryKind.view, name: LiqEthValidators.IndexesView, error: { name: "Panic", arguments: [] } })).toEqual([])
    expect(LiqEthValidators.indexesOf(undefined)).toEqual([])
  })

  it("reads a recorded validator's members, and nothing from a value that is not a record", () => {
    expect(LiqEthValidators.recordOf(record({ withdrawn: true, exitEpoch: 9 }))).toEqual({
      activationEpoch: 100n,
      exitEpoch: 9n,
      withdrawableEpoch: BeaconTime.FarFutureEpoch,
      withdrawn: true,
      fullExitStakeGwei: 0n,
      exitRequestExpiresAt: 0n
    })
    expect(LiqEthValidators.recordOf("0x")).toBeUndefined()
  })
})
