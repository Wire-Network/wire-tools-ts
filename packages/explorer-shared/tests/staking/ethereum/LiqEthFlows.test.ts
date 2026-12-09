import {
  AddressBook,
  LiqEthContract,
  LiqEthFlows,
  LiqEthReader,
  StakingExitKind,
  StakingTopUpState,
  StakingValidatorStage,
  StakingWithdrawalState,
  type DecodedValue,
  type LiqEthEvents,
  type StakingValidator
} from "@wireio/explorer-shared"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ethers } from "ethers"

import { contractAddress, createDeployment, createEvent, createFakeInspector, type FakeAnswer } from "./stakingFixtures.js"

const Ether = 10n ** 18n,
  ReadAt = new Date("2026-12-08T16:00:00Z"),
  Holder = ethers.getAddress("0x8950f8c02fc146068f05c795b6bc313a90290800"),
  KnownKey = `0x${"ab".repeat(48)}`,
  UnknownKey = `0x${"cd".repeat(48)}`,
  ReadBlock = 4_174_620

/** A validator of the pool in `stage`. */
function validator(stage: StakingValidatorStage, index?: bigint, pubkey = KnownKey): StakingValidator {
  return {
    chain: ChainKind.EVM,
    stage,
    id: "0x01",
    pubkey,
    operator: { address: Holder },
    indexRecorded: index != null,
    ...(index != null && { index })
  }
}

/** A located, timed event. */
function timed(name: string, args: Array<[string, string, DecodedValue]>, time: Date, transactionHash = `0x${"11".repeat(32)}`): LiqEthEvents.Timed {
  return { ...createEvent(name, args), block: 1, transactionHash, logIndex: 0, time }
}

/** Inputs with nothing moving, `overrides` applied. */
function inputs(overrides: Partial<LiqEthFlows.Inputs> = {}): LiqEthFlows.Inputs {
  return {
    depositReserve: 0n,
    stakingBalance: 0n,
    pendingKeys: 0,
    validators: [],
    topUps: [],
    exitRequests: [],
    received: [],
    vaultBalance: 0n,
    requests: [],
    lastRequestId: 0n,
    needed: 0n,
    queueBalance: 0n,
    blockTime: ReadAt,
    addressBook: new AddressBook().set(ChainKind.EVM, Holder, "deployer"),
    ...overrides
  }
}

