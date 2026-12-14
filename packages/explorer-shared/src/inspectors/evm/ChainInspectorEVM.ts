import Assert from "node:assert"
import { setTimeout as delay } from "node:timers/promises"

import { Either } from "@3fv/prelude-ts"
import { ChainKind } from "@wireio/opp-typescript-models"
import { getLogger, getValue, NestedError } from "@wireio/shared"
import { ethers } from "ethers"
import { last, range, takeWhile } from "lodash"
import { match, P } from "ts-pattern"

import { EthereumProvider } from "../../clients/index.js"
import {
  AddressBook,
  type ContractInterfaceEVM,
  type InterfaceResolver
} from "../../interfaces/index.js"
import {
  CallKind,
  DecodedEvent,
  DecodedValue,
  StateEntryKind,
  TransactionStatus,
  type ContractReference,
  type ContractState,
  type DecodedArgument,
  type DecodedCall,
  type DecodedError,
  type DecodedTransaction,
  type DecodedValueRecord,
  type NativeAmount,
  type StateEntry
} from "../../model/index.js"
import { TimeWindow } from "../../time/index.js"
import { DefaultConcurrency, mapConcurrent, mapConcurrentIterable, UnlimitedConcurrency } from "../../utils/index.js"
import {
  ChainInspector,
  type ActivityOptions,
  type StateOptions
} from "../ChainInspector.js"

const log = getLogger(__filename)

/**
 * The Ethereum backend of {@link ChainInspector}: decodes with ethers v6
 * `Interface`s, traces each transaction's call tree with the `callTracer` of
 * `debug_traceTransaction` (anvil, geth) so internal calls, the events each call
 * emitted and the call that reverted are all visible, and falls back to the
 * receipt alone on a node without the debug API.
 */
export class ChainInspectorEVM implements ChainInspector {
  /** The chain. */
  readonly chain = ChainKind.EVM
  /** The interfaces and labels decoding uses. */
  readonly interfaces: InterfaceResolver
  /** The node's provider, shared by every read (closed by {@link close}). */
  readonly provider: ethers.JsonRpcProvider
  private traceUnsupported = false
  private blockReceiptsUnsupported = false

  /**
   * @param context - The anvil / geth RPC endpoint and the interfaces. Its
   *   address book learns the precompiles' labels (`precompile:modexp`), unless
   *   it already names those addresses.
   */
  constructor(context: ChainInspector.Context) {
    this.interfaces = context.interfaces
    this.provider = new EthereumProvider(context.endpoint)
    Object.entries(ChainInspectorEVM.Precompiles).forEach(([address, name]) =>
      this.interfaces.addressBook.setDefault(ChainKind.EVM, address, ChainInspectorEVM.precompileLabel(name))
    )
  }

  /** @inheritDoc */
  close(): void {
    this.provider.destroy()
  }

  /** @inheritDoc */
  async state(target: string, options: StateOptions = {}): Promise<ContractState> {
    const contractInterface = this.interfaces.forAddress(ChainKind.EVM, target)
    Assert.ok(
      contractInterface != null,
      `ChainInspectorEVM: no ABI for ${target} — give one with --abi`
    )
    const { block = await this.provider.getBlockNumber(), concurrency = UnlimitedConcurrency } = options,
      fragments =
        options.call != null
          ? [ChainInspectorEVM.assertFunction(contractInterface, options.call)]
          : ChainInspectorEVM.viewFunctions(contractInterface),
      callArguments =
        options.call != null
          ? ChainInspectorEVM.parseCallArguments(
              fragments[0],
              ChainInspectorEVM.parseCall(options.call).arguments
            )
          : [],
      entries = await mapConcurrent(fragments, concurrency, fragment =>
        this.readView(contractInterface, target, fragment, callArguments, block)
      )
    return this.interfaces.addressBook.labelState({
      chain: ChainKind.EVM,
      target: this.reference(target),
      block,
      entries
    })
  }

  /**
   * One view function's result, with typed arguments, at a block: the entry
   * {@link state} reads for `--call`, without spelling the call as text.
   *
   * @param target - The contract address (its interface must be bound).
   * @param name - The function's name.
   * @param callArguments - The arguments, as ethers encodes them (numbers as bigints or decimal strings).
   * @param block - The block to read at.
   * @returns The entry: the value, or the decoded revert.
   * @throws When no interface is bound to the address, it has no function of that name taking that many arguments,
   *   or the node did not answer (never shown as a revert).
   */
  async readFunction(target: string, name: string, callArguments: unknown[], block: number): Promise<StateEntry> {
    const contractInterface = this.interfaces.forAddress(ChainKind.EVM, target)
    Assert.ok(contractInterface != null, `ChainInspectorEVM: no ABI for ${target}`)
    const fragment = ChainInspectorEVM.assertFunctionArity(contractInterface, name, callArguments.length),
      entry = await this.readView(contractInterface, target, fragment, callArguments, block)
    return this.interfaces.addressBook.labelState({
      chain: ChainKind.EVM,
      target: this.reference(target),
      block,
      entries: [entry]
    }).entries[0]
  }

  /**
   * @inheritDoc
   *
   * The blocks are read `concurrency` at a time, each one mined inside the
   * window with its receipts in one `eth_getBlockReceipts` request (one request
   * per transaction on a node without it), and the transactions of those blocks
   * checked and traced `concurrency` at a time. They are yielded in the chain's
   * order, each as soon as it and every earlier one are ready, so a slow trace
   * holds back only the transactions after it ({@link mapConcurrentIterable}).
   * A failure is met in that order too, whatever the concurrency: a block or
   * receipts read that fails ends the scan only after the transactions of every
   * block before it are yielded. A block read ahead past the first block mined
   * after the window is not needed, so its failure does not fail the scan
   * ({@link blocksThroughWindow}).
   */
  async *activity(
    window: TimeWindow,
    options: ActivityOptions = {}
  ): AsyncIterable<DecodedTransaction> {
    const {
        targets = [],
        pollIntervalMs = ChainInspector.DefaultPollIntervalMs,
        arrivalGraceMs = ChainInspectorEVM.ArrivalGraceMs,
        concurrency = DefaultConcurrency,
        signal
      } = options,
      targetKeys = new Set(targets.map(target => target.toLowerCase()))
    let next = await this.firstBlockAtOrAfter(window.from)
    while (!signal?.aborted) {
      const closed = TimeWindow.hasClosed(window, arrivalGraceMs),
        head = await this.provider.getBlockNumber()
      while (next <= head) {
        const numbers = range(next, Math.min(head, next + concurrency - 1) + 1),
          outcomes = await mapConcurrent(numbers, concurrency, number =>
            this.scanBlock(number, window).then(
              scanned => Either.right<unknown, ChainInspectorEVM.ScannedBlock>(scanned),
              error => Either.left<unknown, ChainInspectorEVM.ScannedBlock>(error)
            )
          ),
          round = ChainInspectorEVM.blocksThroughWindow(numbers, outcomes, window),
          scanned = takeWhile(round, outcome => outcome.isRight()).map(outcome => outcome.getOrThrow()),
          found = mapConcurrentIterable(
            scanned.flatMap(({ transactions }) => transactions),
            concurrency,
            async transaction => this.matching(await this.withReceipt(transaction), targetKeys, options)
          )
        for await (const transaction of found) if (transaction != null) yield this.decode(transaction)
        // The round ends at its first failure, so only its last read can be one.
        last(round).ifLeft(error => {
          throw error
        })
        if (ChainInspectorEVM.blockTime(last(scanned).block.timestamp) > window.to) return
        next += scanned.length
      }
      if (closed) return
      await delay(pollIntervalMs, undefined, { signal }).catch(error => {
        log.debug(`[explorer] Ethereum follow wait ended: ${error}`)
      })
    }
  }

