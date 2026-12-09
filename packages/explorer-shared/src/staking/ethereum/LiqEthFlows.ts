import { ProtocolTiming } from "@wireio/cluster-tool"
import { ChainKind } from "@wireio/opp-typescript-models"
import { ethers } from "ethers"
import { range } from "lodash"

import { BeaconTime } from "../../clients/index.js"
import type { ChainInspectorEVM } from "../../inspectors/evm/index.js"
import type { AddressBook } from "../../interfaces/index.js"
import {
  DecodedValue,
  StakingExitKind,
  StakingTopUpState,
  StakingValidatorStage,
  StakingWithdrawalState,
  DecodedEvent,
  type StakingFlows,
  type StakingSource,
  type StakingValidator,
  StateEntry
} from "../../model/index.js"
import { unitUtils } from "../../utils/index.js"
import { LiqEthContract } from "./LiqEthContract.js"
import { LiqEthDiscovery } from "./LiqEthDiscovery.js"
import { LiqEthEvents } from "./LiqEthEvents.js"
import type { LiqEthReader } from "./LiqEthReader.js"

/**
 * Ethereum's funds in and out of a liqETH pool: StakingModule's reserve and
 * buffer, KeyBondManager's queue of keys, the validators still on their way to
 * the beacon chain or leaving it, top-ups and exit requests from their events,
 * ETH received back from the beacon chain, and WithdrawalQueue's unclaimed
 * requests. Reads every contract version the deployment runs (StakingModule
 * V3 counts top-ups with a cursor the yield oracle advances; V4 lets them land
 * for a fixed time).
 */
export namespace LiqEthFlows {
  /** StakingModule's ETH set aside for new validators. */
  export const DepositReserveView = "depositReserve"
  /** KeyBondManager's count of keys waiting for a deposit. */
  export const PendingKeysView = "pendingKeyQueueLength"
  /** StakingModule V3: how many queued top-ups the yield oracle has counted. */
  export const CountedTopUpsView = "topupsConsumed"
  /** StakingModule V4: how long a top-up lands before the yield oracle counts it, in seconds. */
  export const TopUpLandingView = "TOPUP_MIN_LANDING_SECONDS"
  /** WithdrawalVault V3: partial-exit ETH requested and not yet received. */
  export const PartialRequestedVaultView = "ethExitRequested"
  /** DepositManager V3: partial-exit ETH requested and not yet received. */
  export const PartialRequestedManagerView = "eth_exit_requested"
  /** WithdrawalQueue's count of unclaimed requests (an ERC-721 supply). */
  export const RequestCountView = "totalSupply"
  /** WithdrawalQueue's last request id. */
  export const LastRequestView = "nextId"
  /** WithdrawalQueue's ETH still needed to pay its requests. */
  export const NeededView = "ethNeeded"
  /** WithdrawalQueue's unclaimed request id at a position. */
  export const RequestAtFunction = "tokenByIndex"
  /** WithdrawalQueue's request by id: its ETH and when it is ready. */
  export const RequestFunction = "requests"
  /** A request's holder. */
  export const OwnerFunction = "ownerOf"
  /** StakingModule's event of a top-up. */
  export const TopUpEvent = "TopUpValidator"
  /** WithdrawalVault's event of an exit request (an amount of zero asks for a full exit). */
  export const ExitRequestedEvent = "ExitRequested"
  /** DepositManager's events of ETH received from the beacon chain, each holding the amount first (V3 full and partial; V4 one event). */
  export const ReceivedEvents = ["FullExitReceived", "PartialExitReceived", "ExitReceived"] as const
  /** The validator key in {@link TopUpEvent} and {@link ExitRequestedEvent}. */
  export const PubkeyMember = "pubkey"
  /** The ETH amount in {@link TopUpEvent} and {@link ExitRequestedEvent}. */
  export const AmountMember = "ethAmount"
  /** A request's ETH. */
  export const RequestAmountMember = "ethAmount"
  /** When a request is ready, in Unix seconds. */
  export const ReadyAtMember = "readyAt"
  /** One new validator's deposit. */
  export const DepositWei = ethers.parseEther("32")
  /** The stages of a deposited validator not yet active on the beacon chain. */
  export const InFlightStages: readonly StakingValidatorStage[] = [StakingValidatorStage.deposited]
  /** The stages of a validator leaving the beacon chain. */
  export const ExitingStages: readonly StakingValidatorStage[] = [StakingValidatorStage.exiting]