describe("LiqEthFlows", () => {
  describe("build", () => {
    it("counts the keys the reserve can deposit, the buffer beyond it, and the deposits on their way", () => {
      const { incoming } = LiqEthFlows.build(
        inputs({
          depositReserve: 70n * Ether,
          stakingBalance: 75n * Ether,
          pendingKeys: 3,
          validators: [
            validator(StakingValidatorStage.deposited),
            validator(StakingValidatorStage.deposited),
            validator(StakingValidatorStage.active, 7n)
          ]
        })
      )
      expect(incoming.depositReserve.value).toBe(70n * Ether)
      expect(incoming.stakeBuffer.value).toBe(5n * Ether)
      expect(incoming.fundableKeys).toBe(2)
      expect(incoming.pendingKeys).toBe(3)
      expect(incoming.depositAmount.value).toBe(32n * Ether)
      expect(incoming.inFlight.map(entry => entry.stage)).toEqual([StakingValidatorStage.deposited, StakingValidatorStage.deposited])
      expect(incoming.inFlightAmount.value).toBe(64n * Ether)
    })

    it("limits the fundable keys to those waiting, and shows no buffer when the balance is below the reserve", () => {
      const { incoming } = LiqEthFlows.build(inputs({ depositReserve: 96n * Ether, stakingBalance: 90n * Ether, pendingKeys: 1 }))
      expect(incoming.fundableKeys).toBe(1)
      expect(incoming.stakeBuffer.value).toBe(0n)
    })

    it("names each top-up's and exit request's validator by index when the pool knows its key", () => {
      const sentAt = new Date("2026-12-08T15:00:00Z"),
        { outgoing } = LiqEthFlows.build(
          inputs({
            validators: [validator(StakingValidatorStage.active, 1_657_045n), validator(StakingValidatorStage.exiting, 1_607_642n, UnknownKey.replace("cd", "ef"))],
            topUps: [
              timed(LiqEthFlows.TopUpEvent, [["pubkey", "bytes", KnownKey.toUpperCase().replace("0X", "0x")], ["ethAmount", "uint256", Ether]], sentAt),
              timed(LiqEthFlows.TopUpEvent, [["pubkey", "bytes", UnknownKey], ["ethAmount", "uint256", 2n * Ether]], sentAt)
            ],
            topUpLandingSeconds: 384n,
            exitRequests: [
              timed(LiqEthFlows.ExitRequestedEvent, [["pubkey", "bytes", KnownKey], ["ethAmount", "uint256", 0n]], sentAt),
              timed(LiqEthFlows.ExitRequestedEvent, [["pubkey", "bytes", UnknownKey], ["ethAmount", "uint256", Ether / 2n]], sentAt)
            ]
          })
        )
      expect(outgoing.topUps.map(topUp => [topUp.validator.index, topUp.amount.value, topUp.state])).toEqual([
        [1_657_045n, Ether, StakingTopUpState.landed],
        [undefined, 2n * Ether, StakingTopUpState.landed]
      ])
      expect(outgoing.exitRequests.map(request => [request.validator.index, request.kind, request.amount?.value])).toEqual([
        [1_657_045n, StakingExitKind.full, undefined],
        [undefined, StakingExitKind.partial, Ether / 2n]
      ])
      expect(outgoing.exiting.map(entry => entry.index)).toEqual([1_607_642n])
    })

    it("sums the ETH received back, and keeps the partial-exit ETH outstanding only when the deployment counts it", () => {
      const received = [
          createEvent("FullExitReceived", [["ethAmount", "uint256", 32n * Ether]]),
          createEvent("PartialExitReceived", [["partialAmount", "uint256", Ether]])
        ],
        counted = LiqEthFlows.build(inputs({ received, vaultBalance: 3n, partialRequested: 5n })),
        uncounted = LiqEthFlows.build(inputs({ received: [] }))
      expect(counted.outgoing.received.value).toBe(33n * Ether)
      expect(counted.outgoing.unswept.value).toBe(3n)
      expect(counted.outgoing.partialRequested?.value).toBe(5n)
      expect(uncounted.outgoing.received.value).toBe(0n)
      expect(uncounted.outgoing).not.toHaveProperty("partialRequested")
    })
  })

  describe("topUpState", () => {
    const sentAt = new Date("2026-12-08T15:59:00Z")

    it("on StakingModule V3 counts a top-up whose position is under the oracle's cursor", () => {
      expect(LiqEthFlows.topUpState(sentAt, 0, 1, undefined, ReadAt)).toBe(StakingTopUpState.counted)
      expect(LiqEthFlows.topUpState(sentAt, 1, 1, undefined, ReadAt)).toBe(StakingTopUpState.queued)
    })

    it("on StakingModule V4 lands a top-up once its landing time has passed", () => {
      expect(LiqEthFlows.topUpState(sentAt, 0, undefined, 384n, ReadAt)).toBe(StakingTopUpState.landing)
      expect(LiqEthFlows.topUpState(sentAt, 0, undefined, 60n, ReadAt)).toBe(StakingTopUpState.landed)
      expect(LiqEthFlows.topUpState(sentAt, 0, undefined, undefined, ReadAt)).toBe(StakingTopUpState.landed)
    })
  })

  describe("withdrawalsOf", () => {
    it("pays ready requests in id order from the queue's balance, and leaves later ones waiting", () => {
      const past = BigInt(Math.floor(ReadAt.getTime() / 1_000) - 60),
        future = past + 3_600n,
        withdrawals = LiqEthFlows.withdrawalsOf(
          inputs({
            requests: [
              { id: 2n, owner: Holder, amount: Ether, readyAt: past },
              { id: 3n, owner: Holder, amount: Ether, readyAt: past },
              { id: 5n, owner: Holder, amount: Ether / 5n, readyAt: future }
            ],
            lastRequestId: 5n,
            queueBalance: (3n * Ether) / 2n,
            needed: Ether / 2n
          })
        )
      expect(withdrawals.requests.map(request => [request.id, request.state])).toEqual([
        [2n, StakingWithdrawalState.claimable],
        [3n, StakingWithdrawalState.awaitingFunds],
        [5n, StakingWithdrawalState.waiting]
      ])
      expect(withdrawals.requests[0].owner).toEqual({ address: Holder, label: "deployer" })
      expect(withdrawals.claimed).toBe(2)
      expect(withdrawals.covered.value).toBe((3n * Ether) / 2n)
      expect(withdrawals.needed.value).toBe(Ether / 2n)
    })
  })

  describe("read", () => {
    /** A deployment on the current versions (StakingModule V4, WithdrawalVault V3) or the live ones (V3, V2). */
    function setUp(current: boolean, answer: (contract: LiqEthContract, name: string, callArguments: DecodedValue[]) => FakeAnswer) {
      const fixture = createDeployment(
          {
            [LiqEthContract.StakingModule]: [
              "function depositReserve() view returns (uint256)",
              current ? "function TOPUP_MIN_LANDING_SECONDS() view returns (uint64)" : "function topupsConsumed() view returns (uint64)",
              "event TopUpValidator(bytes pubkey, uint256 ethAmount)"
            ],
            [LiqEthContract.KeyBondManager]: ["function pendingKeyQueueLength() view returns (uint256)"],
            [LiqEthContract.WithdrawalVault]: [
              ...(current ? ["function ethExitRequested() view returns (uint256)"] : []),
              "event ExitRequested(bytes pubkey, uint256 ethAmount)"
            ],
            [LiqEthContract.DepositManager]: [
              ...(current ? [] : ["function eth_exit_requested() view returns (uint256)"]),
              "event FullExitReceived(uint256 ethAmount)"
            ],
            [LiqEthContract.WithdrawalQueue]: [
              "function totalSupply() view returns (uint256)",
              "function nextId() view returns (uint256)",
              "function ethNeeded() view returns (uint256)",
              "function tokenByIndex(uint256) view returns (uint256)",
              "function requests(uint256) view returns (uint256 ethAmount, uint256 readyAt)",
              "function ownerOf(uint256) view returns (address)"
            ]
          },
          current ? 4 : 3
        ),
        { inspector, calls } = createFakeInspector(answer),
        balances = new Map([
          [contractAddress(LiqEthContract.StakingModule), 40n * Ether],
          [contractAddress(LiqEthContract.WithdrawalVault), 7n],
          [contractAddress(LiqEthContract.WithdrawalQueue), Ether]
        ]),
        getBalance = jest.fn(async (address: string, block: number) => {
          expect(block).toBe(ReadBlock)
          return balances.get(address) ?? 0n
        }),
        getBlock = jest.fn(async (block: number) => ({ timestamp: 1_796_000_000 + block }))
      Object.assign(inspector, { provider: { getBalance, getBlock } })
      return { reader: new LiqEthReader(inspector, fixture.deployment, ReadBlock, 2), inspector, calls, getBlock }
    }

    /** An event emitted by `contract` in `block`. */
    function located(contract: LiqEthContract, name: string, args: Array<[string, string, DecodedValue]>, block: number): LiqEthEvents.Located {
      return { ...createEvent(name, args, contractAddress(contract)), block, transactionHash: `0x${String(block).padStart(64, "0")}`, logIndex: 0 }
    }

    it("reads the current versions' views, the queue's requests and the contracts' own events with their times", async () => {
      const { reader, inspector, getBlock } = setUp(true, (contract, name, callArguments) => {
          const answers: Record<string, FakeAnswer> = {
            [`${LiqEthContract.StakingModule}.depositReserve`]: 32n * Ether,
            [`${LiqEthContract.StakingModule}.TOPUP_MIN_LANDING_SECONDS`]: 384n,
            [`${LiqEthContract.KeyBondManager}.pendingKeyQueueLength`]: 1n,
            [`${LiqEthContract.WithdrawalVault}.ethExitRequested`]: 9n,
            [`${LiqEthContract.WithdrawalQueue}.totalSupply`]: 2n,
            [`${LiqEthContract.WithdrawalQueue}.nextId`]: 4n,
            [`${LiqEthContract.WithdrawalQueue}.ethNeeded`]: 0n,
            [`${LiqEthContract.WithdrawalQueue}.tokenByIndex`]: callArguments[0] === 0n ? 4n : 2n,
            [`${LiqEthContract.WithdrawalQueue}.requests`]: { ethAmount: Ether * BigInt((callArguments[0] as bigint) ?? 0n), readyAt: 1_796_000_000n },
            [`${LiqEthContract.WithdrawalQueue}.ownerOf`]: Holder
          }
          return answers[`${contract}.${name}`]
        }),
        events = [
          located(LiqEthContract.StakingModule, LiqEthFlows.TopUpEvent, [["pubkey", "bytes", KnownKey], ["ethAmount", "uint256", Ether]], 10),
          located(LiqEthContract.WithdrawalVault, LiqEthFlows.TopUpEvent, [["pubkey", "bytes", KnownKey], ["ethAmount", "uint256", Ether]], 11),
          located(LiqEthContract.WithdrawalVault, LiqEthFlows.ExitRequestedEvent, [["pubkey", "bytes", KnownKey], ["ethAmount", "uint256", 0n]], 10),
          located(LiqEthContract.DepositManager, "FullExitReceived", [["ethAmount", "uint256", 32n * Ether]], 12)
        ],
        read = await LiqEthFlows.read(reader, inspector, events, [], ReadAt, new AddressBook())
      expect(read).toMatchObject({
        depositReserve: 32n * Ether,
        stakingBalance: 40n * Ether,
        pendingKeys: 1,
        topUpLandingSeconds: 384n,
        partialRequested: 9n,
        vaultBalance: 7n,
        lastRequestId: 4n,
        needed: 0n,
        queueBalance: Ether
      })
      expect(read).not.toHaveProperty("countedTopUps")
      expect(read.requests.map(request => [request.id, request.amount, request.owner])).toEqual([
        [2n, 2n * Ether, Holder],
        [4n, 4n * Ether, Holder]
      ])
      expect(read.topUps.map(event => [event.block, event.time.getTime()])).toEqual([[10, (1_796_000_000 + 10) * 1_000]])
      expect(read.exitRequests.map(event => event.block)).toEqual([10])
      expect(read.received.map(event => event.name)).toEqual(["FullExitReceived"])
      expect(getBlock).toHaveBeenCalledTimes(1)
    })

    it("reads the live versions' top-up cursor and the manager's outstanding partial-exit ETH", async () => {
      const { reader, inspector, calls } = setUp(false, (contract, name) =>
          ({
            [`${LiqEthContract.StakingModule}.topupsConsumed`]: 3n,
            [`${LiqEthContract.DepositManager}.eth_exit_requested`]: 6n
          })[`${contract}.${name}`]
        ),
        read = await LiqEthFlows.read(reader, inspector, [], [], ReadAt, new AddressBook())
      expect(read.countedTopUps).toBe(3)
      expect(read.partialRequested).toBe(6n)
      expect(read).not.toHaveProperty("topUpLandingSeconds")
      expect(read.depositReserve).toBe(0n)
      expect(read.requests).toEqual([])
      expect(calls.map(([contract, name]) => `${contract}.${name}`)).not.toContain(`${LiqEthContract.WithdrawalVault}.ethExitRequested`)
    })
  })
})