  /** @inheritDoc */
  async transaction(id: string): Promise<DecodedTransaction> {
    return this.decode(await this.withTrace(await this.fetch(id)))
  }

  /**
   * The call a transaction makes, decoded from its input alone: no receipt,
   * block or trace is read, so it costs one request.
   *
   * @param id - The transaction hash.
   * @returns The called function and its arguments (the raw selector and data when no interface knows it).
   * @throws When the node has no such transaction.
   */
  async transactionCall(id: string): Promise<ChainInspectorEVM.DecodedInputCall> {
    return (await this.sentCall(id)).call
  }

  /**
   * Who sent a transaction and the call it makes, decoded from its input
   * alone, like {@link transactionCall}: one request.
   *
   * @param id - The transaction hash.
   * @returns The sender (checksummed) and the decoded call.
   * @throws When the node has no such transaction.
   */
  async sentCall(id: string): Promise<ChainInspectorEVM.SentCall> {
    const transaction = await this.provider.getTransaction(id)
    Assert.ok(transaction != null, `ChainInspectorEVM: no transaction ${id}`)
    return { sender: ethers.getAddress(transaction.from), call: this.decodeInput(transaction.to, transaction.data).call }
  }

  /**
   * The transaction, its receipt and its block: one request at a time, so a
   * caller that limits the transactions it reads at once limits its requests.
   */
  private async fetch(hash: string): Promise<ChainInspectorEVM.FetchedTransaction> {
    const transaction = await this.provider.getTransaction(hash)
    Assert.ok(transaction != null, `ChainInspectorEVM: no transaction ${hash}`)
    const receipt = await this.provider.getTransactionReceipt(hash)
    Assert.ok(receipt != null, `ChainInspectorEVM: transaction ${hash} is not mined`)
    return { transaction, receipt, block: await EthereumProvider.awaitBlock(this.provider, receipt.blockNumber) }
  }

  /** `fetched` with its call trace, traced now when it has none yet. */
  private async withTrace(
    fetched: ChainInspectorEVM.FetchedTransaction
  ): Promise<ChainInspectorEVM.FetchedTransaction> {
    return fetched.frame != null || this.traceUnsupported
      ? fetched
      : { ...fetched, frame: await this.traceCalls(fetched.transaction.hash) }
  }

  /**
   * The `callTracer` call tree of a transaction; nothing when the node did not
   * trace it. A node without the debug API is not asked again; any other
   * failure is this transaction's alone.
   */
  private async traceCalls(hash: string): Promise<ChainInspectorEVM.CallFrame> {
    return this.provider
      .send(ChainInspectorEVM.TraceMethod, [hash, ChainInspectorEVM.CallTracerOptions])
      .then(frame => frame as ChainInspectorEVM.CallFrame)
      .catch(error => {
        const reason = ChainInspectorEVM.failureMessage(error),
          message = `[explorer] ${ChainInspectorEVM.TraceMethod} unavailable (${reason}); decoding from receipts only`
        if (!EthereumProvider.isUnsupportedMethod(error)) {
          log.warn(`[explorer] transaction ${hash} was not traced (${reason}); decoding it from its receipt only`)
          return undefined
        }
        if (this.traceUnsupported) log.debug(message)
        else log.warn(message)
        this.traceUnsupported = true
        return undefined
      })
  }

  /**
   * A block with its transactions, and, when it was mined inside the window,
   * their receipts ({@link readTransactions}); a block outside it needs none.
   */
  private async scanBlock(number: number, window: TimeWindow): Promise<ChainInspectorEVM.ScannedBlock> {
    const block = await EthereumProvider.awaitBlock(this.provider, number, true)
    return {
      block,
      transactions: TimeWindow.contains(window, ChainInspectorEVM.blockTime(block.timestamp)) ? await this.readTransactions(block) : []
    }
  }

  /**
   * Every transaction of the block, in its order, with its receipt when the
   * block's answer has it: the block's receipts are read in one request, and a
   * transaction takes only a receipt of its own block, so a transaction two
   * answers place in two blocks (they straddle a reorg) never takes one block's
   * receipt in the other. A receipt that answer lacks (all of them, on a node
   * without the method) is left for {@link withReceipt} to read alone.
   */
  private async readTransactions(block: ethers.Block): Promise<ChainInspectorEVM.FetchedTransaction[]> {
    if (block.prefetchedTransactions.length === 0) return []
    const receipts = new Map((await this.readBlockReceipts(block)).map(receipt => [receipt.hash, receipt]))
    return block.prefetchedTransactions.map(transaction => ({ transaction, block, receipt: receipts.get(transaction.hash) }))
  }

  /**
   * `fetched` with its receipt, read alone now when it has none yet: a receipt
   * of the block that lists it ({@link EthereumProvider.awaitBlockReceipt}).
   */
  private async withReceipt(
    fetched: ChainInspectorEVM.FetchedTransaction
  ): Promise<ChainInspectorEVM.FetchedTransaction> {
    return fetched.receipt != null
      ? fetched
      : { ...fetched, receipt: await EthereumProvider.awaitBlockReceipt(this.provider, fetched.transaction.hash, fetched.block) }
  }