  /** An unclaimed withdrawal request as read. */
  export interface RequestRead {
    /** Its id. */
    id: bigint
    /** Who holds it. */
    owner: string
    /** The ETH it pays, in wei. */
    amount: bigint
    /** When it is ready, in Unix seconds. */
    readyAt: bigint
  }

  /** What the flows are built from. */
  export interface Inputs {
    /** StakingModule's reserve, in wei. */
    depositReserve: bigint
    /** StakingModule's balance, in wei. */
    stakingBalance: bigint
    /** Keys waiting in KeyBondManager's queue. */
    pendingKeys: number
    /** The pool's validators. */
    validators: StakingValidator[]
    /** StakingModule's {@link TopUpEvent}s, with times. */
    topUps: LiqEthEvents.Timed[]
    /** StakingModule V3: how many top-ups the yield oracle counted. */
    countedTopUps?: number
    /** StakingModule V4: how long a top-up lands, in seconds. */
    topUpLandingSeconds?: bigint
    /** WithdrawalVault's {@link ExitRequestedEvent}s, with times. */
    exitRequests: LiqEthEvents.Timed[]
    /** Partial-exit ETH requested and not yet received, in wei, when the deployment counts it. */
    partialRequested?: bigint
    /** DepositManager's {@link ReceivedEvents}. */
    received: DecodedEvent[]
    /** WithdrawalVault's balance, in wei. */
    vaultBalance: bigint
    /** WithdrawalQueue's unclaimed requests. */
    requests: RequestRead[]
    /** WithdrawalQueue's last request id. */
    lastRequestId: bigint
    /** WithdrawalQueue's ETH still needed, in wei. */
    needed: bigint
    /** WithdrawalQueue's balance, in wei. */
    queueBalance: bigint
    /** The time the contracts were read at. */
    blockTime: Date
    /** Labels request holders. */
    addressBook: AddressBook
  }

  /**
   * Read every input from the deployment at the reader's block.
   *
   * @param reader - Reads the deployment at its pinned block.
   * @param inspector - Reads balances and block times.
   * @param events - The deployment's events up to that block.
   * @param validators - The pool's validators.
   * @param blockTime - That block's time.
   * @param addressBook - Labels request holders.
   * @returns The inputs.
   */
  export async function read(
    reader: LiqEthReader,
    inspector: ChainInspectorEVM,
    events: LiqEthEvents.Located[],
    validators: StakingValidator[],
    blockTime: Date,
    addressBook: AddressBook
  ): Promise<Inputs> {
    const { provider } = inspector,
      { deployment, block, concurrency } = reader,
      address = (contract: LiqEthContract): string => (deployment.has(contract) ? deployment.assert(contract).registered.address : undefined),
      balance = async (contract: LiqEthContract): Promise<bigint> =>
        address(contract) == null ? 0n : provider.getBalance(address(contract), block),
      emitted = (contract: LiqEthContract, names: readonly string[]): LiqEthEvents.Located[] =>
        address(contract) == null ? [] : names.flatMap(name => LiqEthEvents.named(events, address(contract), name)),
      withTimes = await LiqEthEvents.withTimes(
        provider,
        [...emitted(LiqEthContract.StakingModule, [TopUpEvent]), ...emitted(LiqEthContract.WithdrawalVault, [ExitRequestedEvent])],
        concurrency
      ),
      partialRequested =
        StateEntry.bigintOf(await reader.call(LiqEthContract.WithdrawalVault, PartialRequestedVaultView)) ??
        StateEntry.bigintOf(await reader.call(LiqEthContract.DepositManager, PartialRequestedManagerView)),
      countedTopUps = StateEntry.bigintOf(await reader.call(LiqEthContract.StakingModule, CountedTopUpsView)),
      topUpLandingSeconds = StateEntry.bigintOf(await reader.call(LiqEthContract.StakingModule, TopUpLandingView))
    return {
      depositReserve: StateEntry.bigintOf(await reader.call(LiqEthContract.StakingModule, DepositReserveView)) ?? 0n,
      stakingBalance: await balance(LiqEthContract.StakingModule),
      pendingKeys: Number(StateEntry.bigintOf(await reader.call(LiqEthContract.KeyBondManager, PendingKeysView)) ?? 0n),
      validators,
      topUps: withTimes.filter(event => event.name === TopUpEvent),
      ...(countedTopUps != null && { countedTopUps: Number(countedTopUps) }),
      ...(topUpLandingSeconds != null && { topUpLandingSeconds }),
      exitRequests: withTimes.filter(event => event.name === ExitRequestedEvent),
      ...(partialRequested != null && { partialRequested }),
      received: emitted(LiqEthContract.DepositManager, ReceivedEvents),
      vaultBalance: await balance(LiqEthContract.WithdrawalVault),
      requests: await readRequests(reader),
      lastRequestId: StateEntry.bigintOf(await reader.call(LiqEthContract.WithdrawalQueue, LastRequestView)) ?? 0n,
      needed: StateEntry.bigintOf(await reader.call(LiqEthContract.WithdrawalQueue, NeededView)) ?? 0n,
      queueBalance: await balance(LiqEthContract.WithdrawalQueue),
      blockTime,
      addressBook
    }
  }