  /**
   * A block's receipts in one request; none from a node without the method
   * (each receipt is then read alone), which is not asked again.
   */
  private async readBlockReceipts(block: ethers.Block): Promise<ethers.TransactionReceipt[]> {
    if (this.blockReceiptsUnsupported) return []
    return EthereumProvider.awaitBlockReceipts(this.provider, block).catch((error: unknown) => {
      if (!EthereumProvider.isUnsupportedMethod(error)) throw error
      const message =
        `[explorer] ${EthereumProvider.BlockReceiptsMethod} unavailable (${ChainInspectorEVM.failureMessage(error)}); ` +
        `reading each transaction's receipt`
      if (this.blockReceiptsUnsupported) log.debug(message)
      else log.warn(message)
      this.blockReceiptsUnsupported = true
      return []
    })
  }

  /** A transaction, traced, when it touches any of the target addresses (any, when none); nothing otherwise. */
  private async matching(
    fetched: ChainInspectorEVM.FetchedTransaction,
    targetKeys: ReadonlySet<string>,
    options: ActivityOptions
  ): Promise<ChainInspectorEVM.FetchedTransaction> {
    const touching = await this.touching(fetched, targetKeys, options)
    return touching == null ? undefined : this.withTrace(touching)
  }

  /** A transaction when it touches any of the target addresses (any, when none), with its trace if it took one to tell. */
  private async touching(
    fetched: ChainInspectorEVM.FetchedTransaction,
    targetKeys: ReadonlySet<string>,
    { directOnly = false, skipTracing = false }: ActivityOptions
  ): Promise<ChainInspectorEVM.FetchedTransaction> {
    const { transaction, receipt } = fetched,
      isTarget = (address: string) => address != null && targetKeys.has(address.toLowerCase())
    if (targetKeys.size === 0 || isTarget(transaction.to) || isTarget(receipt.contractAddress)) return fetched
    if (directOnly) return undefined
    if (receipt.logs.some(entry => isTarget(entry.address))) return fetched
    if (skipTracing) return undefined
    const traced = await this.withTrace(fetched)
    return ChainInspectorEVM.frameAddresses(traced.frame).some(address => targetKeys.has(address))
      ? traced
      : undefined
  }

  /** The first block whose timestamp is at or after `time` (head + 1 when none is yet). */
  private async firstBlockAtOrAfter(time: Date): Promise<number> {
    const head = await this.provider.getBlockNumber(),
      timeOf = async (number: number) =>
        ChainInspectorEVM.blockTime((await EthereumProvider.awaitBlock(this.provider, number)).timestamp)
    if ((await timeOf(head)) < time) return head + 1
    let low = 0,
      high = head
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if ((await timeOf(middle)) < time) low = middle + 1
      else high = middle
    }
    return low
  }

  /** A decoded transaction from its fetched parts. */
  private decode(fetched: ChainInspectorEVM.FetchedTransaction): DecodedTransaction {
    const { transaction, receipt, block, frame } = fetched,
      status =
        receipt.status === ChainInspectorEVM.ReceiptSuccess
          ? TransactionStatus.success
          : TransactionStatus.failed,
      root =
        frame != null
          ? this.decodeFrame(frame, receipt.contractAddress)
          : this.decodeTopLevel(transaction, receipt),
      rootWithLogs = ChainInspectorEVM.hasFrameLogs(frame)
        ? root
        : { ...root, events: receipt.logs.map(entry => this.decodeLog(entry)) },
      { blobGasUsed, blobGasPrice } = receipt,
      carriesBlobs = blobGasUsed != null && blobGasPrice != null,
      fee = receipt.gasUsed * receipt.gasPrice + (carriesBlobs ? blobGasUsed * blobGasPrice : 0n)
    return this.interfaces.addressBook.labelTransaction({
      chain: ChainKind.EVM,
      id: transaction.hash,
      block: receipt.blockNumber,
      time: ChainInspectorEVM.blockTime(block.timestamp),
      status,
      sender: this.reference(transaction.from),
      fee: ChainInspectorEVM.ether(fee),
      calls: [rootWithLogs],
      ...(rootWithLogs.error != null && { error: rootWithLogs.error }),
      balanceChanges: [],
      details: [
        detail(ChainInspectorEVM.GasUsedName, ChainInspectorEVM.GasType, receipt.gasUsed),
        detail(ChainInspectorEVM.GasLimitName, ChainInspectorEVM.GasType, transaction.gasLimit),
        detail(ChainInspectorEVM.GasPriceName, ChainInspectorEVM.WeiType, receipt.gasPrice),
        ...(carriesBlobs
          ? [
              detail(ChainInspectorEVM.BlobGasUsedName, ChainInspectorEVM.GasType, blobGasUsed),
              detail(ChainInspectorEVM.BlobGasPriceName, ChainInspectorEVM.WeiType, blobGasPrice)
            ]
          : []),
        detail(ChainInspectorEVM.NonceName, ChainInspectorEVM.Uint64Type, BigInt(transaction.nonce)),
        detail(ChainInspectorEVM.IndexName, ChainInspectorEVM.Uint32Type, BigInt(receipt.index))
      ]
    })
  }

  /** The root call of a transaction decoded without a trace. */
  private decodeTopLevel(
    transaction: ethers.TransactionResponse,
    receipt: ethers.TransactionReceipt
  ): DecodedCall {
    const { to: directTarget } = transaction,
      { contractAddress } = receipt,
      to = directTarget ?? contractAddress,
      kind = directTarget == null ? CallKind.create : CallKind.call,
      decoded =
        kind === CallKind.create
          ? ChainInspectorEVM.creation()
          : this.decodeInput(to, transaction.data)
    return {
      kind,
      from: this.reference(transaction.from),
      to: this.target(to),
      ...decoded.call,
      ...(transaction.value > 0n && {
        value: ChainInspectorEVM.ether(transaction.value)
      }),
      result: [],
      ...(receipt.status !== ChainInspectorEVM.ReceiptSuccess && {
        error: { name: ChainInspectorEVM.RevertedName, arguments: [] }
      }),
      events: [],
      calls: [],
      details: [detail(ChainInspectorEVM.GasUsedName, ChainInspectorEVM.GasType, receipt.gasUsed)]
    }
  }

  /**
   * One `callTracer` frame, its events and its sub-calls, decoded. The root
   * frame of a creation may name no target; it is then the contract its
   * receipt names. A creation inside another call never is.
   */
  private decodeFrame(
    frame: ChainInspectorEVM.CallFrame,
    createdAddress?: string
  ): DecodedCall {
    const kind = ChainInspectorEVM.callKind(frame.type),
      isCreation = kind === CallKind.create || kind === CallKind.create2,
      { to: frameTarget } = frame,
      to = frameTarget ?? createdAddress,
      decoded = isCreation
        ? ChainInspectorEVM.creation()
        : this.decodeInput(to, frame.input),
      value = frame.value == null ? 0n : BigInt(frame.value),
      error =
        frame.error == null
          ? undefined
          : this.decodeRevert(frame.output, frame.revertReason, frame.error, to)
    return {
      kind,
      from: this.reference(frame.from),
      to: this.target(to),
      ...decoded.call,
      ...(value > 0n && { value: ChainInspectorEVM.ether(value) }),
      result: this.frameResult(to, decoded, frame, error),
      ...(error != null && { error }),
      events: (frame.logs ?? []).map(entry => this.decodeLog(entry)),
      calls: (frame.calls ?? []).map(child => this.decodeFrame(child)),
      details:
        frame.gasUsed == null ? [] : [detail(ChainInspectorEVM.GasUsedName, ChainInspectorEVM.GasType, BigInt(frame.gasUsed))]
    }
  }

  /**
   * A frame's return values: decoded with the function that ran, a
   * precompile's raw output, or none (the frame failed or nothing decoded it).
   */
  private frameResult(
    to: string,
    decoded: ChainInspectorEVM.DecodedInput,
    frame: ChainInspectorEVM.CallFrame,
    error: DecodedError
  ): DecodedArgument[] {
    const { output } = frame
    if (error != null || output == null) return []
    return match(decoded)
      .with({ fragment: P.nonNullable }, ({ contractInterface, fragment }) =>
        this.decodeResult(contractInterface, fragment, output)
      )
      .otherwise(() =>
        ChainInspectorEVM.precompileName(to) == null
          ? []
          : [{ name: ChainInspectorEVM.PrecompileOutputName, type: ChainInspectorEVM.BytesType, value: output }]
      )
  }

  /**
   * Call data decoded with the first interface that knows its selector; a
   * precompile's raw input is named after the precompile instead.
   */
  private decodeInput(address: string, data: string): ChainInspectorEVM.DecodedInput {
    const precompile = ChainInspectorEVM.precompileName(address)
    if (precompile != null) return ChainInspectorEVM.precompileInput(precompile, data)
    if (data == null || data === DecodedValue.HexPrefix)
      return {
        call: {
          function: ChainInspectorEVM.NativeTransferFunction,
          arguments: [],
          accounts: []
        }
      }
    const selector = data.slice(0, ChainInspectorEVM.SelectorHexLength),
      found = this.interfaces
        .ofChain(ChainKind.EVM, address)
        .map(contractInterface => {
          const fragment = contractInterface.abi.getFunction(selector)
          return fragment == null
            ? undefined
            : Either.try(() => ({
                contractInterface,
                fragment,
                arguments: ChainInspectorEVM.decodeParams(
                  fragment.inputs,
                  contractInterface.abi.decodeFunctionData(fragment, data)
                )
              })).getOrElse(undefined)
        })
        .find(candidate => candidate != null)
    return found == null
      ? {
          call: {
            function: selector,
            selector,
            arguments: [
              {
                name: ChainInspectorEVM.RawDataName,
                type: ChainInspectorEVM.BytesType,
                value: data
              }
            ],
            accounts: []
          }
        }
      : {
          contractInterface: found.contractInterface,
          fragment: found.fragment,
          call: {
            function: found.fragment.name,
            selector,
            arguments: found.arguments,
            accounts: []
          }
        }
  }

  /** A call's return data decoded with its fragment's outputs. */
  private decodeResult(
    contractInterface: ContractInterfaceEVM,
    fragment: ethers.FunctionFragment,
    output: string
  ): DecodedArgument[] {
    return Either.try(() =>
      ChainInspectorEVM.decodeParams(
        fragment.outputs,
        contractInterface.abi.decodeFunctionResult(fragment, output)
      )
    ).getOrElse([
      {
        name: ChainInspectorEVM.RawDataName,
        type: ChainInspectorEVM.BytesType,
        value: output
      }
    ])
  }

  /**
   * One event log decoded with the emitter's interface, else any interface
   * whose event matches its topics and data.
   *
   * @param entry - The log.
   * @returns The decoded event; `<unknown event>` with its raw topics and data when none matches.
   */
  decodeLog(entry: ChainInspectorEVM.LogEntry): DecodedEvent {
    const [topic] = entry.topics,
      emitter = this.reference(entry.address),
      found = this.interfaces
        .ofChain(ChainKind.EVM, entry.address)
        .map(contractInterface =>
          Either.try(() => ChainInspectorEVM.parseEvent(contractInterface, entry)).getOrElse(null)
        )
        .find(event => event != null)
    return found == null
      ? {
          emitter,
          name: DecodedEvent.UnknownName,
          arguments: entry.topics.slice(1).map((indexed, index) => ({
            name: `${ChainInspectorEVM.TopicName}${index + 1}`,
            type: ChainInspectorEVM.Bytes32Type,
            value: indexed
          })),
          ...(topic != null && { signature: topic }),
          raw: entry.data
        }
      : { emitter, ...found }
  }

  /** A revert decoded: `Error(string)`, `Panic(uint256)`, or a custom error of any interface. */
  private decodeRevert(
    output: string,
    revertReason: string,
    errorText: string,
    address: string
  ): DecodedError {
    const selector = output?.slice(0, ChainInspectorEVM.SelectorHexLength),
      payload = DecodedValue.HexPrefix + (output ?? "").slice(ChainInspectorEVM.SelectorHexLength),
      undecoded = ChainInspectorEVM.unknownError(output, errorText)
    if (output == null || output.length < ChainInspectorEVM.SelectorHexLength)
      return {
        name: errorText,
        ...(revertReason != null && { message: revertReason }),
        arguments: []
      }
    return match(selector)
      .with(ChainInspectorEVM.ErrorStringSelector, () =>
        getValue(() => ChainInspectorEVM.errorString(payload), undecoded)
      )
      .with(ChainInspectorEVM.PanicSelector, () =>
        getValue(() => ChainInspectorEVM.panic(payload, errorText), undecoded)
      )
      .otherwise(() => this.decodeCustomError(output, errorText, address))
  }

  /** A custom error decoded by any interface that declares its selector. */
  private decodeCustomError(
    output: string,
    errorText: string,
    address: string
  ): DecodedError {
    const found = this.interfaces
      .ofChain(ChainKind.EVM, address)
      .map(contractInterface =>
        Either.try(() => ChainInspectorEVM.customError(contractInterface, output, errorText)).getOrElse(null)
      )
      .find(error => error != null)
    return found ?? ChainInspectorEVM.unknownError(output, errorText)
  }

  /**
   * One view function read at `block`, as a state entry: its value, or the
   * revert it answered with. A read the node never answered is neither, so it
   * fails rather than passing for a revert.
   */
  private async readView(
    contractInterface: ContractInterfaceEVM,
    target: string,
    fragment: ethers.FunctionFragment,
    callArguments: unknown[],
    block: number
  ): Promise<StateEntry> {
    const data = contractInterface.abi.encodeFunctionData(fragment, callArguments)
    return this.provider
      .call({ to: target, data, blockTag: block })
      .then(output => {
        const outputs = ChainInspectorEVM.decodeParams(
          fragment.outputs,
          contractInterface.abi.decodeFunctionResult(fragment, output)
        )
        return {
          kind: StateEntryKind.view,
          name: fragment.name,
          value:
            outputs.length === 1
              ? outputs[0].value
              : Object.fromEntries(outputs.map(output => [output.name, output.value]))
        }
      })
      .catch(error => {
        if (EthereumProvider.isTransient(error)) {
          throw new NestedError(`${fragment.name}() on ${target} was not answered`, { cause: error })
        }
        log.debug(`[explorer] ${fragment.name}() on ${target} failed: ${error}`)
        return {
          kind: StateEntryKind.view,
          name: fragment.name,
          error: this.decodeRevert(
            ChainInspectorEVM.revertData(error),
            undefined,
            ChainInspectorEVM.failureMessage(error),
            target
          )
        }
      })
  }

  /** A call's target as a labelled reference; a placeholder when the node names none (a creation that failed). */
  private target(address: string): ContractReference {
    return address == null ? { address: ChainInspectorEVM.NoAddress } : this.reference(address)
  }

  /** An address as a labelled reference. */
  private reference(address: string): ContractReference {
    return this.interfaces.addressBook.reference(ChainKind.EVM, address)
  }
}