  /**
   * WithdrawalQueue's unclaimed requests: the id at each position of its
   * supply, then each id's request and holder.
   *
   * @param reader - Reads the deployment at its pinned block.
   * @returns The requests, by id; none when the deployment has no queue.
   */
  export async function readRequests(reader: LiqEthReader): Promise<RequestRead[]> {
    const count = Number(StateEntry.bigintOf(await reader.call(LiqEthContract.WithdrawalQueue, RequestCountView)) ?? 0n),
      ids = (
        await reader.callEach(
          LiqEthContract.WithdrawalQueue,
          RequestAtFunction,
          range(count).map(position => [BigInt(position)])
        )
      ).map(StateEntry.bigintOf),
      perId = ids.map(id => [id]),
      requests = await reader.callEach(LiqEthContract.WithdrawalQueue, RequestFunction, perId),
      owners = await reader.callEach(LiqEthContract.WithdrawalQueue, OwnerFunction, perId)
    return ids
      .map((id, position) => ({
        id,
        owner: String(owners[position]?.value ?? ""),
        amount: DecodedValue.toBigInt(LiqEthDiscovery.member(requests[position]?.value, RequestAmountMember)) ?? 0n,
        readyAt: DecodedValue.toBigInt(LiqEthDiscovery.member(requests[position]?.value, ReadyAtMember)) ?? 0n
      }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  }

  /**
   * The flows.
   *
   * @param inputs - What was read.
   * @returns Funds coming in and going out.
   */
  export function build(inputs: Inputs): Omit<StakingFlows, keyof StakingSource> {
    const byPubkey = new Map(inputs.validators.map(validator => [validator.pubkey.toLowerCase(), validator])),
      reference = (pubkey: string): StakingFlows.ValidatorReference => {
        const index = byPubkey.get(pubkey.toLowerCase())?.index
        return { pubkey, ...(index != null && { index }) }
      },
      inFlight = inputs.validators.filter(validator => InFlightStages.includes(validator.stage)),
      fundableByReserve = Number(inputs.depositReserve / DepositWei)
    return {
      incoming: {
        depositReserve: unitUtils.ether(inputs.depositReserve),
        stakeBuffer: unitUtils.ether(inputs.stakingBalance > inputs.depositReserve ? inputs.stakingBalance - inputs.depositReserve : 0n),
        depositAmount: unitUtils.ether(DepositWei),
        pendingKeys: inputs.pendingKeys,
        fundableKeys: Math.min(fundableByReserve, inputs.pendingKeys),
        inFlight,
        inFlightAmount: unitUtils.ether(DepositWei * BigInt(inFlight.length))
      },
      outgoing: {
        topUps: inputs.topUps.map((event, position) => ({
          validator: reference(String(DecodedEvent.argument(event, PubkeyMember))),
          amount: unitUtils.ether(DecodedValue.toBigInt(DecodedEvent.argument(event, AmountMember)) ?? 0n),
          time: event.time,
          transaction: event.transactionHash,
          state: topUpState(event.time, position, inputs.countedTopUps, inputs.topUpLandingSeconds, inputs.blockTime)
        })),
        exitRequests: inputs.exitRequests.map(event => exitRequestOf(event, reference(String(DecodedEvent.argument(event, PubkeyMember))))),
        ...(inputs.partialRequested != null && { partialRequested: unitUtils.ether(inputs.partialRequested) }),
        exiting: inputs.validators.filter(validator => ExitingStages.includes(validator.stage)),
        received: unitUtils.ether(
          inputs.received.reduce((sum, event) => sum + (DecodedValue.toBigInt(event.arguments[0]?.value) ?? 0n), 0n)
        ),
        unswept: unitUtils.ether(inputs.vaultBalance),
        withdrawals: withdrawalsOf(inputs)
      }
    }
  }

  /**
   * A top-up's state: on StakingModule V3 counted while its position is under
   * the oracle's cursor, on V4 landed once its landing time has passed.
   *
   * @param time - When it was sent.
   * @param position - Its position among the pool's top-ups.
   * @param countedTopUps - V3: how many top-ups the oracle counted.
   * @param topUpLandingSeconds - V4: how long a top-up lands.
   * @param blockTime - The time the contracts were read at.
   * @returns The state.
   */
  export function topUpState(
    time: Date,
    position: number,
    countedTopUps: Inputs["countedTopUps"],
    topUpLandingSeconds: Inputs["topUpLandingSeconds"],
    blockTime: Inputs["blockTime"]
  ): StakingTopUpState {
    if (countedTopUps != null) return position < countedTopUps ? StakingTopUpState.counted : StakingTopUpState.queued
    return time.getTime() + Number(topUpLandingSeconds ?? 0n) * ProtocolTiming.MsPerSecond <= blockTime.getTime()
      ? StakingTopUpState.landed
      : StakingTopUpState.landing
  }

  /**
   * The withdrawal queue: each unclaimed request ready or not, and paid in id
   * order from the ETH the queue holds (the contract pays any ready request it
   * holds enough for, so this order is the one a first-come claim would take).
   *
   * @param inputs - The requests, the queue's balance and need, and the read time.
   * @returns The queue.
   */
  export function withdrawalsOf(inputs: Inputs): StakingFlows.Withdrawals {
    let left = inputs.queueBalance
    const requests = inputs.requests.map(request => {
      const readyAt = BeaconTime.toDate(request.readyAt),
        funded = request.amount <= left
      if (funded) left -= request.amount
      return {
        id: request.id,
        owner: inputs.addressBook.reference(ChainKind.EVM, request.owner),
        amount: unitUtils.ether(request.amount),
        readyAt,
        state:
          readyAt.getTime() > inputs.blockTime.getTime()
            ? StakingWithdrawalState.waiting
            : funded
              ? StakingWithdrawalState.claimable
              : StakingWithdrawalState.awaitingFunds
      }
    })
    return {
      requests,
      claimed: Number(inputs.lastRequestId) - requests.length,
      covered: unitUtils.ether(inputs.queueBalance),
      needed: unitUtils.ether(inputs.needed)
    }
  }

  /** An exit request from its event: an amount of zero asks for the whole balance. */
  function exitRequestOf(event: LiqEthEvents.Timed, validator: StakingFlows.ValidatorReference): StakingFlows.ExitRequest {
    const amount = DecodedValue.toBigInt(DecodedEvent.argument(event, AmountMember)) ?? 0n
    return {
      validator,
      kind: amount === 0n ? StakingExitKind.full : StakingExitKind.partial,
      ...(amount > 0n && { amount: unitUtils.ether(amount) }),
      time: event.time,
      transaction: event.transactionHash
    }
  }


}