/** A chain-specific fact as a {@link DecodedArgument}. */
function detail(name: string, type: string, value: bigint): DecodedArgument {
  return { name, type, value }
}

export namespace ChainInspectorEVM {
  /** The detail name of gas used. */
  export const GasUsedName = "gasUsed"
  /** The detail name of a transaction's gas limit. */
  export const GasLimitName = "gasLimit"
  /** The detail name of the effective gas price. */
  export const GasPriceName = "gasPrice"
  /** The detail name of the blob gas a blob-carrying transaction used. */
  export const BlobGasUsedName = "blobGasUsed"
  /** The detail name of the blob gas price a blob-carrying transaction paid. */
  export const BlobGasPriceName = "blobGasPrice"
  /** The detail name of a transaction's nonce. */
  export const NonceName = "nonce"
  /** The detail name of a transaction's position in its block. */
  export const IndexName = "index"
  /** The detail type of a gas amount. */
  export const GasType = "gas"
  /** The detail type of a 64-bit count. */
  export const Uint64Type = "uint64"
  /** The detail type of a 32-bit count. */
  export const Uint32Type = "uint32"
  /** The debug RPC that traces one transaction. */
  export const TraceMethod = "debug_traceTransaction"
  /** The tracer configuration: every call frame, with the logs each emitted. */
  export const CallTracerOptions = {
    tracer: "callTracer",
    tracerConfig: { withLog: true }
  } as const
  /** A receipt's success status. */
  export const ReceiptSuccess = 1
  /** Milliseconds in a second (block timestamps are seconds). */
  export const MsPerSecond = 1_000
  /** Hex characters of `0x` + a 4-byte selector. */
  export const SelectorHexLength = 10
  /** ETH's symbol. */
  export const EtherSymbol = "ETH"
  /** Wei per ETH, as decimals. */
  export const EtherDecimals = 18
  /** The function name of a call with no call data (a plain ETH transfer). */
  export const NativeTransferFunction = "<native transfer>"
  /** The function name of a contract creation. */
  export const CreationFunction = "<create>"
  /** The address shown for a call whose target the node does not name. */
  export const NoAddress = "<no address>"
  /** How long after a following window's end its last block may still arrive: one 12-second slot. */
  export const ArrivalGraceMs = 12_000
  /** The argument name of undecoded call / return data. */
  export const RawDataName = "data"
  /** The argument name prefix of an undecoded event's indexed topics. */
  export const TopicName = "topic"
  /** The error name of a failed top-level call decoded without a trace. */
  export const RevertedName = "reverted"
  /** The error name of a revert no interface decodes. */
  export const UnknownErrorName = "<unknown error>"
  /** Selector of the built-in `Error(string)`. */
  export const ErrorStringSelector = "0x08c379a0"
  /** Name of the built-in `Error(string)`. */
  export const ErrorStringName = "Error"
  /** Selector of the built-in `Panic(uint256)`. */
  export const PanicSelector = "0x4e487b71"
  /** Name of the built-in `Panic(uint256)`. */
  export const PanicName = "Panic"
  /** ABI type spellings this backend writes. */
  export const BytesType = "bytes"
  /** The ABI `bytes32` type. */
  export const Bytes32Type = "bytes32"
  /** The ABI `string` type. */
  export const StringType = "string"
  /** The ABI `uint256` type. */
  export const Uint256Type = "uint256"
  /** The type spelling of a wei amount detail. */
  export const WeiType = "wei"
  /** `ParamType.baseType` of a tuple. */
  export const TupleBaseType = "tuple"
  /** `ParamType.baseType` of an array. */
  export const ArrayBaseType = "array"
  /** The format of a parameter's type spelling. */
  export const TypeFormat = "sighash"
  /** Bytes in an Ethereum address. */
  export const AddressBytes = 20
  /** What a precompile's label says it is: `precompile:<name>`. */
  export const PrecompileLabelKind = "precompile"
  /** The argument name of a precompile's raw input. */
  export const PrecompileInputName = "input"
  /** The result name of a precompile's raw output. */
  export const PrecompileOutputName = "output"

  /**
   * The precompiled contracts at the low addresses, by the address number each
   * EIP assigns, named as the EIP names them (Frontier through Osaka: the
   * BLS12-381 operations of EIP-2537 and P-256 verification of EIP-7951).
   */
  export const PrecompileNames: Readonly<Record<number, string>> = {
    0x01: "ecrecover",
    0x02: "sha256",
    0x03: "ripemd160",
    0x04: "identity",
    0x05: "modexp",
    0x06: "ecAdd",
    0x07: "ecMul",
    0x08: "ecPairing",
    0x09: "blake2f",
    0x0a: "pointEvaluation",
    0x0b: "bls12G1Add",
    0x0c: "bls12G1Msm",
    0x0d: "bls12G2Add",
    0x0e: "bls12G2Msm",
    0x0f: "bls12PairingCheck",
    0x10: "bls12MapFpToG1",
    0x11: "bls12MapFp2ToG2",
    0x100: "p256Verify"
  }

  /** {@link PrecompileNames} by lower-case address. */
  export const Precompiles: Readonly<Record<string, string>> = Object.fromEntries(
    Object.entries(PrecompileNames).map(([number, name]) => [
      ethers.zeroPadValue(ethers.toBeHex(Number(number)), AddressBytes),
      name
    ])
  )

  /**
   * The precompile at an address.
   *
   * @param address - An address, any case.
   * @returns The precompile's name, or `undefined` for any other address.
   */
  export function precompileName(address: string): string {
    return address == null ? undefined : Precompiles[address.toLowerCase()]
  }

  /**
   * A precompile's label.
   *
   * @param name - The precompile's name.
   * @returns `precompile:<name>`.
   */
  export function precompileLabel(name: string): string {
    return AddressBook.joinLabel(PrecompileLabelKind, name)
  }

  /**
   * A call to a precompile: named after it, its raw input as the one argument
   * (a precompile takes bytes, not ABI call data, so it has no selector).
   *
   * @param name - The precompile's name.
   * @param data - The call data.
   * @returns The decoded input.
   */
  export function precompileInput(name: string, data: string): DecodedInput {
    return {
      call: {
        function: name,
        arguments: [{ name: PrecompileInputName, type: BytesType, value: data ?? DecodedValue.HexPrefix }],
        accounts: []
      }
    }
  }

  /** Solidity's panic codes and what each means. */
  export const PanicReasons: Readonly<Record<number, string>> = {
    0x00: "generic compiler panic",
    0x01: "assertion failed",
    0x11: "arithmetic overflow or underflow",
    0x12: "division or modulo by zero",
    0x21: "invalid enum conversion",
    0x22: "invalid storage byte array encoding",
    0x31: "pop on an empty array",
    0x32: "array index out of bounds",
    0x41: "out of memory",
    0x51: "call to an uninitialized internal function"
  }

  /** `callTracer` frame types (geth spelling) and the call kind each is. */
  export const CallFrameKinds: Readonly<Record<string, CallKind>> = {
    CALL: CallKind.call,
    DELEGATECALL: CallKind.delegatecall,
    STATICCALL: CallKind.staticcall,
    CALLCODE: CallKind.callcode,
    CREATE: CallKind.create,
    CREATE2: CallKind.create2,
    SELFDESTRUCT: CallKind.selfdestruct
  }

  /** One log as the `callTracer` (`withLog`) or a receipt carries it. */
  export interface LogEntry {
    /** The emitter. */
    address: string
    /** The topics, `topics[0]` the event signature. */
    topics: ReadonlyArray<string>
    /** The non-indexed data, as hex. */
    data: string
  }

  /** One frame of a `callTracer` trace (geth JSON). */
  export interface CallFrame {
    /** `CALL`, `DELEGATECALL`, `STATICCALL`, `CREATE`, … */
    type: string
    /** The caller. */
    from: string
    /** The callee (the created address for a creation). */
    to?: string
    /** ETH sent, as hex. */
    value?: string
    /** Gas available, as hex. */
    gas?: string
    /** Gas used, as hex. */
    gasUsed?: string
    /** Call data, as hex. */
    input: string
    /** Return / revert data, as hex. */
    output?: string
    /** Why the frame failed (`execution reverted`, `out of gas`, …). */
    error?: string
    /** The decoded `Error(string)` reason, when the node supplies it. */
    revertReason?: string
    /** Sub-calls, in order. */
    calls?: CallFrame[]
    /** Logs this frame emitted, in order. */
    logs?: LogEntry[]
  }

  /** A transaction's fetched parts. */
  export interface FetchedTransaction {
    /** The transaction. */
    transaction: ethers.TransactionResponse
    /** Its receipt: absent only while an activity scan has yet to read it alone. */
    receipt?: ethers.TransactionReceipt
    /** Its block. */
    block: ethers.Block
    /** Its call trace, when traced. */
    frame?: CallFrame
  }

  /** A block an activity scan read. */
  export interface ScannedBlock {
    /** The block. */
    block: ethers.Block
    /**
     * Its transactions, each with its receipt when the block's one receipts
     * request answered it: none for a block mined outside the window.
     */
    transactions: FetchedTransaction[]
  }

  /** The decodable part of a {@link DecodedCall}. */
  export interface DecodedInputCall {
    /** The function name or raw selector. */
    function: string
    /** The 4-byte selector. */
    selector?: string
    /** The decoded arguments. */
    arguments: DecodedArgument[]
    /** Always empty on Ethereum. */
    accounts: DecodedArgument[]
  }

  /** A transaction's sender and the call it makes. */
  export interface SentCall {
    /** The account that sent it, checksummed. */
    sender: string
    /** The call, decoded from its input. */
    call: DecodedInputCall
  }

  /** Call data decoded, with the interface and fragment that decoded it. */
  export interface DecodedInput {
    /** The decoded call fields. */
    call: DecodedInputCall
    /** The interface that decoded it. */
    contractInterface?: ContractInterfaceEVM
    /** The function fragment. */
    fragment?: ethers.FunctionFragment
  }

  /** A `name(arg, …)` call spelling, split. */
  export interface ParsedCall {
    /** The function name. */
    name: string
    /** The argument spellings, top-level comma separated. */
    arguments: string[]
  }

  /** The call-tree pattern of a `name(args)` spelling. */
  export const CallPattern = /^\s*([A-Za-z_$][\w$]*)\s*(?:\((.*)\))?\s*$/s
  /** Characters that open / close a nested argument. */
  export const NestingOpeners = "([{"
  /** Characters that close a nested argument. */
  export const NestingClosers = ")]}"
  /** The argument separator. */
  export const ArgumentSeparator = ","
  /** The quote of a string argument. */
  export const Quote = '"'
  /** The ABI `bool` type. */
  export const BoolType = "bool"
  /** The spelling of a true `bool` argument. */
  export const TrueSpelling = "true"

  /**
   * A block's time as a `Date`.
   *
   * @param seconds - The block's time, in seconds since the Unix epoch.
   * @returns The instant.
   */
  export function blockTime(seconds: number): Date {
    return new Date(seconds * MsPerSecond)
  }

  /**
   * The reads a scan needs from one round, in the chain's order: up to the
   * first block mined after the window, which shows the window has ended, or
   * the first failure, whichever comes first. A scan yields the transactions
   * of the blocks before a failure, then fails with it, so the reads after it
   * are not needed either; the failures among them are only logged.
   *
   * @param numbers - The blocks' numbers, in the chain's order.
   * @param outcomes - Each block's read, in the same order: the block, or why it was not read.
   * @param window - The window.
   * @returns The reads through the first block after the window or the first
   *   failure (every read when neither comes): only the last can be a failure.
   */
  export function blocksThroughWindow(
    numbers: number[],
    outcomes: Either<unknown, ScannedBlock>[],
    window: TimeWindow
  ): Either<unknown, ScannedBlock>[] {
    const end = outcomes.findIndex(outcome => outcome.isLeft() || blockTime(outcome.get().block.timestamp) > window.to),
      needed = end < 0 ? outcomes.length : end + 1
    outcomes.slice(needed).forEach((outcome, index) =>
      outcome.ifLeft(error =>
        log.debug(
          `[explorer] block ${numbers[needed + index]} was not read and is not needed (the round ends at block ${numbers[needed - 1]}): ${failureMessage(error)}`
        )
      )
    )
    return outcomes.slice(0, needed)
  }

  /**
   * What a failure says.
   *
   * @param error - The failure.
   * @returns Its message, or its text when it is no `Error`.
   */
  export function failureMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  /**
   * A call kind from a `callTracer` frame type.
   *
   * @param type - The frame type.
   * @returns The kind; `call` for an unknown type.
   */
  export function callKind(type: string): CallKind {
    return CallFrameKinds[type?.toUpperCase()] ?? CallKind.call
  }

  /**
   * An amount of wei as ETH.
   *
   * @param wei - The amount in wei.
   * @returns The amount.
   */
  export function ether(wei: bigint): NativeAmount {
    return { value: wei, symbol: EtherSymbol, decimals: EtherDecimals }
  }

  /**
   * The decoded call fields of a contract creation.
   *
   * @returns The creation's input.
   */
  export function creation(): DecodedInput {
    return {
      call: { function: CreationFunction, arguments: [], accounts: [] }
    }
  }

  /**
   * ABI parameters and their decoded values as readable arguments.
   *
   * @param params - The fragment's inputs or outputs.
   * @param values - The decoded `Result`.
   * @returns The arguments, named by parameter (or position).
   */
  export function decodeParams(
    params: ReadonlyArray<ethers.ParamType>,
    values: ethers.Result
  ): DecodedArgument[] {
    return params.map((param, index) => ({
      name: param.name || String(index),
      type: param.format(TypeFormat),
      value: toDecodedValue(param, values[index])
    }))
  }

  /**
   * A log decoded with one interface.
   *
   * @param contractInterface - The interface.
   * @param entry - The log.
   * @returns The event, without its emitter; nothing when the interface declares no such event.
   * @throws When the log's data is not what the event declares.
   */
  export function parseEvent(contractInterface: ContractInterfaceEVM, entry: LogEntry): Omit<DecodedEvent, "emitter"> {
    const found = contractInterface.abi.parseLog({ topics: [...entry.topics], data: entry.data })
    return found == null
      ? null
      : { name: found.name, arguments: decodeParams(found.fragment.inputs, found.args), signature: found.topic }
  }

  /**
   * Revert data decoded with one interface's custom errors.
   *
   * @param contractInterface - The interface.
   * @param output - The revert data.
   * @param errorText - The node's words for the failure.
   * @returns The error; nothing when the interface declares no such error.
   * @throws When the data is not what the error declares.
   */
  export function customError(contractInterface: ContractInterfaceEVM, output: string, errorText: string): DecodedError {
    const found = contractInterface.abi.parseError(output)
    return found == null
      ? null
      : { name: found.name, message: errorText, arguments: decodeParams(found.fragment.inputs, found.args), raw: output }
  }

  /**
   * Revert data nothing decodes.
   *
   * @param output - The revert data.
   * @param errorText - The node's words for the failure.
   * @returns The error, with the data as it is.
   */
  export function unknownError(output: string, errorText: string): DecodedError {
    return { name: UnknownErrorName, message: errorText, arguments: [], raw: output }
  }

  /**
   * The built-in `Error(string)`.
   *
   * @param payload - The revert data after the selector.
   * @returns The error, its message the string.
   * @throws When the data is not a string.
   */
  export function errorString(payload: string): DecodedError {
    const [message] = ethers.AbiCoder.defaultAbiCoder().decode([StringType], payload)
    return { name: ErrorStringName, message: String(message), arguments: [] }
  }

  /**
   * The built-in `Panic(uint256)`.
   *
   * @param payload - The revert data after the selector.
   * @param errorText - The message of a code Solidity does not list.
   * @returns The error, with its code.
   * @throws When the data is not a code.
   */
  export function panic(payload: string, errorText: string): DecodedError {
    const [value] = ethers.AbiCoder.defaultAbiCoder().decode([Uint256Type], payload),
      code = BigInt(value)
    return {
      name: PanicName,
      code: DecodedValue.HexPrefix + code.toString(DecodedValue.HexRadix),
      message: PanicReasons[Number(code)] ?? errorText,
      arguments: []
    }
  }

  /**
   * One ABI value as a {@link DecodedValue}: tuples become records (lists when
   * unnamed), arrays lists, integers `bigint`, everything else its ethers spelling.
   *
   * @param param - The value's ABI type.
   * @param value - The ethers-decoded value.
   * @returns The decoded value.
   */
  export function toDecodedValue(param: ethers.ParamType, value: unknown): DecodedValue {
    return match(param.baseType)
      .with(TupleBaseType, () => {
        const members = param.components.map((component, index) =>
          toDecodedValue(component, (value as ethers.Result)[index])
        )
        return param.components.every(component => component.name !== "")
          ? (Object.fromEntries(
              param.components.map((component, index) => [component.name, members[index]])
            ) as DecodedValueRecord)
          : members
      })
      .with(ArrayBaseType, () =>
        Array.from(value as ethers.Result, item =>
          toDecodedValue(param.arrayChildren, item)
        )
      )
      .otherwise(() => DecodedValue.fromJson(value))
  }

  /**
   * Every address a trace's frames call or emit from, lower-cased.
   *
   * @param frame - The root frame.
   * @returns The addresses (with repeats).
   */
  export function frameAddresses(frame: CallFrame): string[] {
    return frame == null
      ? []
      : [
          frame.to,
          ...(frame.logs ?? []).map(entry => entry.address),
          ...(frame.calls ?? []).flatMap(frameAddresses)
        ]
          .filter(address => address != null)
          .map(address => address.toLowerCase())
  }

  /**
   * Whether any frame of a trace carries logs (the tracer honoured `withLog`).
   *
   * @param frame - The root frame.
   * @returns `true` when at least one frame has logs.
   */
  export function hasFrameLogs(frame: CallFrame): boolean {
    return (
      frame != null &&
      ((frame.logs ?? []).length > 0 || (frame.calls ?? []).some(hasFrameLogs))
    )
  }

  /**
   * The argument-less view / pure functions of an interface, in ABI order.
   *
   * @param contractInterface - The interface.
   * @returns The functions.
   */
  export function viewFunctions(
    contractInterface: ContractInterfaceEVM
  ): ethers.FunctionFragment[] {
    const fragments: ethers.FunctionFragment[] = []
    contractInterface.abi.forEachFunction(fragment => {
      if (fragment.constant && fragment.inputs.length === 0) fragments.push(fragment)
    })
    return fragments
  }

  /**
   * The function a `name(args)` spelling names.
   *
   * @param contractInterface - The interface.
   * @param call - The spelling.
   * @returns The function fragment.
   * @throws When the interface has no such function.
   */
  export function assertFunction(
    contractInterface: ContractInterfaceEVM,
    call: string
  ): ethers.FunctionFragment {
    const { name, arguments: spelled } = parseCall(call)
    return assertFunctionArity(contractInterface, name, spelled.length)
  }

  /**
   * The one function of an interface with a name and argument count.
   *
   * @param contractInterface - The interface.
   * @param name - The function's name.
   * @param arity - How many arguments it takes.
   * @returns The function.
   * @throws Unless exactly one function matches.
   */
  export function assertFunctionArity(
    contractInterface: ContractInterfaceEVM,
    name: string,
    arity: number
  ): ethers.FunctionFragment {
    const candidates = functionsOf(contractInterface, name, arity)
    Assert.ok(
      candidates.length === 1,
      `ChainInspectorEVM: ${contractInterface.name} has ${candidates.length} functions ${name} taking ${arity} argument(s)`
    )
    return candidates[0]
  }

  /**
   * Whether an interface has a function with a name and argument count.
   *
   * @param contractInterface - The interface.
   * @param name - The function's name.
   * @param arity - How many arguments it takes.
   * @returns `true` when one does.
   */
  export function hasFunction(contractInterface: ContractInterfaceEVM, name: string, arity: number): boolean {
    return functionsOf(contractInterface, name, arity).length > 0
  }

  /** An interface's functions with a name and argument count. */
  function functionsOf(contractInterface: ContractInterfaceEVM, name: string, arity: number): ethers.FunctionFragment[] {
    return contractInterface.abi.fragments.filter(
      (fragment): fragment is ethers.FunctionFragment =>
        ethers.FunctionFragment.isFragment(fragment) && fragment.name === name && fragment.inputs.length === arity
    )
  }

  /**
   * Split a `name(arg, …)` spelling into its name and top-level arguments.
   *
   * @param call - The spelling.
   * @returns The name and argument spellings.
   * @throws When the spelling is not a call.
   */
  export function parseCall(call: string): ParsedCall {
    const parsed = CallPattern.exec(call)
    Assert.ok(parsed != null, `ChainInspectorEVM: "${call}" is not a call (name(arg, …))`)
    const [, name, argumentText = ""] = parsed
    return { name, arguments: splitArguments(argumentText) }
  }

  /**
   * Argument spellings as the values ethers encodes for `fragment`: `bool` from
   * `true` / `false`, arrays and tuples from JSON, quoted strings unquoted,
   * everything else as written (ethers parses integers and addresses).
   *
   * @param fragment - The function.
   * @param spelled - The argument spellings.
   * @returns The values.
   */
  export function parseCallArguments(
    fragment: ethers.FunctionFragment,
    spelled: string[]
  ): unknown[] {
    return fragment.inputs.map((param, index) => {
      const text = spelled[index] ?? ""
      return match(param.baseType)
        .with(P.union(TupleBaseType, ArrayBaseType), () =>
          Either.try(() => JSON.parse(text) as unknown)
            .ifLeft(error => {
              throw new NestedError(`ChainInspectorEVM: argument ${param.name || index} is not JSON`, {
                cause: error,
                context: { text }
              })
            })
            .getOrThrow()
        )
        .with(BoolType, () => text === TrueSpelling)
        .otherwise(() =>
          text.startsWith(Quote) && text.endsWith(Quote) ? text.slice(1, -1) : text
        )
    })
  }

  /**
   * Split argument text on its top-level commas (none inside brackets or quotes).
   *
   * @param text - The text between a call's parentheses.
   * @returns The trimmed argument spellings; none for blank text.
   */
  export function splitArguments(text: string): string[] {
    if (text.trim() === "") return []
    const parts: string[] = []
    let depth = 0,
      quoted = false,
      current = ""
    Array.from(text).forEach(character => {
      if (character === Quote) quoted = !quoted
      if (!quoted && NestingOpeners.includes(character)) depth++
      if (!quoted && NestingClosers.includes(character)) depth--
      if (!quoted && depth === 0 && character === ArgumentSeparator) {
        parts.push(current.trim())
        current = ""
      } else current += character
    })
    return [...parts, current.trim()]
  }

  /**
   * The revert data an ethers call error carries, when it carries any.
   *
   * @param error - The error a failed `eth_call` threw.
   * @returns The revert data, as hex, or `undefined`.
   */
  export function revertData(error: unknown): string {
    return match(error)
      .with({ data: P.string }, ({ data }) => data)
      .with({ info: { error: { data: P.string } } }, ({ info }) => info.error.data)
      .otherwise(() => undefined)
  }
}
